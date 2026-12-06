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

/**
 * Storage port for one club tenant. Each method is atomic: the Firestore
 * adapter runs it in a single transaction, and the in-memory adapter performs
 * it without yielding. Services never compose read-then-write sequences that
 * must be atomic out of separate calls.
 *
 * An adapter instance is bound to exactly one `TenantUUID`, and every record it
 * reads or writes lives under that tenant's path.
 */
export interface ClubRepository {
  readonly tenantUUID: string;

  // ── Members ────────────────────────────────────────────────────────────
  getMember(userUUID: string): Promise<ClubMember | null>;
  getMemberByEmailHash(emailHash: string): Promise<ClubMember | null>;
  getMemberByAuthUid(authUid: string): Promise<ClubMember | null>;
  listActiveAdmins(): Promise<ClubMember[]>;
  recordSignIn(userUUID: string, at: string): Promise<void>;
  /** Sets `SessionsRevokedAt` so sessions authenticated earlier are rejected. */
  revokeSessions(userUUID: string, at: string): Promise<boolean>;
  /** Replaces the member's roles unless doing so would leave no active administrator. */
  updateMemberRoles(userUUID: string, roles: ClubRole[], at: string): Promise<"UPDATED" | "NOT_FOUND" | "LAST_ADMIN">;
  /**
   * Suspends or revokes a member: closes pending invitations, revokes their
   * tokens and revokes sessions. Refuses to remove the last active administrator.
   */
  revokeMemberAccess(
    userUUID: string,
    status: "SUSPENDED" | "REVOKED",
    at: string,
  ): Promise<"UPDATED" | "NOT_FOUND" | "LAST_ADMIN">;

  // ── Invitations ────────────────────────────────────────────────────────
  /** Creates the member, its unique-email index entry, the invitation and its token. */
  createInvitedMember(input: { member: ClubMember; invitation: ClubInvitation; token: AuthToken }): Promise<"CREATED" | "EMAIL_TAKEN">;
  /**
   * Supersedes any pending invitation for the member, returns the member to
   * INVITED with the given roles, and stores the new invitation and token.
   */
  reissueInvitation(input: {
    userUUID: string;
    roles: ClubRole[];
    invitation: ClubInvitation;
    token: AuthToken;
    at: string;
  }): Promise<{ result: "REISSUED"; member: ClubMember } | { result: "NOT_FOUND" | "ALREADY_ACTIVE" }>;
  cancelInvitation(invitationUUID: string, at: string): Promise<{ result: "CANCELLED"; userUUID: string } | { result: "NOT_FOUND" | "NOT_PENDING" }>;
  getInvitation(invitationUUID: string): Promise<ClubInvitation | null>;
  listMembers(): Promise<ClubMember[]>;
  listInvitations(status: ClubInvitation["Status"]): Promise<ClubInvitation[]>;
  /** Marks a pending invitation whose expiry has passed as EXPIRED and revokes its token. */
  expireInvitation(invitationUUID: string, at: string): Promise<boolean>;
  /** Non-consuming lookup used to prepare an acceptance. */
  peekInvitationToken(tokenHash: string): Promise<{ token: AuthToken; invitation: ClubInvitation; member: ClubMember } | null>;
  /**
   * Consumes the invitation token, marks the invitation ACCEPTED and the member
   * ACTIVE with a verified email and linked Firebase uid. An expired pending
   * invitation is marked EXPIRED instead. CONFLICT means the Firebase uid is
   * already linked to a different member.
   */
  acceptInvitation(tokenHash: string, authUid: string, at: string): Promise<TokenRedemption<{ member: ClubMember; invitation: ClubInvitation }>>;

  // ── Login tokens ───────────────────────────────────────────────────────
  createAuthToken(token: AuthToken): Promise<void>;
  /** Single-use redemption of a LOGIN token. */
  consumeLoginToken(tokenHash: string, at: string): Promise<TokenRedemption<{ token: AuthToken }>>;

  // ── Abuse protection ───────────────────────────────────────────────────
  /** Counts one hit against a fixed window. Returns false once the limit is exceeded. */
  hitRateLimit(key: string, rule: RateLimitRule, at: Date): Promise<boolean>;

