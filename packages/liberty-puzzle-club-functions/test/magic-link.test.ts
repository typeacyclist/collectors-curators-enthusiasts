import { describe, expect, it } from "vitest";
import { redeemLoginLink, requestLoginLink } from "../src/auth/magic-link.js";
import { ClubError } from "../src/domain/errors.js";
import { BASE_URL, harness, persistedText, seedActiveMember, tokenFromUrlIn } from "./harness.js";

async function expectClubError(promise: Promise<unknown>, reason: string) {
  await expect(promise).rejects.toSatisfy((e: unknown) => e instanceof ClubError && e.reason === reason);
}

describe("Magic Link request (R05, guide section 7 steps 1-4)", () => {
  it("emails an active member a single link to the confirmation page, with the token in the URL fragment", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    const response = await requestLoginLink(h.deps, { email: "  Jo@Example.com ", clientKey: "203.0.113.9" });

    expect(response.accepted).toBe(true);
    expect(h.transport.sent).toHaveLength(1);
    const email = h.transport.sent[0]!.email;
    expect(email.to).toBe("jo@example.com");
    expect(email.from).toBe("CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>");
    expect(email.replyTo).toBe("puzzlemaster@puzzle-collectors.com");
    expect(email.subject).toBe("Your Liberty Puzzle Club Sign-In Link");
    expect(email.html).toContain(`${BASE_URL}/auth/verify#token=`);
    expect(email.text).toContain(`${BASE_URL}/auth/verify#token=`);
  });

  it("stores only the token hash and never the raw token, and logs no addresses or tokens", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    await requestLoginLink(h.deps, { email: "jo@example.com" });
    const token = tokenFromUrlIn(h.transport.sent[0]!.email.text);

    expect(persistedText(h.repo)).not.toContain(token);
    const [stored] = [...h.repo.tokens.values()];
    expect(stored!.TokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored!.ExpiresAt).toBe("2026-12-06T15:15:00.000Z");
    const record = [...h.repo.emails.values()][0]!;
    expect(record.TemplateData).toBeNull();
    expect(record.Status).toBe("SENT");
    expect(record.ResendEmailId).toBe("re_email_1");
    const logs = JSON.stringify(h.logger.entries);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("jo@example.com");
  });

  it("gives the same response for unknown, suspended and invited addresses without sending (no enumeration)", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "suspended@example.com" });
    h.repo.members.get(member.UserUUID)!.Status = "SUSPENDED";
    const known = await requestLoginLink(h.deps, { email: "suspended@example.com" });
    const unknown = await requestLoginLink(h.deps, { email: "stranger@example.com" });

    expect(known).toEqual(unknown);
    expect(h.transport.attempts).toHaveLength(0);
    expect(h.repo.auditLog.map((e) => e.Reason)).toEqual(["STATUS_SUSPENDED", "NOT_A_MEMBER"]);
    expect(persistedText(h.repo)).not.toContain("stranger@example.com");
  });

  it("pads every response to the configured floor so timing does not reveal membership", async () => {
    const h = harness();
    await requestLoginLink(h.deps, { email: "stranger@example.com" });
    expect(h.sleeps).toEqual([h.deps.config.authResponseFloorMs]);
  });

  it("rate-limits per address and per client, for members and non-members alike", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    for (let i = 0; i < 5; i += 1) await requestLoginLink(h.deps, { email: "jo@example.com" });
    await expectClubError(requestLoginLink(h.deps, { email: "jo@example.com" }), "RATE_LIMITED");
    await expectClubError(requestLoginLink(h.deps, { email: "JO@example.com" }), "RATE_LIMITED");
    expect(h.transport.sent).toHaveLength(5);

    for (let i = 0; i < 20; i += 1) await requestLoginLink(h.deps, { email: `guess${i}@example.com`, clientKey: "198.51.100.7" });
    await expectClubError(requestLoginLink(h.deps, { email: "another@example.com", clientKey: "198.51.100.7" }), "RATE_LIMITED");

    h.clock.advanceMinutes(15);
    await requestLoginLink(h.deps, { email: "jo@example.com" });
    expect(h.transport.sent).toHaveLength(6);
  });

  it("retries transient provider failures with the same idempotency key", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    h.transport.script = [
      { ok: false, code: "rate_limit_exceeded", statusCode: 429, disposition: "RETRYABLE" },
      { ok: false, code: "application_error", statusCode: null, disposition: "RETRYABLE" },
    ];
    await requestLoginLink(h.deps, { email: "jo@example.com" });
    expect(h.transport.attempts).toHaveLength(3);
    expect(new Set(h.transport.attempts.map((a) => a.idempotencyKey)).size).toBe(1);
    expect([...h.repo.emails.values()][0]).toMatchObject({ Status: "SENT", Attempts: 3 });
  });

  it("records a permanent failure, alerts administrators, and still answers generically", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    seedActiveMember(h, { email: "admin@example.com", name: "Pat", roles: ["MEMBER", "ADMIN"] });
    h.transport.script = [{ ok: false, code: "validation_error", statusCode: 422, disposition: "PERMANENT" }];
    const response = await requestLoginLink(h.deps, { email: "jo@example.com" });

    expect(response.accepted).toBe(true);
    expect(h.transport.attempts).toHaveLength(1);
    const records = [...h.repo.emails.values()];
    expect(records.find((r) => r.TemplateId === "AUTH_MAGIC_LINK")).toMatchObject({ Status: "FAILED", LastErrorCode: "validation_error" });
    expect(records.filter((r) => r.TemplateId === "ADMIN_ALERT" && r.Status === "QUEUED")).toHaveLength(1);
    expect(h.repo.auditLog.some((e) => e.Type === "EMAIL_SEND_FAILED")).toBe(true);
  });
});

