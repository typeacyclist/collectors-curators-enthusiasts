import { audit } from "../domain/audit.js";
import { addDays } from "../domain/clock.js";
import type { ServiceDeps } from "../domain/deps.js";
import type { EmailStatus } from "../domain/types.js";
import { EmailService } from "../email/email-service.js";
import { readWebhookHeaders, verifyWebhookSignature } from "./verify.js";

/** Email events the club records. Opens and clicks are never tracked (tracking is disabled). */
export const STATUS_FOR_EVENT: Record<string, EmailStatus> = {
  "email.sent": "SENT",
  "email.delivery_delayed": "DELIVERY_DELAYED",
  "email.delivered": "DELIVERED",
  "email.bounced": "BOUNCED",
  "email.failed": "FAILED",
  "email.suppressed": "SUPPRESSED",
  "email.complained": "COMPLAINED",
};

const PROBLEM_STATUSES = new Set<EmailStatus>(["BOUNCED", "FAILED", "SUPPRESSED", "COMPLAINED"]);
const RECEIPT_RETENTION_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WebhookRequest {
  rawBody: Buffer;
  header(name: string): string | undefined;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, string | boolean>;
}

function readTags(raw: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const t of raw) if (t && typeof t.name === "string" && typeof t.value === "string") tags[t.name] = t.value;
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string") tags[k] = v;
  }
  return tags;
}

/**
 * POST /api/webhooks/resend (guide R08).
 *
 * 1. Verify the Svix signature over the raw body; reject stale or future timestamps.
 * 2. Deduplicate on the webhook message id (Resend retries reuse it) atomically
 *    with the status update, so a crash between the two cannot lose an event.
 * 3. Match the email by its `email_uuid` tag (falling back to the Resend id),
 *    ignore events tagged for another tenant or environment, and advance the
 *    status by precedence so out-of-order events never regress it.
 * 4. Alert administrators about bounces, failures, suppressions and complaints.
 *
 * Returns 2xx for anything Resend should not retry. Storage errors propagate
 * as 500 so Resend retries the delivery.
 */
export async function handleResendWebhook(deps: ServiceDeps, request: WebhookRequest, webhookSecret: string): Promise<WebhookResponse> {
  const { repo, clock, config, logger } = deps;
  const now = clock.now();
  const headers = readWebhookHeaders((name) => request.header(name));
  const verification = verifyWebhookSignature(request.rawBody, headers, webhookSecret, now);
  if (!verification.ok) {
    logger.warn("lpc_webhook_rejected", { reason: verification.reason });
    return { status: verification.reason === "MISSING_HEADERS" ? 400 : 401, body: { error: "invalid signature" } };
  }

  let event: { type?: unknown; created_at?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    return { status: 400, body: { error: "malformed payload" } };
  }
  const type = typeof event.type === "string" ? event.type : "unknown";
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const tags = readTags(data.tags);
  const resendEmailId = typeof data.email_id === "string" ? data.email_id : null;
  const emailUUID = tags.email_uuid && UUID.test(tags.email_uuid) ? tags.email_uuid.toLowerCase() : null;
  const foreign = (tags.tenant_uuid && tags.tenant_uuid !== repo.tenantUUID) || (tags.app_env && tags.app_env !== config.appEnv);
  const status = foreign ? null : (STATUS_FOR_EVENT[type] ?? null);
  const eventAt = typeof event.created_at === "string" && !Number.isNaN(Date.parse(event.created_at)) ? new Date(event.created_at).toISOString() : now.toISOString();

  const applied = await repo.applyWebhookEvent({
    receipt: {
      WebhookMessageId: headers.id as string,
      TenantUUID: repo.tenantUUID,
      EventType: type.slice(0, 100),
      ResendEmailId: resendEmailId,
      EmailUUID: emailUUID,
      Outcome: "IGNORED",
      ReceivedAt: now.toISOString(),
      PurgeAfter: addDays(now, RECEIPT_RETENTION_DAYS).toISOString(),
    },
    emailUUID,
    resendEmailId,
    status,
    at: eventAt,
  });
  if (applied.result === "DUPLICATE") return { status: 200, body: { duplicate: true } };

  await repo.touchSettings({ LastWebhookReceivedAt: now.toISOString(), UpdatedAt: now.toISOString() });
  logger.info("lpc_webhook_processed", { type, outcome: applied.result, emailUUID: applied.email?.EmailUUID ?? emailUUID });

  const email = applied.email;
  if (applied.result === "APPLIED" && email && status && PROBLEM_STATUSES.has(status)) {
    const bounce = data.bounce as { type?: unknown; subType?: unknown } | undefined;
    const bounceKind = [bounce?.type, bounce?.subType].filter((v): v is string => typeof v === "string").map((v) => v.replace(/[^A-Za-z ]/g, "")).join("/");
    await audit(deps, "EMAIL_DELIVERY_PROBLEM", {
      subject: email.RecipientUserUUID,
      reason: type,
      detail: { emailUUID: email.EmailUUID, templateId: email.TemplateId, bounce: bounceKind || null },
    });
    if (email.TemplateId !== "ADMIN_ALERT") {
      await new EmailService(deps).alertAdmins(
        `A ${email.TemplateId} email to member ${email.RecipientUserUUID} reported ${type}${bounceKind ? ` (${bounceKind})` : ""}. The member's email address may need attention.`,
        `delivery:${email.EmailUUID}:${status}`,
      );
    }
  }
  return { status: 200, body: { received: true } };
}
