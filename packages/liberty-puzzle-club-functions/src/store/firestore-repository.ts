import { Timestamp, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import type { RateLimitRule } from "../config.js";
import { sha256Hex } from "../domain/crypto.js";
import type {
  AuditEvent,
  AuditEventType,
  AuthToken,
  ClubInvitation,
  ClubMember,
  ClubRole,
  ClubSettings,
  EmailRecord,
  EmailStatus,
  WebhookReceipt,
} from "../domain/types.js";
import { EMAIL_STATUSES } from "../domain/types.js";
import { guardSendResult, shouldAdvanceStatus, webhookPatch, wouldRemoveLastAdmin, type ClubRepository, type TokenRedemption } from "./repository.js";

/**
 * Firestore adapter. All data lives under `tenants/{TenantUUID}/…`:
 *
 *   lpcMembers/{UserUUID}            lpcMemberEmails/{EmailHash}  (unique-email index)
 *   lpcInvitations/{InvitationUUID}  lpcAuthTokens/{TokenHash}
 *   lpcEmails/{EmailUUID}            lpcWebhookReceipts/{messageId}
 *   lpcAuditEvents/{AuditEventUUID}  lpcRateLimits/{key}
 *   lpcSettings/email
 *
 * These collections are server-only: Security Rules deny all client access and
 * only these trusted functions (Admin SDK) read or write them.
 *
 * Timestamp fields (`…At`, `LeaseUntil`, `PurgeAfter`) are stored as Firestore Timestamps so
 * that range queries and TTL policies work; the domain sees ISO-8601 strings.
 */

/** Timestamp-valued fields by naming convention: `…At`, `…Until` (LeaseUntil) and `…After` (PurgeAfter). */
export function isTimestampField(key: string): boolean {
  return key.endsWith("At") || key.endsWith("Until") || key.endsWith("After");
}

export function toFirestore<T extends object>(record: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = isTimestampField(key) && typeof value === "string" ? Timestamp.fromDate(new Date(value)) : value;
  }
  return out;
}

export function fromFirestore<T>(data: Record<string, unknown> | undefined): T | null {
  if (!data) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = value instanceof Timestamp ? value.toDate().toISOString() : value;
  }
  return out as T;
}

const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

export class FirestoreClubRepository implements ClubRepository {
  constructor(
    private readonly db: Firestore,
    readonly tenantUUID: string,
  ) {}

  private col(name: string) {
    return this.db.collection("tenants").doc(this.tenantUUID).collection(name);
  }
  private memberRef(id: string) {
    return this.col("lpcMembers").doc(id);
  }
  private settingsRef() {
    return this.col("lpcSettings").doc("email");
  }

  private async read<T>(ref: DocumentReference, tx?: Transaction): Promise<T | null> {
    const snap = tx ? await tx.get(ref) : await ref.get();
    return snap.exists ? fromFirestore<T>(snap.data()) : null;
  }

  private async activeAdmins(tx?: Transaction): Promise<ClubMember[]> {
    const query = this.col("lpcMembers").where("Roles", "array-contains", "ADMIN");
    const snap = tx ? await tx.get(query) : await query.get();
    return snap.docs.map((d) => fromFirestore<ClubMember>(d.data()) as ClubMember).filter((m) => m.Status === "ACTIVE");
  }

  private memberUpdate(m: ClubMember, at: string, patch: Partial<ClubMember>): Record<string, unknown> {
    return toFirestore({ ...patch, UpdatedAt: at, Version: m.Version + 1 });
  }

  // ── Members ────────────────────────────────────────────────────────────
  getMember(userUUID: string) {
    return this.read<ClubMember>(this.memberRef(userUUID));
  }

  async getMemberByEmailHash(emailHash: string) {
    const index = await this.read<{ UserUUID: string }>(this.col("lpcMemberEmails").doc(emailHash));
    return index ? this.getMember(index.UserUUID) : null;
  }

  async getMemberByAuthUid(authUid: string) {
    const snap = await this.col("lpcMembers").where("AuthUID", "==", authUid).limit(1).get();
    return snap.empty ? null : fromFirestore<ClubMember>(snap.docs[0]!.data());
  }

  listActiveAdmins() {
    return this.activeAdmins();
  }

