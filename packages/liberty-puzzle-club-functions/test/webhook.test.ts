import { describe, expect, it } from "vitest";
import { EmailService } from "../src/email/email-service.js";
import { handleResendWebhook } from "../src/webhooks/resend-webhook.js";
import { signWebhook } from "../src/webhooks/verify.js";
import { harness, seedActiveMember, TENANT } from "./harness.js";

const SECRET = `whsec_${Buffer.from("liberty-puzzle-club-webhook-secret").toString("base64")}`;
let counter = 0;

function signed(h: ReturnType<typeof harness>, event: object, opts: { id?: string; secret?: string; ageSeconds?: number } = {}) {
  const rawBody = Buffer.from(JSON.stringify(event));
  const id = opts.id ?? `msg_${++counter}`;
  const timestamp = String(Math.floor(h.clock.now().getTime() / 1000) - (opts.ageSeconds ?? 0));
  const headers: Record<string, string> = {
    "svix-id": id,
    "svix-timestamp": timestamp,
    "svix-signature": `v1,${signWebhook(opts.secret ?? SECRET, id, timestamp, rawBody)}`,
  };
  return { rawBody, header: (name: string) => headers[name] };
}

async function sentWelcome(h: ReturnType<typeof harness>) {
  const jo = seedActiveMember(h, { email: "jo@example.com" });
  seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
  const service = new EmailService(h.deps);
  const { emailUUID } = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: jo.member.UserUUID, variables: { displayName: "Jo" } });
  await service.deliverQueued(emailUUID);
  return { emailUUID, resendId: h.repo.emails.get(emailUUID)!.ResendEmailId as string, jo };
}

function event(type: string, emailUUID: string, resendId: string, extra: Record<string, unknown> = {}, tags: Record<string, string> = {}) {
  return {
    type,
    created_at: "2026-12-06T15:00:30.000Z",
    data: { email_id: resendId, to: ["jo@example.com"], tags: { tenant_uuid: TENANT, email_uuid: emailUUID, app_env: "staging", ...tags }, ...extra },
  };
}

describe("Resend delivery webhooks (R08)", () => {
  it("rejects unsigned, mis-signed and stale requests", async () => {
    const h = harness();
    const { emailUUID, resendId } = await sentWelcome(h);
    const body = event("email.delivered", emailUUID, resendId);
    expect((await handleResendWebhook(h.deps, signed(h, body, { secret: `whsec_${Buffer.from("wrong-secret-wrong-secret").toString("base64")}` }), SECRET)).status).toBe(401);
    expect((await handleResendWebhook(h.deps, signed(h, body, { ageSeconds: 600 }), SECRET)).status).toBe(401);
    expect((await handleResendWebhook(h.deps, { rawBody: Buffer.from("{}"), header: () => undefined }, SECRET)).status).toBe(400);
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("SENT");
  });

  it("records delivery and deduplicates retried deliveries of the same event", async () => {
    const h = harness();
    const { emailUUID, resendId } = await sentWelcome(h);
    const request = signed(h, event("email.delivered", emailUUID, resendId), { id: "msg_fixed" });
    expect(await handleResendWebhook(h.deps, request, SECRET)).toEqual({ status: 200, body: { received: true } });
    expect(await handleResendWebhook(h.deps, request, SECRET)).toEqual({ status: 200, body: { duplicate: true } });
    expect(h.repo.emails.get(emailUUID)).toMatchObject({ Status: "DELIVERED", DeliveredAt: "2026-12-06T15:00:30.000Z", LastEventType: "email.delivered" });
    expect(h.repo.receipts.size).toBe(1);
    expect(h.repo.settings!.LastWebhookReceivedAt).toBe(h.clock.now().toISOString());
  });

  it("never regresses status when events arrive out of order", async () => {
    const h = harness();
    const { emailUUID, resendId } = await sentWelcome(h);
    await handleResendWebhook(h.deps, signed(h, event("email.delivered", emailUUID, resendId)), SECRET);
    await handleResendWebhook(h.deps, signed(h, event("email.delivery_delayed", emailUUID, resendId)), SECRET);
    await handleResendWebhook(h.deps, signed(h, event("email.sent", emailUUID, resendId)), SECRET);
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("DELIVERED");
    await handleResendWebhook(h.deps, signed(h, event("email.complained", emailUUID, resendId)), SECRET);
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("COMPLAINED");
  });

  it("keeps a webhook-reported delivery when the sender records its result afterwards", async () => {
    const h = harness();
    const { emailUUID, resendId } = await sentWelcome(h);
    h.repo.emails.get(emailUUID)!.Status = "SENDING";
    await handleResendWebhook(h.deps, signed(h, event("email.delivered", emailUUID, resendId)), SECRET);
    await h.repo.updateEmail(emailUUID, { Status: "SENT", ResendEmailId: resendId });
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("DELIVERED");
  });

  it("captures bounces and complaints, audits them without the address, and alerts administrators", async () => {
    const h = harness();
    const { emailUUID, resendId, jo } = await sentWelcome(h);
    const bounce = event("email.bounced", emailUUID, resendId, { bounce: { type: "Permanent", subType: "General", message: "jo@example.com does not exist" } });
    await handleResendWebhook(h.deps, signed(h, bounce), SECRET);

    expect(h.repo.emails.get(emailUUID)!.Status).toBe("BOUNCED");
    const audit = h.repo.auditLog.find((e) => e.Type === "EMAIL_DELIVERY_PROBLEM")!;
    expect(audit).toMatchObject({ SubjectUserUUID: jo.member.UserUUID, Reason: "email.bounced" });
    expect(JSON.stringify(h.repo.auditLog)).not.toContain("jo@example.com");
    const alert = [...h.repo.emails.values()].find((e) => e.TemplateId === "ADMIN_ALERT")!;
    expect(alert.TemplateData!.alertSummary).toContain("email.bounced (Permanent/General)");
    expect(alert.TemplateData!.alertSummary).not.toContain("@");
  });

  it("matches by Resend id when the tag is missing, and ignores other tenants, environments and tracking events", async () => {
    const h = harness();
    const { emailUUID, resendId } = await sentWelcome(h);
    const untagged = { type: "email.delivered", created_at: "2026-12-06T15:00:30.000Z", data: { email_id: resendId } };
    await handleResendWebhook(h.deps, signed(h, untagged), SECRET);
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("DELIVERED");

    await handleResendWebhook(h.deps, signed(h, event("email.bounced", emailUUID, resendId, {}, { app_env: "production" })), SECRET);
    await handleResendWebhook(h.deps, signed(h, event("email.bounced", emailUUID, resendId, {}, { tenant_uuid: "11111111-1111-4111-8111-111111111111" })), SECRET);
    await handleResendWebhook(h.deps, signed(h, event("email.clicked", emailUUID, resendId)), SECRET);
    expect(h.repo.emails.get(emailUUID)!.Status).toBe("DELIVERED");
    expect([...h.repo.receipts.values()].map((r) => r.Outcome)).toEqual(["APPLIED", "IGNORED", "IGNORED", "IGNORED"]);
  });

  it("records unmatched events without failing", async () => {
    const h = harness();
    const result = await handleResendWebhook(h.deps, signed(h, { type: "email.delivered", data: { email_id: "re_unknown" } }), SECRET);
    expect(result.status).toBe(200);
    expect([...h.repo.receipts.values()][0]!.Outcome).toBe("UNMATCHED");
  });
});
