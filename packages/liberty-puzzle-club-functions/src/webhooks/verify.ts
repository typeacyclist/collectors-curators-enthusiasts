import { createHmac } from "node:crypto";
import { constantTimeEqual } from "../domain/crypto.js";

/**
 * Resend signs webhooks with Svix (Standard Webhooks): HMAC-SHA256 over
 * `${id}.${timestamp}.${rawBody}` keyed by the base64 part of the `whsec_`
 * signing secret, sent as one or more space-separated `v1,<base64>` entries.
 *
 * Verification must use the exact raw request bytes; re-serialized JSON will
 * not match. Implemented here (rather than via the SDK) so the clock and
 * tolerance are injectable and the behaviour is unit-tested.
 */

export interface WebhookHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

export function readWebhookHeaders(get: (name: string) => string | undefined): WebhookHeaders {
  return {
    id: get("svix-id") ?? get("webhook-id"),
    timestamp: get("svix-timestamp") ?? get("webhook-timestamp"),
    signature: get("svix-signature") ?? get("webhook-signature"),
  };
}

export type VerificationResult = { ok: true } | { ok: false; reason: "MISSING_HEADERS" | "SECRET_INVALID" | "STALE" | "FUTURE" | "SIGNATURE_MISMATCH" };

export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export function signWebhook(secret: string, id: string, timestamp: string, rawBody: Buffer | string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest("base64");
}

export function verifyWebhookSignature(
  rawBody: Buffer | string,
  headers: WebhookHeaders,
  secret: string,
  now: Date,
  toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS,
): VerificationResult {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return { ok: false, reason: "MISSING_HEADERS" };
  if (!/^whsec_[A-Za-z0-9+/=]{16,}$/.test(secret)) return { ok: false, reason: "SECRET_INVALID" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "STALE" };

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const sent = Number(timestamp);
  if (nowSeconds - sent > toleranceSeconds) return { ok: false, reason: "STALE" };
  if (sent - nowSeconds > toleranceSeconds) return { ok: false, reason: "FUTURE" };

  const expected = Buffer.from(signWebhook(secret, id, timestamp, rawBody), "base64");
  for (const entry of signature.split(" ")) {
    const [version, value] = entry.split(",", 2);
    if (version !== "v1" || !value) continue;
    if (constantTimeEqual(Buffer.from(value, "base64"), expected)) return { ok: true };
  }
  return { ok: false, reason: "SIGNATURE_MISMATCH" };
}
