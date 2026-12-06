import { describe, expect, it } from "vitest";
import { requestLoginLink } from "../src/auth/magic-link.js";
import { getEmailDiagnostics, sendTestEmail } from "../src/diagnostics/diagnostics.js";
import { ClubError } from "../src/domain/errors.js";
import { inviteMember } from "../src/members/members.js";
import { handleResendWebhook } from "../src/webhooks/resend-webhook.js";
import { signWebhook } from "../src/webhooks/verify.js";
import { harness, seedActiveMember, TENANT } from "./harness.js";

const SECRET = `whsec_${Buffer.from("liberty-puzzle-club-webhook-secret").toString("base64")}`;
const secrets = { apiKeyConfigured: true, webhookSecretConfigured: true };

describe("Admin View - Resend diagnostics (guide section 10)", () => {
  it("starts unverified and becomes verified from delivery evidence", async () => {
    const h = harness();
    const admin = seedActiveMember(h, { email: "admin@example.com", name: "Pat", roles: ["MEMBER", "ADMIN"] });
    let d = await getEmailDiagnostics(h.deps, admin.auth, secrets);
    expect(d.checks).toEqual({ sendingDomain: "UNVERIFIED", apiCredentials: "CONFIGURED", webhook: "UNVERIFIED", magicLinkService: "UNVERIFIED", replyToMailbox: "MANUAL_CHECK" });
    expect(d.sender).toBe("CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>");

    await requestLoginLink(h.deps, { email: "admin@example.com" });
    await inviteMember(h.deps, admin.auth, { email: "new@example.com", displayName: "New" });
    const login = [...h.repo.emails.values()].find((e) => e.TemplateId === "AUTH_MAGIC_LINK")!;
    const raw = Buffer.from(JSON.stringify({ type: "email.delivered", data: { email_id: login.ResendEmailId, tags: { tenant_uuid: TENANT, email_uuid: login.EmailUUID } } }));
    const ts = String(Math.floor(h.clock.now().getTime() / 1000));
    const headers: Record<string, string> = { "svix-id": "msg_d1", "svix-timestamp": ts, "svix-signature": `v1,${signWebhook(SECRET, "msg_d1", ts, raw)}` };
    await handleResendWebhook(h.deps, { rawBody: raw, header: (n) => headers[n] }, SECRET);

    d = await getEmailDiagnostics(h.deps, admin.auth, secrets);
    expect(d.metrics).toMatchObject({ emailsSent: 2, delivered: 1, failed: 0, pendingInvitations: 1, magicLinksIssued: 1, deliveryRate: 0.5, retryQueue: 0 });
    expect(d.checks).toMatchObject({ sendingDomain: "VERIFIED", apiCredentials: "VERIFIED", webhook: "CONNECTED", magicLinkService: "OPERATIONAL" });
    expect(JSON.stringify(d.authenticationAudit)).not.toContain("@");
  });

  it("is restricted to administrators", async () => {
    const h = harness();
    const jo = seedActiveMember(h, { email: "jo@example.com" });
    await expect(getEmailDiagnostics(h.deps, jo.auth, secrets)).rejects.toBeInstanceOf(ClubError);
    await expect(sendTestEmail(h.deps, jo.auth)).rejects.toBeInstanceOf(ClubError);
  });

  it("sends a test email to the requesting administrator and reports the result", async () => {
    const h = harness();
    const admin = seedActiveMember(h, { email: "admin@example.com", name: "Pat", roles: ["MEMBER", "ADMIN"] });
    const result = await sendTestEmail(h.deps, admin.auth);
    expect(result).toMatchObject({ status: "SENT", errorCode: null });
    expect(h.transport.sent[0]!.email).toMatchObject({ to: "admin@example.com", subject: "Liberty Puzzle Club — System Alert" });
    for (let i = 0; i < 4; i += 1) await sendTestEmail(h.deps, admin.auth);
    await expect(sendTestEmail(h.deps, admin.auth)).rejects.toMatchObject({ reason: "RATE_LIMITED" });
  });
});