  async recordSignIn(userUUID: string, at: string) {
    await this.db.runTransaction(async (tx) => {
      const m = await this.read<ClubMember>(this.memberRef(userUUID), tx);
      if (m) tx.update(this.memberRef(userUUID), this.memberUpdate(m, at, { LastSignInAt: at }));
    });
  }

  revokeSessions(userUUID: string, at: string) {
    return this.db.runTransaction(async (tx) => {
      const m = await this.read<ClubMember>(this.memberRef(userUUID), tx);
      if (!m) return false;
      tx.update(this.memberRef(userUUID), this.memberUpdate(m, at, { SessionsRevokedAt: at }));
      return true;
    });
  }

  updateMemberRoles(userUUID: string, roles: ClubRole[], at: string) {
    return this.db.runTransaction(async (tx) => {
      const m = await this.read<ClubMember>(this.memberRef(userUUID), tx);
      if (!m) return "NOT_FOUND" as const;
      if (!roles.includes("ADMIN") && wouldRemoveLastAdmin(await this.activeAdmins(tx), userUUID)) return "LAST_ADMIN" as const;
      tx.update(this.memberRef(userUUID), this.memberUpdate(m, at, { Roles: [...roles] }));
      return "UPDATED" as const;
    });
  }

  revokeMemberAccess(userUUID: string, status: "SUSPENDED" | "REVOKED", at: string) {
    return this.db.runTransaction(async (tx) => {
      const m = await this.read<ClubMember>(this.memberRef(userUUID), tx);
      if (!m) return "NOT_FOUND" as const;
      if (wouldRemoveLastAdmin(await this.activeAdmins(tx), userUUID)) return "LAST_ADMIN" as const;
      const pending = await this.pendingInvitations(userUUID, tx);
      this.closeInvitations(tx, pending, "CANCELLED", at);
      tx.update(this.memberRef(userUUID), this.memberUpdate(m, at, { Status: status, SessionsRevokedAt: at }));
      return "UPDATED" as const;
    });
  }

  private async pendingInvitations(userUUID: string, tx: Transaction): Promise<ClubInvitation[]> {
    const snap = await tx.get(this.col("lpcInvitations").where("UserUUID", "==", userUUID).where("Status", "==", "PENDING"));
    return snap.docs.map((d) => fromFirestore<ClubInvitation>(d.data()) as ClubInvitation);
  }

  private closeInvitations(tx: Transaction, invitations: ClubInvitation[], status: "CANCELLED" | "SUPERSEDED" | "EXPIRED", at: string): void {
    for (const inv of invitations) {
      tx.update(this.col("lpcInvitations").doc(inv.InvitationUUID), { Status: status, ClosedAt: ts(at), UpdatedAt: ts(at) });
      // Revoking an already-consumed token is harmless: consumption is checked first.
      tx.update(this.col("lpcAuthTokens").doc(inv.TokenHash), { RevokedAt: ts(at) });
    }
  }

  // ── Invitations ────────────────────────────────────────────────────────
  createInvitedMember(input: { member: ClubMember; invitation: ClubInvitation; token: AuthToken }) {
    return this.db.runTransaction(async (tx) => {
      const indexRef = this.col("lpcMemberEmails").doc(input.member.EmailHash);
      if ((await tx.get(indexRef)).exists) return "EMAIL_TAKEN" as const;
      tx.create(indexRef, { UserUUID: input.member.UserUUID, TenantUUID: this.tenantUUID });
      tx.create(this.memberRef(input.member.UserUUID), toFirestore(input.member));
      tx.create(this.col("lpcInvitations").doc(input.invitation.InvitationUUID), toFirestore(input.invitation));
      tx.create(this.col("lpcAuthTokens").doc(input.token.TokenHash), toFirestore(input.token));
      return "CREATED" as const;
    });
  }

