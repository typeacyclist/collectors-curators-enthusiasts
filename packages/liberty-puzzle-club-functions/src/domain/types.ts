/**
 * Records stored by the Liberty Puzzle Club email and authentication module.
 *
 * Shapes mirror `packages/contracts/schemas/liberty-puzzle-club.schema.json`.
 * Every record carries `TenantUUID`; every timestamp is an ISO-8601 UTC string.
 * No record stores a raw Magic Link or invitation token. Email records store
 * the recipient's `UserUUID`, never the address.
 */

export const CLUB_ROLES = ["MEMBER", "ADMIN"] as const;
export type ClubRole = (typeof CLUB_ROLES)[number];

export const MEMBER_STATUSES = ["INVITED", "ACTIVE", "SUSPENDED", "REVOKED"] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export interface ClubMember {
  UserUUID: string;
  TenantUUID: string;
  /** Normalized (trimmed, lower-cased) address. Never returned to other members. */
  Email: string;
  EmailHash: string;
  DisplayName: string;
  /** Cumulative: every member holds MEMBER; administrators also hold ADMIN. */
  Roles: ClubRole[];
  Status: MemberStatus;
  /** Firebase Authentication uid, linked when the invitation is accepted. */
  AuthUID: string | null;
  EmailVerifiedAt: string | null;
  LastSignInAt: string | null;
  /** Sessions authenticated before this instant are rejected. */
  SessionsRevokedAt: string | null;
  InvitedByUserUUID: string | null;
  Version: number;
  CreatedAt: string;
  UpdatedAt: string;
}

export const INVITATION_STATUSES = ["PENDING", "ACCEPTED", "CANCELLED", "SUPERSEDED", "EXPIRED"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

export interface ClubInvitation {
  InvitationUUID: string;
  TenantUUID: string;
  UserUUID: string;
  Roles: ClubRole[];
  Status: InvitationStatus;
  TokenHash: string;
  InvitedByUserUUID: string;
  ExpiresAt: string;
  CreatedAt: string;
  UpdatedAt: string;
  AcceptedAt: string | null;
  ClosedAt: string | null;
  EmailUUID: string | null;
}

export const AUTH_TOKEN_PURPOSES = ["LOGIN", "INVITATION"] as const;
export type AuthTokenPurpose = (typeof AUTH_TOKEN_PURPOSES)[number];

export const PORTALS = ["ADMIN", "MEMBER"] as const;
export type Portal = (typeof PORTALS)[number];

export interface AuthToken {
  /** SHA-256 of the raw token (hex). The raw token exists only in the email. */
  TokenHash: string;
  TenantUUID: string;
  Purpose: AuthTokenPurpose;
  UserUUID: string;
  InvitationUUID: string | null;
  RequestedPortal: Portal;
  ExpiresAt: string;
  ConsumedAt: string | null;
  RevokedAt: string | null;
  CreatedAt: string;
  /** Firestore TTL policy field: the record is purged after this instant. */
  PurgeAfter: string;
}

export const TEMPLATE_IDS = [
  "AUTH_MAGIC_LINK",
  "MEMBER_INVITATION",
  "MEMBER_WELCOME",
  "PUZZLE_REQUEST",
  "REQUEST_ACCEPTED",
  "REQUEST_DEFERRED",
  "REQUEST_DECLINED",
  "PUZZLE_HANDOFF",
  "ADMIN_ALERT",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export const EMAIL_STATUSES = [
  "QUEUED",
  "SENDING",
  "RETRY_SCHEDULED",
  "SENT",
  "DELIVERY_DELAYED",
  "DELIVERED",
  "BOUNCED",
  "FAILED",
  "SUPPRESSED",
  "COMPLAINED",
] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/**
 * Template variables that may be persisted with a queued email. Secret-bearing
 * templates (Magic Links, invitations) are never queued: they are rendered and
 * sent within the request so the raw token is never written to storage.
 */
export type QueuedTemplateData = Record<string, string>;

export interface EmailRecord {
  EmailUUID: string;
  TenantUUID: string;
  TemplateId: TemplateId;
  RecipientUserUUID: string;
  Status: EmailStatus;
  /** Only for queued, non-secret templates; null for secret-bearing sends. */
  TemplateData: QueuedTemplateData | null;
  /** Sent to Resend as the Idempotency-Key header. */
  IdempotencyKey: string;
  ResendEmailId: string | null;
  Attempts: number;
  NextAttemptAt: string | null;
  LeaseUntil: string | null;
  LastErrorCode: string | null;
  LastEventType: string | null;
  LastEventAt: string | null;
  SentAt: string | null;
  DeliveredAt: string | null;
  CreatedAt: string;
  UpdatedAt: string;
}

export const AUDIT_EVENT_TYPES = [
  "LOGIN_LINK_REQUESTED",
  "LOGIN_LINK_SUPPRESSED",
  "LOGIN_LINK_RATE_LIMITED",
  "LOGIN_SUCCEEDED",
  "LOGIN_REJECTED",
  "LOGOUT",
  "SESSIONS_REVOKED",
  "INVITATION_CREATED",
  "INVITATION_RESENT",
  "INVITATION_CANCELLED",
  "INVITATION_ACCEPTED",
  "INVITATION_REJECTED",
  "MEMBER_ROLES_CHANGED",
  "MEMBER_ACCESS_REVOKED",
  "EMAIL_SEND_FAILED",
  "EMAIL_DELIVERY_PROBLEM",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/** Append-only. Never contains tokens, token hashes, raw email addresses or IP addresses. */
export interface AuditEvent {
  AuditEventUUID: string;
  TenantUUID: string;
  Type: AuditEventType;
  ActorUserUUID: string | null;
  SubjectUserUUID: string | null;
  /** Present only when no member could be resolved (for example, an unknown address). */
  EmailHash: string | null;
  Reason: string | null;
  Detail: Record<string, string | number | boolean | null> | null;
  OccurredAt: string;
}

export interface WebhookReceipt {
  /** The `svix-id` header; Resend reuses it when it retries a delivery. */
  WebhookMessageId: string;
  TenantUUID: string;
  EventType: string;
  ResendEmailId: string | null;
  EmailUUID: string | null;
  Outcome: "APPLIED" | "IGNORED" | "UNMATCHED";
  ReceivedAt: string;
  PurgeAfter: string;
}

export interface ClubSettings {
  TenantUUID: string;
  LastSuccessfulSendAt: string | null;
  LastWebhookReceivedAt: string | null;
  UpdatedAt: string;
}
