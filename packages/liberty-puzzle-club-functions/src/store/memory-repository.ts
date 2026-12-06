import type { RateLimitRule } from "../config.js";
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

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory adapter for unit tests and local experiments. Each method runs to
 * completion without awaiting, which gives it the same atomicity as a
 * Firestore transaction in a single-threaded runtime.
 */
export class MemoryClubRepository implements ClubRepository {
  readonly members = new Map<string, ClubMember>();
  readonly emailIndex = new Map<string, string>();
  readonly invitations = new Map<string, ClubInvitation>();
  readonly tokens = new Map<string, AuthToken>();
  readonly emails = new Map<string, EmailRecord>();
  readonly receipts = new Map<string, WebhookReceipt>();
  readonly auditLog: AuditEvent[] = [];
  readonly rateLimits = new Map<string, { windowStart: number; count: number }>();
  settings: ClubSettings | null = null;

  constructor(readonly tenantUUID: string) {}

  /** Test helper: inserts an active member directly (the production path is invitation acceptance or the bootstrap script). */
  seedMember(member: ClubMember): void {
    this.members.set(member.UserUUID, clone(member));
    this.emailIndex.set(member.EmailHash, member.UserUUID);
  }

  async getMember(userUUID: string) {
    const m = this.members.get(userUUID);
    return m ? clone(m) : null;
  }

  async getMemberByEmailHash(emailHash: string) {
    const id = this.emailIndex.get(emailHash);
    return id ? this.getMember(id) : null;
  }

  async getMemberByAuthUid(authUid: string) {
    const m = [...this.members.values()].find((x) => x.AuthUID === authUid);
    return m ? clone(m) : null;
  }

  async listActiveAdmins() {
    return this.activeAdmins().map(clone);
  }

  private activeAdmins(): ClubMember[] {
    return [...this.members.values()].filter((m) => m.Status === "ACTIVE" && m.Roles.includes("ADMIN"));
  }

  private touchMember(m: ClubMember, at: string, patch: Partial<ClubMember>): void {
    Object.assign(m, patch, { UpdatedAt: at, Version: m.Version + 1 });
  }

  async recordSignIn(userUUID: string, at: string) {
    const m = this.members.get(userUUID);
    if (m) this.touchMember(m, at, { LastSignInAt: at });
  }

  async revokeSessions(userUUID: string, at: string) {
    const m = this.members.get(userUUID);
    if (!m) return false;
    this.touchMember(m, at, { SessionsRevokedAt: at });
    return true;
  }

  async updateMemberRoles(userUUID: string, roles: ClubRole[], at: string) {
    const m = this.members.get(userUUID);
    if (!m) return "NOT_FOUND" as const;
    if (!roles.includes("ADMIN") && wouldRemoveLastAdmin(this.activeAdmins(), userUUID)) return "LAST_ADMIN" as const;
    this.touchMember(m, at, { Roles: [...roles] });
    return "UPDATED" as const;
  }

  async revokeMemberAccess(userUUID: string, status: "SUSPENDED" | "REVOKED", at: string) {
    const m = this.members.get(userUUID);
    if (!m) return "NOT_FOUND" as const;
    if (wouldRemoveLastAdmin(this.activeAdmins(), userUUID)) return "LAST_ADMIN" as const;
    this.closePendingInvitations(userUUID, "CANCELLED", at);
    this.touchMember(m, at, { Status: status, SessionsRevokedAt: at });
    return "UPDATED" as const;
  }

  private closePendingInvitations(userUUID: string, status: "CANCELLED" | "SUPERSEDED", at: string): void {
    for (const inv of this.invitations.values()) {
      if (inv.UserUUID !== userUUID || inv.Status !== "PENDING") continue;
      Object.assign(inv, { Status: status, ClosedAt: at, UpdatedAt: at });
      const token = this.tokens.get(inv.TokenHash);
      if (token && !token.RevokedAt) token.RevokedAt = at;
    }
  }

  async createInvitedMember(input: { member: ClubMember; invitation: ClubInvitation; token: AuthToken }) {
    if (this.emailIndex.has(input.member.EmailHash)) return "EMAIL_TAKEN" as const;
    this.members.set(input.member.UserUUID, clone(input.member));
    this.emailIndex.set(input.member.EmailHash, input.member.UserUUID);
    this.invitations.set(input.invitation.InvitationUUID, clone(input.invitation));
    this.tokens.set(input.token.TokenHash, clone(input.token));
    return "CREATED" as const;
  }