  reissueInvitation(input: { userUUID: string; roles: ClubRole[]; invitation: ClubInvitation; token: AuthToken; at: string }) {
    return this.db.runTransaction(async (tx) => {
      const m = await this.read<ClubMember>(this.memberRef(input.userUUID), tx);
      if (!m) return { result: "NOT_FOUND" as const };
      if (m.Status === "ACTIVE") return { result: "ALREADY_ACTIVE" as const };
      const pending = await this.pendingInvitations(input.userUUID, tx);
      this.closeInvitations(tx, pending, "SUPERSEDED", input.at);
      const patch: Partial<ClubMember> = { Status: "INVITED", Roles: [...input.roles] };
      tx.update(this.memberRef(input.userUUID), this.memberUpdate(m, input.at, patch));
      tx.create(this.col("lpcInvitations").doc(input.invitation.InvitationUUID), toFirestore(input.invitation));
      tx.create(this.col("lpcAuthTokens").doc(input.token.TokenHash), toFirestore(input.token));
      return { result: "REISSUED" as const, member: { ...m, ...patch, UpdatedAt: input.at, Version: m.Version + 1 } };
    });
  }

  cancelInvitation(invitationUUID: string, at: string) {
    return this.db.runTransaction(async (tx) => {
      const inv = await this.read<ClubInvitation>(this.col("lpcInvitations").doc(invitationUUID), tx);
      if (!inv) return { result: "NOT_FOUND" as const };
      if (inv.Status !== "PENDING") return { result: "NOT_PENDING" as const };
      const m = await this.read<ClubMember>(this.memberRef(inv.UserUUID), tx);
      const pending = await this.pendingInvitations(inv.UserUUID, tx);
      this.closeInvitations(tx, pending, "CANCELLED", at);
      if (m && m.Status === "INVITED") tx.update(this.memberRef(m.UserUUID), this.memberUpdate(m, at, { Status: "REVOKED" }));
      return { result: "CANCELLED" as const, userUUID: inv.UserUUID };
    });
  }

  getInvitation(invitationUUID: string) {
    return this.read<ClubInvitation>(this.col("lpcInvitations").doc(invitationUUID));
  }

  async listMembers() {
    const snap = await this.col("lpcMembers").get();
    return snap.docs.map((d) => fromFirestore<ClubMember>(d.data()) as ClubMember);
  }

  async listInvitations(status: ClubInvitation["Status"]) {
    const snap = await this.col("lpcInvitations").where("Status", "==", status).get();
    return snap.docs.map((d) => fromFirestore<ClubInvitation>(d.data()) as ClubInvitation);
  }

  expireInvitation(invitationUUID: string, at: string) {
    return this.db.runTransaction(async (tx) => {
      const inv = await this.read<ClubInvitation>(this.col("lpcInvitations").doc(invitationUUID), tx);
      if (!inv || inv.Status !== "PENDING" || Date.parse(inv.ExpiresAt) > Date.parse(at)) return false;
      this.closeInvitations(tx, [inv], "EXPIRED", at);
      return true;
    });
  }

  async peekInvitationToken(tokenHash: string) {
    const token = await this.read<AuthToken>(this.col("lpcAuthTokens").doc(tokenHash));
    if (!token || token.Purpose !== "INVITATION" || !token.InvitationUUID) return null;
    const [invitation, member] = await Promise.all([this.getInvitation(token.InvitationUUID), this.getMember(token.UserUUID)]);
    return invitation && member ? { token, invitation, member } : null;
  }

  acceptInvitation(tokenHash: string, authUid: string, at: string): Promise<TokenRedemption<{ member: ClubMember; invitation: ClubInvitation }>> {
    return this.db.runTransaction(async (tx) => {
      const tokenRef = this.col("lpcAuthTokens").doc(tokenHash);
      const token = await this.read<AuthToken>(tokenRef, tx);
      if (!token || token.Purpose !== "INVITATION" || !token.InvitationUUID) return { result: "INVALID" as const };
      const invRef = this.col("lpcInvitations").doc(token.InvitationUUID);
      const invitation = await this.read<ClubInvitation>(invRef, tx);
      const member = await this.read<ClubMember>(this.memberRef(token.UserUUID), tx);
      if (!invitation || !member) return { result: "INVALID" as const };
      if (token.ConsumedAt) return { result: "USED" as const };
      if (token.RevokedAt) return { result: "REVOKED" as const };
      if (invitation.Status !== "PENDING" || member.Status !== "INVITED") return { result: "NOT_PENDING" as const };
      if (Date.parse(token.ExpiresAt) <= Date.parse(at)) {
        this.closeInvitations(tx, [invitation], "EXPIRED", at);
        return { result: "EXPIRED" as const };
      }
      const linked = await tx.get(this.col("lpcMembers").where("AuthUID", "==", authUid));
      if (linked.docs.some((d) => d.id !== member.UserUUID)) return { result: "CONFLICT" as const };

      tx.update(tokenRef, { ConsumedAt: ts(at) });
      tx.update(invRef, { Status: "ACCEPTED", AcceptedAt: ts(at), ClosedAt: ts(at), UpdatedAt: ts(at) });
      const patch: Partial<ClubMember> = { Status: "ACTIVE", AuthUID: authUid, EmailVerifiedAt: at, Roles: [...invitation.Roles] };
      tx.update(this.memberRef(member.UserUUID), this.memberUpdate(member, at, patch));
      return {
        result: "OK" as const,
        member: { ...member, ...patch, UpdatedAt: at, Version: member.Version + 1 },
        invitation: { ...invitation, Status: "ACCEPTED" as const, AcceptedAt: at, ClosedAt: at, UpdatedAt: at },
      };
    });
  }

