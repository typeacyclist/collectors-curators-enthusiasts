import { describe, expect, it } from "vitest";
import { EmailService } from "../src/email/email-service.js";
import { TemplateError } from "../src/email/templates.js";
import { queueSharingNotification } from "../src/notifications/sharing.js";
import { harness, seedActiveMember } from "./harness.js";

const REQUEST = "2b1f0a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

describe("email queue and retry handling (R04)", () => {
  it("refuses to queue secret-bearing templates", async () => {
    const h = harness();
    await expect(
      new EmailService(h.deps).enqueue({ templateId: "AUTH_MAGIC_LINK", recipientUserUUID: "x", variables: { displayName: "Jo", actionUrl: "x" } }),
    ).rejects.toBeInstanceOf(TemplateError);
  });

  it("delivers a queued email to the member's current address", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const service = new EmailService(h.deps);
    const { emailUUID } = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: member.UserUUID, variables: { displayName: "Jo" } });
    expect(JSON.stringify(h.repo.emails.get(emailUUID))).not.toContain("@example.com"); // the address is resolved at send time
    expect(h.repo.emails.get(emailUUID)!.TemplateData).toEqual({ displayName: "Jo" });

    expect(await service.deliverQueued(emailUUID)).toBe("SENT");
    expect(h.transport.sent[0]!.email.to).toBe("jo@example.com");
    expect(h.transport.sent[0]!.idempotencyKey).toBe(`lpc-email-${emailUUID}`);
    expect(await service.deliverQueued(emailUUID)).toBeNull(); // already sent: not claimable
  });

  it("schedules retries with backoff, then gives up, marks FAILED and alerts administrators", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
    const service = new EmailService(h.deps);
    const { emailUUID } = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: member.UserUUID, variables: { displayName: "Jo" } });
    const transient = { ok: false as const, code: "internal_server_error", statusCode: 500, disposition: "RETRYABLE" as const };
    h.transport.script = Array(6).fill(transient);

    expect(await service.deliverQueued(emailUUID)).toBe("RETRY_SCHEDULED");
    expect(h.repo.emails.get(emailUUID)!.NextAttemptAt).toBe("2026-12-06T15:01:00.000Z");
    expect(await service.deliverDue()).toEqual({}); // not yet due
    for (const minutes of [1, 5, 15, 60, 240]) {
      h.clock.advanceMinutes(minutes);
      await service.deliverDue();
    }
    const record = h.repo.emails.get(emailUUID)!;
    expect(record).toMatchObject({ Status: "FAILED", Attempts: 6, LastErrorCode: "internal_server_error" });
    expect(new Set(h.transport.attempts.map((a) => a.idempotencyKey))).toEqual(new Set([`lpc-email-${emailUUID}`]));
    expect([...h.repo.emails.values()].filter((e) => e.TemplateId === "ADMIN_ALERT")).toHaveLength(1);
  });

  it("does not retry quota exhaustion and does not alert about failed alerts", async () => {
    const h = harness();
    const admin = seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
    const service = new EmailService(h.deps);
    const { emailUUID } = await service.enqueue({ templateId: "ADMIN_ALERT", recipientUserUUID: admin.member.UserUUID, variables: { displayName: "A", alertSummary: "x" } });
    h.transport.script = [{ ok: false, code: "daily_quota_exceeded", statusCode: 429, disposition: "QUOTA" }];
    expect(await service.deliverQueued(emailUUID)).toBe("FAILED");
    expect(h.repo.emails.size).toBe(1);
  });

  it("collapses duplicate enqueues with the same id", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const service = new EmailService(h.deps);
    const id = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    const first = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: member.UserUUID, variables: { displayName: "Jo" }, emailUUID: id });
    const second = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: member.UserUUID, variables: { displayName: "Jo" }, emailUUID: id });
    expect([first.created, second.created]).toEqual([true, false]);
  });

  it("does not send to members who are no longer active", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const service = new EmailService(h.deps);
    const { emailUUID } = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: member.UserUUID, variables: { displayName: "Jo" } });
    h.repo.members.get(member.UserUUID)!.Status = "REVOKED";
    expect(await service.deliverQueued(emailUUID)).toBe("FAILED");
    expect(h.transport.attempts).toHaveLength(0);
  });

  it("closes out a secret-bearing send interrupted mid-flight once its lease expires", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const service = new EmailService(h.deps);
    h.transport.send = () => new Promise(() => {}); // the function instance dies mid-send
    void service.sendNow({ templateId: "AUTH_MAGIC_LINK", recipient: member, variables: { displayName: "Jo", actionUrl: "https://club.puzzle-collectors.com/auth/verify#token=x" } });
    await new Promise((r) => setTimeout(r, 0));
    const [record] = [...h.repo.emails.values()];
    expect(record!.Status).toBe("SENDING");
    h.clock.advanceMinutes(3);
    await service.deliverDue(); // the sweeper finds the expired lease; no token survives, so it fails the record
    expect(h.repo.emails.get(record!.EmailUUID)).toMatchObject({ Status: "FAILED", LastErrorCode: "interrupted_secret_send" });
  });
});

