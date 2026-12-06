import type { TemplateId } from "../domain/types.js";

export interface OutboundEmail {
  from: string;
  replyTo: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  tenantUUID: string;
  /** APP_ENV, tagged so a webhook endpoint ignores events from other environments sharing the Resend account. */
  appEnv: string;
  emailUUID: string;
  templateId: TemplateId;
}

export type TransportResult =
  | { ok: true; providerId: string }
  | { ok: false; code: string; statusCode: number | null; disposition: FailureDisposition };

/**
 * RETRYABLE: transient (rate limit, provider 5xx, network); retry with backoff.
 * PERMANENT: the request itself is wrong (validation, sender, credentials); do not retry.
 * QUOTA: the account's daily or monthly quota is spent; do not retry automatically, alert.
 */
export type FailureDisposition = "RETRYABLE" | "PERMANENT" | "QUOTA";

export interface EmailTransport {
  send(email: OutboundEmail, idempotencyKey: string): Promise<TransportResult>;
}