  // ── Login tokens ───────────────────────────────────────────────────────
  async createAuthToken(token: AuthToken) {
    await this.col("lpcAuthTokens").doc(token.TokenHash).create(toFirestore(token));
  }

  consumeLoginToken(tokenHash: string, at: string): Promise<TokenRedemption<{ token: AuthToken }>> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.col("lpcAuthTokens").doc(tokenHash);
      const token = await this.read<AuthToken>(ref, tx);
      if (!token || token.Purpose !== "LOGIN") return { result: "INVALID" as const };
      if (token.ConsumedAt) return { result: "USED" as const };
      if (token.RevokedAt) return { result: "REVOKED" as const };
      if (Date.parse(token.ExpiresAt) <= Date.parse(at)) return { result: "EXPIRED" as const };
      tx.update(ref, { ConsumedAt: ts(at) });
      return { result: "OK" as const, token: { ...token, ConsumedAt: at } };
    });
  }

  // ── Abuse protection ───────────────────────────────────────────────────
  hitRateLimit(key: string, rule: RateLimitRule, at: Date) {
    const windowMs = rule.windowMinutes * 60_000;
    const windowStart = Math.floor(at.getTime() / windowMs) * windowMs;
    const ref = this.col("lpcRateLimits").doc(sha256Hex(key));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.data() as { WindowStart?: number; Count?: number } | undefined;
      const count = data && data.WindowStart === windowStart ? (data.Count ?? 0) + 1 : 1;
      tx.set(ref, { WindowStart: windowStart, Count: count, PurgeAfter: Timestamp.fromMillis(windowStart + 2 * windowMs) });
      return count <= rule.limit;
    });
  }

  // ── Email outbox and delivery log ──────────────────────────────────────
  async createEmail(record: EmailRecord) {
    try {
      await this.col("lpcEmails").doc(record.EmailUUID).create(toFirestore(record));
      return "CREATED" as const;
    } catch (error) {
      if ((error as { code?: number }).code === 6) return "EXISTS" as const; // ALREADY_EXISTS
      throw error;
    }
  }

  getEmail(emailUUID: string) {
    return this.read<EmailRecord>(this.col("lpcEmails").doc(emailUUID));
  }

  async updateEmail(emailUUID: string, patch: Partial<EmailRecord>) {
    const ref = this.col("lpcEmails").doc(emailUUID);
    await this.db.runTransaction(async (tx) => {
      const current = await this.read<EmailRecord>(ref, tx);
      if (current) tx.update(ref, toFirestore(guardSendResult(current, patch)));
    });
  }

  claimEmailForSend(emailUUID: string, at: string, leaseUntil: string) {
    const ref = this.col("lpcEmails").doc(emailUUID);
    return this.db.runTransaction(async (tx) => {
      const e = await this.read<EmailRecord>(ref, tx);
      if (!e || !isDue(e, at)) return null;
      const patch: Partial<EmailRecord> = { Status: "SENDING", LeaseUntil: leaseUntil, NextAttemptAt: null, Attempts: e.Attempts + 1, UpdatedAt: at };
      tx.update(ref, toFirestore(patch));
      return { ...e, ...patch };
    });
  }

  async listDueEmailIds(at: string, limit: number) {
    const [queued, leased] = await Promise.all([
      this.col("lpcEmails").where("NextAttemptAt", "<=", ts(at)).orderBy("NextAttemptAt").limit(limit).get(),
      this.col("lpcEmails").where("LeaseUntil", "<=", ts(at)).orderBy("LeaseUntil").limit(limit).get(),
    ]);
    return [...new Set([...queued.docs, ...leased.docs].map((d) => d.id))].slice(0, limit);
  }

  applyWebhookEvent(input: { receipt: WebhookReceipt; emailUUID: string | null; resendEmailId: string | null; status: EmailStatus | null; at: string }) {
    const receiptId = /^[A-Za-z0-9_-]{1,200}$/.test(input.receipt.WebhookMessageId) ? input.receipt.WebhookMessageId : sha256Hex(input.receipt.WebhookMessageId);
    const receiptRef = this.col("lpcWebhookReceipts").doc(receiptId);
    return this.db.runTransaction(async (tx) => {
      if ((await tx.get(receiptRef)).exists) return { result: "DUPLICATE" as const };
      let emailRef: DocumentReference | null = input.emailUUID ? this.col("lpcEmails").doc(input.emailUUID) : null;
      let email = emailRef ? await this.read<EmailRecord>(emailRef, tx) : null;
      if (!email && input.resendEmailId) {
        const found = await tx.get(this.col("lpcEmails").where("ResendEmailId", "==", input.resendEmailId).limit(1));
        if (!found.empty) {
          emailRef = found.docs[0]!.ref;
          email = fromFirestore<EmailRecord>(found.docs[0]!.data());
        }
      }
      let outcome: "APPLIED" | "IGNORED" | "UNMATCHED" = "IGNORED";
      if (input.status) {
        if (!email || !emailRef) outcome = "UNMATCHED";
        else if (shouldAdvanceStatus(email.Status, input.status)) {
          const patch = webhookPatch(email, input.status, input.receipt.EventType, input.resendEmailId, input.at);
          tx.update(emailRef, toFirestore(patch));
          email = { ...email, ...patch };
          outcome = "APPLIED";
        }
      }
      if (outcome === "UNMATCHED") email = null;
      tx.create(receiptRef, toFirestore({ ...input.receipt, Outcome: outcome, EmailUUID: email?.EmailUUID ?? input.receipt.EmailUUID }));
      return { result: outcome, email };
    });
  }

  // ── Audit and settings ─────────────────────────────────────────────────
  async appendAudit(event: AuditEvent) {
    await this.col("lpcAuditEvents").doc(event.AuditEventUUID).create(toFirestore(event));
  }

  async listRecentAudit(types: readonly AuditEventType[], limit: number) {
    const snap = await this.col("lpcAuditEvents").where("Type", "in", [...types]).orderBy("OccurredAt", "desc").limit(limit).get();
    return snap.docs.map((d) => fromFirestore<AuditEvent>(d.data()) as AuditEvent);
  }

  getSettings() {
    return this.read<ClubSettings>(this.settingsRef());
  }

  async touchSettings(patch: Partial<Omit<ClubSettings, "TenantUUID">>) {
    await this.settingsRef().set(toFirestore({ ...patch, TenantUUID: this.tenantUUID }), { merge: true });
  }

  // ── Diagnostics ────────────────────────────────────────────────────────
  async countEmailsByStatus(since: string) {
    const entries = await Promise.all(
      EMAIL_STATUSES.map(async (status) => {
        const snap = await this.col("lpcEmails").where("Status", "==", status).where("CreatedAt", ">=", ts(since)).count().get();
        return [status, snap.data().count] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<EmailStatus, number>;
  }

  async countPendingInvitations(at: string) {
    const snap = await this.col("lpcInvitations").where("Status", "==", "PENDING").where("ExpiresAt", ">", ts(at)).count().get();
    return snap.data().count;
  }

  async countLoginTokensIssued(since: string) {
    const snap = await this.col("lpcAuthTokens").where("Purpose", "==", "LOGIN").where("CreatedAt", ">=", ts(since)).count().get();
    return snap.data().count;
  }
}

function isDue(e: EmailRecord, at: string): boolean {
  const now = Date.parse(at);
  if (e.Status === "QUEUED" || e.Status === "RETRY_SCHEDULED") return !e.NextAttemptAt || Date.parse(e.NextAttemptAt) <= now;
  if (e.Status === "SENDING") return !!e.LeaseUntil && Date.parse(e.LeaseUntil) <= now;
  return false;
}
