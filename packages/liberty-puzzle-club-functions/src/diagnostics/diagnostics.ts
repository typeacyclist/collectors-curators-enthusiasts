import { authorizeCaller, type CallerAuth } from "../auth/session.js";
import { formatFromHeader } from "../config.js";
import type { ServiceDeps } from "../domain/deps.js";
import { ClubError } from "../domain/errors.js";
import type { AuditEventType } from "../domain/types.js";
import { EmailService } from "../email/email-service.js";

const WINDOW_DAYS = 30;
const HEALTHY_SIGNAL_DAYS = 7;
const AUTH_AUDIT_TYPES: readonly AuditEventType[] = [
  "LOGIN_SUCCEEDED",
  "LOGIN_REJECTED",
  "LOGIN_LINK_RATE_LIMITED",
  "SESSIONS_REVOKED",
  "INVITATION_ACCEPTED",
  "INVITATION_REJECTED",
  "MEMBER_ACCESS_REVOKED",
  "MEMBER_ROLES_CHANGED",
];

export type CheckState = "VERIFIED" | "CONFIGURED" | "OPERATIONAL" | "CONNECTED" | "UNVERIFIED" | "MISSING" | "MANUAL_CHECK";

export interface EmailDiagnostics {
  windowDays: number;
  provider: "resend";
  environment: string;
  sender: string;
  replyTo: string;
  metrics: {
    emailsSent: number;
    delivered: number;
    failed: number;
    pendingInvitations: number;
    magicLinksIssued: number;
    deliveryRate: number | null;
    bounceRate: number | null;
    complaintRate: number | null;
    retryQueue: number;
  };
  checks: {
    sendingDomain: CheckState;
    apiCredentials: CheckState;
    webhook: CheckState;
    magicLinkService: CheckState;
    replyToMailbox: CheckState;
  };
  lastSuccessfulSendAt: string | null;
  lastWebhookReceivedAt: string | null;
  authenticationAudit: Array<{ type: string; reason: string | null; subjectUserUUID: string | null; occurredAt: string }>;
}

function ratio(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;
}

function recent(at: string | null, nowMs: number): boolean {
  return at !== null && nowMs - Date.parse(at) <= HEALTHY_SIGNAL_DAYS * 86_400_000;
}

/**
 * Admin View → Resend Email Services (guide section 10). A sending-only API key
 * cannot read domain or webhook configuration from Resend, so checks are
 * inferred from the club's own delivery evidence and say so.
 */
export async function getEmailDiagnostics(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  secrets: { apiKeyConfigured: boolean; webhookSecretConfigured: boolean },
): Promise<EmailDiagnostics> {
  await authorizeCaller(deps, auth, "ADMIN");
  const { repo, clock, config } = deps;
  const now = clock.now();
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const [counts, pendingInvitations, magicLinksIssued, settings, auditEvents] = await Promise.all([
    repo.countEmailsByStatus(since),
    repo.countPendingInvitations(now.toISOString()),
    repo.countLoginTokensIssued(since),
    repo.getSettings(),
    repo.listRecentAudit(AUTH_AUDIT_TYPES, 20),
  ]);

  const accepted = counts.SENT + counts.DELIVERY_DELAYED + counts.DELIVERED + counts.BOUNCED + counts.COMPLAINED + counts.SUPPRESSED;
  const delivered = counts.DELIVERED + counts.COMPLAINED;
  const failed = counts.FAILED + counts.BOUNCED + counts.SUPPRESSED;
  const lastSend = settings?.LastSuccessfulSendAt ?? null;
  const lastWebhook = settings?.LastWebhookReceivedAt ?? null;
  const nowMs = now.getTime();

  return {
    windowDays: WINDOW_DAYS,
    provider: "resend",
    environment: config.appEnv,
    sender: formatFromHeader(config.email),
    replyTo: config.email.replyTo,
    metrics: {
      emailsSent: accepted,
      delivered,
      failed,
      pendingInvitations,
      magicLinksIssued,
      deliveryRate: ratio(delivered, accepted),
      bounceRate: ratio(counts.BOUNCED, accepted),
      complaintRate: ratio(counts.COMPLAINED, accepted),
      retryQueue: counts.QUEUED + counts.SENDING + counts.RETRY_SCHEDULED,
    },
    checks: {
      // Delivery reaching recipients proves SPF/DKIM verification; otherwise check the Resend dashboard.
      sendingDomain: delivered > 0 ? "VERIFIED" : "UNVERIFIED",
      apiCredentials: !secrets.apiKeyConfigured ? "MISSING" : lastSend ? "VERIFIED" : "CONFIGURED",
      webhook: !secrets.webhookSecretConfigured ? "MISSING" : recent(lastWebhook, nowMs) ? "CONNECTED" : "UNVERIFIED",
      magicLinkService: secrets.apiKeyConfigured && recent(lastSend, nowMs) ? "OPERATIONAL" : "UNVERIFIED",
      // Inbound mail to the PuzzleMaster mailbox is outside Resend; DevOps confirms it (R02).
      replyToMailbox: "MANUAL_CHECK",
    },
    lastSuccessfulSendAt: lastSend,
    lastWebhookReceivedAt: lastWebhook,
    authenticationAudit: auditEvents.map((e) => ({ type: e.Type, reason: e.Reason, subjectUserUUID: e.SubjectUserUUID, occurredAt: e.OccurredAt })),
  };
}

/** "Send Test Email": sends an ADMIN_ALERT test message to the requesting administrator and reports the provider result. */
export async function sendTestEmail(deps: ServiceDeps, auth: CallerAuth | null | undefined): Promise<{ emailUUID: string; status: "SENT" | "FAILED"; errorCode: string | null }> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const allowed = await deps.repo.hitRateLimit(`test-email-${admin.UserUUID}`, { limit: 5, windowMinutes: 60 }, deps.clock.now());
  if (!allowed) throw new ClubError("resource-exhausted", "RATE_LIMITED", "Test email limit reached. Please try again later.");
  const outcome = await new EmailService(deps).sendNow({
    templateId: "ADMIN_ALERT",
    recipient: admin,
    variables: {
      displayName: admin.DisplayName,
      alertSummary: `This is a test email from Liberty Puzzle Club (${deps.config.appEnv}). If it reached your inbox, outbound email is working.`,
    },
  });
  return outcome;
}
