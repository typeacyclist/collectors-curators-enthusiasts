import { describe, expect, it } from "vitest";
import { authorizeCaller, getSession, logout } from "../src/auth/session.js";
import { ClubError } from "../src/domain/errors.js";
import { harness, seedActiveMember } from "./harness.js";

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof ClubError ? e.reason : String(e);
  }
};

describe("server-side session and RBAC checks (R05)", () => {
  it("requires a signed-in, active member with the needed role", async () => {
    const h = harness();
    const { auth } = seedActiveMember(h, { email: "jo@example.com" });
    const admin = seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });

    expect(await reasonOf(authorizeCaller(h.deps, null))).toBe("SIGN_IN_REQUIRED");
    expect(await reasonOf(authorizeCaller(h.deps, { uid: "someone-else", authTime: auth.authTime }))).toBe("NOT_A_MEMBER");
    expect(await reasonOf(authorizeCaller(h.deps, auth, "ADMIN"))).toBe("ROLE_REQUIRED");
    expect(await reasonOf(authorizeCaller(h.deps, admin.auth, "ADMIN"))).toBe("OK");
    expect(await reasonOf(authorizeCaller(h.deps, admin.auth, "MEMBER"))).toBe("OK");
  });

  it("re-reads status and roles on every call, so suspension and demotion apply immediately", async () => {
    const h = harness();
    const { member, auth } = seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
    h.repo.members.get(member.UserUUID)!.Roles = ["MEMBER"];
    expect(await reasonOf(authorizeCaller(h.deps, auth, "ADMIN"))).toBe("ROLE_REQUIRED");
    h.repo.members.get(member.UserUUID)!.Status = "SUSPENDED";
    expect(await reasonOf(authorizeCaller(h.deps, auth))).toBe("MEMBER_INACTIVE");
  });

  it("ends sessions after SESSION_MAX_AGE_DAYS (7)", async () => {
    const h = harness();
    const { auth } = seedActiveMember(h, { email: "jo@example.com" });
    h.clock.advanceDays(7);
    expect(await reasonOf(authorizeCaller(h.deps, auth))).toBe("OK");
    h.clock.advanceMinutes(1);
    expect(await reasonOf(authorizeCaller(h.deps, auth))).toBe("SESSION_EXPIRED");
  });

  it("signs out everywhere: revokes refresh tokens and rejects older sessions", async () => {
    const h = harness();
    const { member, auth } = seedActiveMember(h, { email: "jo@example.com" });
    h.clock.advanceMinutes(5);
    expect(await logout(h.deps, auth, { allDevices: true })).toEqual({ signedOutEverywhere: true });
    expect(h.identity.revoked).toEqual([member.AuthUID]);
    expect(await reasonOf(authorizeCaller(h.deps, auth))).toBe("SESSION_REVOKED");
    const fresh = { uid: auth.uid, authTime: Math.floor(h.clock.now().getTime() / 1000) + 1 };
    expect(await reasonOf(authorizeCaller(h.deps, fresh))).toBe("OK");
  });

  it("a plain logout records the event without revoking other devices", async () => {
    const h = harness();
    const { auth } = seedActiveMember(h, { email: "jo@example.com" });
    expect(await logout(h.deps, auth, {})).toEqual({ signedOutEverywhere: false });
    expect(h.identity.revoked).toEqual([]);
    expect(h.repo.auditLog.at(-1)!.Type).toBe("LOGOUT");
  });

  it("reports the session view from the server-side record", async () => {
    const h = harness();
    const { auth } = seedActiveMember(h, { email: "admin@example.com", name: "Pat", roles: ["MEMBER", "ADMIN"] });
    const session = await getSession(h.deps, auth);
    expect(session).toMatchObject({ displayName: "Pat", roles: ["MEMBER", "ADMIN"], defaultPortal: "ADMIN", sessionExpiresAt: "2026-12-13T15:00:00.000Z" });
  });
});
