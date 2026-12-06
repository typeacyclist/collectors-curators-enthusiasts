import { Resend } from "resend";
import type { EmailTransport, FailureDisposition, OutboundEmail, TransportResult } from "./transport.js";

const RETRYABLE_CODES = new Set(["rate_limit_exceeded", "application_error", "internal_server_error", "concurrent_idempotent_requests"]);
const QUOTA_CODES = new Set(["daily_quota_exceeded", "monthly_quota_exceeded"]);

export function classifyResendError(code: string, statusCode: number | null): FailureDisposition {
  if (QUOTA_CODES.has(code)) return "QUOTA";
  if (RETRYABLE_CODES.has(code)) return "RETRYABLE";
  if (statusCode === null || statusCode === 429 || statusCode >= 500) return "RETRYABLE";
  return "PERMANENT";
}

/** Resend tag values allow ASCII letters, numbers, underscores and dashes only. */
function tagValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);
}

/**
 * Production transport. The API key must be a restricted, sending-only key
 * scoped to the club's sending domain (guide R03).
 */
export class ResendTransport implements EmailTransport {
  private readonly client: Resend;

  constructor(apiKey: string) {
    if (!apiKey.startsWith("re_")) throw new Error("RESEND_API_KEY is missing or malformed");
    this.client = new Resend(apiKey);
  }

  async send(email: OutboundEmail, idempotencyKey: string): Promise<TransportResult> {
    try {
      const { data, error } = await this.client.emails.send(
        {
          from: email.from,
          to: [email.to],
          replyTo: email.replyTo,
          subject: email.subject,
          html: email.html,
          text: email.text,
          headers: { "X-Entity-Ref-ID": email.emailUUID },
          tags: [
            { name: "tenant_uuid", value: tagValue(email.tenantUUID) },
            { name: "email_uuid", value: tagValue(email.emailUUID) },
            { name: "template", value: tagValue(email.templateId) },
            { name: "app_env", value: tagValue(email.appEnv) },
          ],
        },
        { idempotencyKey },
      );
      if (error || !data) {
        const code = error?.name ?? "application_error";
        const statusCode = error?.statusCode ?? null;
        return { ok: false, code, statusCode, disposition: classifyResendError(code, statusCode) };
      }
      return { ok: true, providerId: data.id };
    } catch {
      return { ok: false, code: "network_error", statusCode: null, disposition: "RETRYABLE" };
    }
  }
}