  async reissueInvitation(input: { userUUID: string; roles: ClubRole[]; invitation: ClubInvitation; token: AuthToken; at: string }) {
    const m = this.members.get(input.userUUID);
    if (!m) return { result: "NOT_FOUND" as const };
    if (m.Status === "ACTIVE") return { result: "ALREADY_ACTIVE" as const };
    this.closePendingInvitations(input.userUUID, "SUPERSEDED", input.at);
    this.touchMember(m, input.at, { Status: "INVITED", Roles: [...input.roles] });
    this.invitations.set(input.invitation.InvitationUUID, clone(input.invitation));
    this.tokens.set(input.token.TokenHash, clone(input.token));
    return { result: "REISSUED" as const, member: clone(m) };
  }

  async cancelInvitation(invitationUUID: string, at: string) {
    const inv = this.invitations.get(invitationUUID);
    if (!inv) return { result: "NOT_FOUND" as const };
    if (inv.Status !== "PENDING") return { result: "NOT_PENDING" as const };
    this.closePendingInvitations(inv.UserUUID, "CANCELLED", at);
    const m = this.members.get(inv.UserUUID);
    if (m && m.Status === "INVITED") this.touchMember(m, at, { Status: "REVOKED" });
    return { result: "CANCELLED" as const, userUUID: inv.UserUUID };
  }

  async getInvitation(invitationUUID: string) {
    const inv = this.invitations.get(invitationUUID);
    return inv ? clone(inv) : null;
  }

  async listMembers() {
    return [...this.members.values()].map(clone);
  }

  async listInvitations(status: ClubInvitation["Status"]) {
    return [...this.invitations.values()].filter((i) => i.Status === status).map(clone);
  }

  async expireInvitation(invitationUUID: string, at: string) {
    const inv = this.invitations.get(invitationUUID);
    if (!inv || inv.Status !== "PENDING" || Date.parse(inv.ExpiresAt) > Date.parse(at)) return false;
    Object.assign(inv, { Status: "EXPIRED", ClosedAt: at, UpdatedAt: at });
    const token = this.tokens.get(inv.TokenHash);
    if (token && !token.RevokedAt) token.RevokedAt = at;
    return true;
  }

  async peekInvitationToken(tokenHash: string) {
    const token = this.tokens.get(tokenHash);
    if (!token || token.Purpose !== "INVITATION" || !token.InvitationUUID) return null;
    const invitation = this.invitations.get(token.InvitationUUID);
    const member = this.members.get(token.UserUUID);
    if (!invitation || !member) return null;
    return { token: clone(token), invitation: clone(invitation), member: clone(member) };
  }

  async acceptInvitation(tokenHash: string, authUid: string, at: string): Promise<TokenRedemption<{ member: ClubMember; invitation: ClubInvitation }>> {
    const token = this.tokens.get(tokenHash);
    if (!token || token.Purpose !== "INVITATION" || !token.InvitationUUID) return { result: "INVALID" };
    const invitation = this.invitations.get(token.InvitationUUID);
    const member = this.members.get(token.UserUUID);
    if (!invitation || !member) return { result: "INVALID" };
    if (token.ConsumedAt) return { result: "USED" };
    if (token.RevokedAt) return { result: "REVOKED" };
    if (invitation.Status !== "PENDING" || member.Status !== "INVITED") return { result: "NOT_PENDING" };
    if (Date.parse(token.ExpiresAt) <= Date.parse(at)) {
      Object.assign(invitation, { Status: "EXPIRED", ClosedAt: at, UpdatedAt: at });
      token.RevokedAt = at;
      return { result: "EXPIRED" };
    }
    if ([...this.members.values()].some((m) => m.AuthUID === authUid && m.UserUUID !== member.UserUUID)) return { result: "CONFLICT" };
    token.ConsumedAt = at;
    Object.assign(invitation, { Status: "ACCEPTED", AcceptedAt: at, ClosedAt: at, UpdatedAt: at });
    this.touchMember(member, at, { Status: "ACTIVE", AuthUID: authUid, EmailVerifiedAt: at, Roles: [...invitation.Roles] });
    return { result: "OK", member: clone(member), invitation: clone(invitation) };
  }

  async createAuthToken(token: AuthToken) {
    this.tokens.set(token.TokenHash, clone(token));
  }

  async consumeLoginToken(tokenHash: string, at: string): Promise<TokenRedemption<{ token: AuthToken }>> {
    const token = this.tokens.get(tokenHash);
    if (!token || token.Purpose !== "LOGIN") return { result: "INVALID" };
    if (token.ConsumedAt) return { result: "USED" };
    if (token.RevokedAt) return { result: "REVOKED" };
    if (Date.parse(token.ExpiresAt) <= Date.parse(at)) return { result: "EXPIRED" };
    token.ConsumedAt = at;
    return { result: "OK", token: clone(token) };
  }