  // ── Email outbox and delivery log ──────────────────────────────────────
  /** Create-if-absent keyed by `EmailUUID`; a duplicate is reported, not overwritten. */
  createEmail(record: EmailRecord): Promise<"CREATED" | "EXISTS">;
  getEmail(emailUUID: string): Promise<EmailRecord | null>;
  /**
   * Applies a service-side patch. A SENT result never overwrites a delivery
   * status a webhook has already recorded (see `guardSendResult`).
   */
  updateEmail(emailUUID: string, patch: Partial<EmailRecord>): Promise<void>;
  /**
   * Leases a queued or retry-due email (or one whose previous lease expired)
   * for sending and increments `Attempts`. Returns null when not claimable.
   *
   * Invariant kept by every transition: `NextAttemptAt` is set only while an
   * email is QUEUED or RETRY_SCHEDULED, and `LeaseUntil` only while SENDING, so
   * due work is found with two single-field range queries.
   */
  claimEmailForSend(emailUUID: string, at: string, leaseUntil: string): Promise<EmailRecord | null>;
  listDueEmailIds(at: string, limit: number): Promise<string[]>;
  /**
   * Applies a verified webhook event once: records the receipt keyed by the
   * webhook message id and advances the matching email's status by precedence.
   */
  applyWebhookEvent(input: {
    receipt: WebhookReceipt;
    emailUUID: string | null;
    resendEmailId: string | null;
    status: EmailStatus | null;
    at: string;
  }): Promise<{ result: "DUPLICATE" } | { result: "APPLIED" | "IGNORED" | "UNMATCHED"; email: EmailRecord | null }>;

  // ── Audit and settings ─────────────────────────────────────────────────
  appendAudit(event: AuditEvent): Promise<void>;
  listRecentAudit(types: readonly AuditEventType[], limit: number): Promise<AuditEvent[]>;
  getSettings(): Promise<ClubSettings | null>;
  touchSettings(patch: Partial<Omit<ClubSettings, "TenantUUID">>): Promise<void>;

  // ── Diagnostics ────────────────────────────────────────────────────────
  countEmailsByStatus(since: string): Promise<Record<EmailStatus, number>>;
  countPendingInvitations(at: string): Promise<number>;
  countLoginTokensIssued(since: string): Promise<number>;
}

export type TokenRedemption<T> =
  | ({ result: "OK" } & T)
  | { result: "INVALID" | "USED" | "EXPIRED" | "REVOKED" | "NOT_PENDING" | "CONFLICT" };

/**
 * Delivery precedence. A webhook can only move an email to an equal or higher
 * rank, so a late `email.sent` never overwrites `email.delivered`, while a
 * complaint after delivery is still recorded.
 */
export const EMAIL_STATUS_RANK: Record<EmailStatus, number> = {
  QUEUED: 0,
  SENDING: 1,
  RETRY_SCHEDULED: 1,
  SENT: 2,
  DELIVERY_DELAYED: 3,
  DELIVERED: 4,
  BOUNCED: 5,
  FAILED: 5,
  SUPPRESSED: 5,
  COMPLAINED: 6,
};

export function shouldAdvanceStatus(current: EmailStatus, next: EmailStatus): boolean {
  return EMAIL_STATUS_RANK[next] >= EMAIL_STATUS_RANK[current] && current !== next;
}

/** True when removing `userUUID` from the active administrators would leave none. */
export function wouldRemoveLastAdmin(activeAdmins: readonly ClubMember[], userUUID: string): boolean {
  return activeAdmins.some((m) => m.UserUUID === userUUID) && activeAdmins.every((m) => m.UserUUID === userUUID);
}

/**
 * The provider's webhook can arrive before the sender records its own result.
 * Drop a SENT status from a service patch when the email already holds a
 * later, webhook-reported status; the other fields (provider id, timestamps)
 * still apply.
 */
export function guardSendResult(current: EmailRecord, patch: Partial<EmailRecord>): Partial<EmailRecord> {
  if (patch.Status === "SENT" && EMAIL_STATUS_RANK[current.Status] > EMAIL_STATUS_RANK.SENT) {
    const { Status: _dropped, ...rest } = patch;
    return rest;
  }
  return patch;
}

/** Fields written when a webhook advances an email's status. Shared by both adapters. */
export function webhookPatch(current: EmailRecord, status: EmailStatus, eventType: string, resendEmailId: string | null, at: string): Partial<EmailRecord> {
  const patch: Partial<EmailRecord> = { Status: status, LastEventType: eventType, LastEventAt: at, UpdatedAt: at };
  if (!current.ResendEmailId && resendEmailId) patch.ResendEmailId = resendEmailId;
  if (status === "SENT" && !current.SentAt) patch.SentAt = at;
  if (status === "DELIVERED") patch.DeliveredAt = at;
  if (current.Status === "SENDING" || current.Status === "RETRY_SCHEDULED") {
    patch.LeaseUntil = null;
    patch.NextAttemptAt = null;
  }
  return patch;
}
