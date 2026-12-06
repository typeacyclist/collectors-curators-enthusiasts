import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { readWebhookHeaders, signWebhook, verifyWebhookSignature } from "../src/webhooks/verify.js";

const SECRET = `whsec_${Buffer.from("liberty-puzzle-club-test-signing-key").toString("base64")}`;
const body = Buffer.from(JSON.stringify({ type: "email.delivered", data: { email_id: "re_1" } }));

function headersAt(seconds: number, payload: Buffer | string = body, secret = SECRET) {
  const timestamp = String(seconds);
  return { id: "msg_test_1", timestamp, signature: `v1,${signWebhook(secret, "msg_test_1", timestamp, payload)}` };
}

describe("Resend (Svix) webhook signature verification", () => {
  const now = new Date("2026-12-06T15:00:00Z");
  const nowSeconds = Math.floor(now.getTime() / 1000);

  it("accepts a correctly signed request", () => {
    expect(verifyWebhookSignature(body, headersAt(nowSeconds), SECRET, now)).toEqual({ ok: true });
  });

  it("is compatible with the Standard Webhooks reference implementation used by the Resend SDK", () => {
    const realNow = new Date();
    const seconds = Math.floor(realNow.getTime() / 1000);
    const headers = headersAt(seconds);
    expect(() =>
      new Webhook(SECRET).verify(body.toString(), { "webhook-id": headers.id, "webhook-timestamp": headers.timestamp, "webhook-signature": headers.signature }),
    ).not.toThrow();
    const reference = new Webhook(SECRET).sign("msg_test_1", new Date(seconds * 1000), body.toString());
    expect(verifyWebhookSignature(body, { ...headers, signature: reference }, SECRET, realNow)).toEqual({ ok: true });
  });

  it("rejects a modified body, a wrong secret and missing headers", () => {
    const tampered = Buffer.from(body.toString().replace("delivered", "bounced"));
    expect(verifyWebhookSignature(tampered, headersAt(nowSeconds), SECRET, now)).toEqual({ ok: false, reason: "SIGNATURE_MISMATCH" });
    const other = `whsec_${Buffer.from("a-different-signing-key-entirely").toString("base64")}`;
    expect(verifyWebhookSignature(body, headersAt(nowSeconds, body, other), SECRET, now)).toEqual({ ok: false, reason: "SIGNATURE_MISMATCH" });
    expect(verifyWebhookSignature(body, { id: undefined, timestamp: "1", signature: "v1,x" }, SECRET, now)).toEqual({ ok: false, reason: "MISSING_HEADERS" });
  });

  it("rejects stale and future-dated requests (replay protection)", () => {
    expect(verifyWebhookSignature(body, headersAt(nowSeconds - 301), SECRET, now)).toEqual({ ok: false, reason: "STALE" });
    expect(verifyWebhookSignature(body, headersAt(nowSeconds + 301), SECRET, now)).toEqual({ ok: false, reason: "FUTURE" });
  });

  it("accepts any one valid signature among several (secret rotation)", () => {
    const h = headersAt(nowSeconds);
    expect(verifyWebhookSignature(body, { ...h, signature: `v1,AAAA ${h.signature}` }, SECRET, now)).toEqual({ ok: true });
  });

  it("reads svix-* headers, falling back to webhook-* headers", () => {
    const map: Record<string, string> = { "svix-id": "a", "webhook-timestamp": "1", "svix-signature": "v1,x" };
    expect(readWebhookHeaders((n) => map[n])).toEqual({ id: "a", timestamp: "1", signature: "v1,x" });
  });
});