  async hitRateLimit(key: string, rule: RateLimitRule, at: Date) {
    const windowMs = rule.windowMinutes * 60_000;
    const windowStart = Math.floor(at.getTime() / windowMs) * windowMs;
    const entry = this.rateLimits.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      this.rateLimits.set(key, { windowStart, count: 1 });
      return 1 <= rule.limit;
    }
    entry.count += 1;
    return entry.count <= rule.limit;
  }

  async createEmail(record: EmailRecord) {
    if (this.emails.has(record.EmailUUID)) return "EXISTS" as const;
    this.emails.set(record.EmailUUID, clone(record));
    return "CREATED" as const;
  }

  async getEmail(emailUUID: string) {
    const e = this.emails.get(emailUUID);
    return e ? clone(e) : null;
  }

  async updateEmail(emailUUID: string, patch: Partial<EmailRecord>) {
    const e = this.emails.get(emailUUID);
    if (e) Object.assign(e, guardSendResult(e, clone(patch)));
  }

  private isDue(e: EmailRecord, at: string): boolean {
    const now = Date.parse(at);
    if (e.Status === "QUEUED" || e.Status === "RETRY_SCHEDULED") return !e.NextAttemptAt || Date.parse(e.NextAttemptAt) <= now;
    if (e.Status === "SENDING") return !!e.LeaseUntil && Date.parse(e.LeaseUntil) <= now;
    return false;
  }

  async claimEmailForSend(emailUUID: string, at: string, leaseUntil: string) {
    const e = this.emails.get(emailUUID);
    if (!e || !this.isDue(e, at)) return null;
    Object.assign(e, { Status: "SENDING", LeaseUntil: leaseUntil, NextAttemptAt: null, Attempts: e.Attempts + 1, UpdatedAt: at });
    return clone(e);
  }

  async listDueEmailIds(at: string, limit: number) {
    return [...this.emails.values()].filter((e) => this.isDue(e, at)).slice(0, limit).map((e) => e.EmailUUID);
  }

  async applyWebhookEvent(input: { receipt: WebhookReceipt; emailUUID: string | null; resendEmailId: string | null; status: EmailStatus | null; at: string }) {
    if (this.receipts.has(input.receipt.WebhookMessageId)) return { result: "DUPLICATE" as const };
    let email =
      (input.emailUUID ? this.emails.get(input.emailUUID) : undefined) ??
      (input.resendEmailId ? [...this.emails.values()].find((e) => e.ResendEmailId === input.resendEmailId) : undefined);
    let outcome: "APPLIED" | "IGNORED" | "UNMATCHED" = "IGNORED";
    if (input.status) {
      if (!email) outcome = "UNMATCHED";
      else if (shouldAdvanceStatus(email.Status, input.status)) {
        Object.assign(email, webhookPatch(email, input.status, input.receipt.EventType, input.resendEmailId, input.at));
        outcome = "APPLIED";
      }
    }
    if (outcome === "UNMATCHED") email = undefined;
    this.receipts.set(input.receipt.WebhookMessageId, { ...clone(input.receipt), Outcome: outcome, EmailUUID: email?.EmailUUID ?? input.receipt.EmailUUID });
    return { result: outcome, email: email ? clone(email) : null };
  }

  async appendAudit(event: AuditEvent) {
    this.auditLog.push(clone(event));
  }

  async listRecentAudit(types: readonly AuditEventType[], limit: number) {
    return this.auditLog
      .filter((e) => types.includes(e.Type))
      .sort((a, b) => b.OccurredAt.localeCompare(a.OccurredAt))
      .slice(0, limit)
      .map(clone);
  }

  async getSettings() {
    return this.settings ? clone(this.settings) : null;
  }

  async touchSettings(patch: Partial<Omit<ClubSettings, "TenantUUID">>) {
    this.settings = {
      TenantUUID: this.tenantUUID,
      LastSuccessfulSendAt: null,
      LastWebhookReceivedAt: null,
      UpdatedAt: new Date(0).toISOString(),
      ...this.settings,
      ...clone(patch),
    };
  }

  async countEmailsByStatus(since: string) {
    const counts = Object.fromEntries(EMAIL_STATUSES.map((s) => [s, 0])) as Record<EmailStatus, number>;
    for (const e of this.emails.values()) if (e.CreatedAt >= since) counts[e.Status] += 1;
    return counts;
  }

  async countPendingInvitations(at: string) {
    return [...this.invitations.values()].filter((i) => i.Status === "PENDING" && i.ExpiresAt > at).length;
  }

  async countLoginTokensIssued(since: string) {
    return [...this.tokens.values()].filter((t) => t.Purpose === "LOGIN" && t.CreatedAt >= since).length;
  }
}