describe("Magic Link redemption (R05, guide section 7 steps 5-8)", () => {
  async function issue(h: ReturnType<typeof harness>, email = "jo@example.com", portal?: string) {
    await requestLoginLink(h.deps, { email, portal });
    return tokenFromUrlIn(h.transport.lastTo(email)!.text);
  }

  it("redeems once into a Firebase custom token and routes to the authorized portal", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const token = await issue(h, "jo@example.com", "ADMIN");
    const result = await redeemLoginLink(h.deps, { token });

    expect(result.customToken).toBe(`custom-token-for-${member.AuthUID}`);
    expect(result.portal).toBe("MEMBER"); // requested ADMIN, but the member is not an administrator
    expect(h.identity.customTokens[0]!.claims).toEqual({ lpc_tenant: member.TenantUUID });
    expect(h.repo.members.get(member.UserUUID)!.LastSignInAt).toBe(h.clock.now().toISOString());
    await expectClubError(redeemLoginLink(h.deps, { token }), "LINK_USED");
  });

  it("routes administrators who asked for the Admin portal there", async () => {
    const h = harness();
    seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
    expect((await redeemLoginLink(h.deps, { token: await issue(h, "admin@example.com", "ADMIN") })).portal).toBe("ADMIN");
  });

  it("rejects links after 15 minutes", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    const token = await issue(h);
    h.clock.advanceMinutes(15);
    await expectClubError(redeemLoginLink(h.deps, { token }), "LINK_EXPIRED");
  });

  it("is atomic: concurrent redemptions of one link yield exactly one session", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    const token = await issue(h);
    const results = await Promise.allSettled([redeemLoginLink(h.deps, { token }), redeemLoginLink(h.deps, { token }), redeemLoginLink(h.deps, { token })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.identity.customTokens).toHaveLength(1);
  });

  it("rejects malformed and unknown tokens", async () => {
    const h = harness();
    await expectClubError(redeemLoginLink(h.deps, { token: "short" }), "LINK_INVALID");
    await expectClubError(redeemLoginLink(h.deps, { token: "B".repeat(43) }), "LINK_INVALID");
  });

  it("refuses members suspended after the link was sent", async () => {
    const h = harness();
    const { member } = seedActiveMember(h, { email: "jo@example.com" });
    const token = await issue(h);
    h.repo.members.get(member.UserUUID)!.Status = "SUSPENDED";
    await expectClubError(redeemLoginLink(h.deps, { token }), "MEMBER_INACTIVE");
    expect(h.identity.customTokens).toHaveLength(0);
  });
});