describe("puzzle sharing notifications (R07)", () => {
  it("queues the request to the owner, resolving addresses on the server only", async () => {
    const h = harness();
    const requester = seedActiveMember(h, { email: "sam@example.com", name: "Sam" });
    const owner = seedActiveMember(h, { email: "jo@example.com", name: "Jo" });
    const { emailUUID } = await queueSharingNotification(h.deps, {
      requestUUID: REQUEST,
      event: "REQUESTED",
      actorUserUUID: requester.member.UserUUID,
      recipientUserUUID: owner.member.UserUUID,
      puzzleTitle: "Liberty Classic Garden",
      message: "Could I borrow this one for the holidays? <b>Thanks!</b>",
    });
    const record = h.repo.emails.get(emailUUID)!;
    expect(record.TemplateId).toBe("PUZZLE_REQUEST");
    expect(JSON.stringify(record)).not.toContain("@example.com");

    await new EmailService(h.deps).deliverQueued(emailUUID);
    const email = h.transport.sent[0]!.email;
    expect(email.to).toBe("jo@example.com");
    expect(email.html).toContain("Sam has asked to borrow Liberty Classic Garden.");
    expect(email.html).toContain("&lt;b&gt;Thanks!&lt;/b&gt;");
    expect(email.html).not.toContain("sam@example.com");
    expect(email.replyTo).toBe("puzzlemaster@puzzle-collectors.com");
  });

  it("sends at most one email per request event", async () => {
    const h = harness();
    const requester = seedActiveMember(h, { email: "sam@example.com", name: "Sam" });
    const owner = seedActiveMember(h, { email: "jo@example.com", name: "Jo" });
    const event = { requestUUID: REQUEST, event: "ACCEPTED" as const, actorUserUUID: owner.member.UserUUID, recipientUserUUID: requester.member.UserUUID, puzzleTitle: "Garden" };
    const a = await queueSharingNotification(h.deps, event);
    const b = await queueSharingNotification(h.deps, event);
    expect(a.emailUUID).toBe(b.emailUUID);
    expect([a.created, b.created]).toEqual([true, false]);
    const declined = await queueSharingNotification(h.deps, { ...event, event: "DECLINED" });
    expect(declined.created).toBe(true);
  });

  it("refuses inactive members and self-addressed notifications", async () => {
    const h = harness();
    const a = seedActiveMember(h, { email: "a@example.com" });
    const b = seedActiveMember(h, { email: "b@example.com" });
    h.repo.members.get(b.member.UserUUID)!.Status = "SUSPENDED";
    const base = { requestUUID: REQUEST, event: "REQUESTED" as const, puzzleTitle: "P" };
    await expect(queueSharingNotification(h.deps, { ...base, actorUserUUID: a.member.UserUUID, recipientUserUUID: b.member.UserUUID })).rejects.toMatchObject({ reason: "RECIPIENT_INACTIVE" });
    await expect(queueSharingNotification(h.deps, { ...base, actorUserUUID: a.member.UserUUID, recipientUserUUID: a.member.UserUUID })).rejects.toMatchObject({ reason: "SELF_NOTIFICATION" });
  });
});

