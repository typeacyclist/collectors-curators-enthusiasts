import { describe, expect, it } from "vitest";
import { authorizeCaller } from "../src/auth/session.js";
import { ClubError } from "../src/domain/errors.js";
import {
  acceptInvitation,
  bootstrapFirstAdmin,
  cancelInvitation,
  inviteMember,
  listMembers,
  normalizeRoles,
  reinviteMember,
  revokeMemberAccess,
  updateMemberRoles,
} from "../src/members/members.js";
import { BASE_URL, harness, persistedText, seedActiveMember, tokenFromUrlIn } from "./harness.js";

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof ClubError ? e.reason : String(e);
  }
};

function setup() {
  const h = harness();
  const admin = seedActiveMember(h, { email: "puzzlemaster@example.com", name: "PuzzleMaster", roles: ["MEMBER", "ADMIN"] });
  return { h, admin };
}

describe("member invitations (R06)", () => {
  it("lets only administrators invite", async () => {
    const { h } = setup();
    const member = seedActiveMember(h, { email: "jo@example.com" });
    expect(await reasonOf(inviteMember(h.deps, member.auth, { email: "new@example.com", displayName: "New" }))).toBe("ROLE_REQUIRED");
    expect(await reasonOf(inviteMember(h.deps, null, { email: "new@example.com", displayName: "New" }))).toBe("SIGN_IN_REQUIRED");
  });

  it("creates an INVITED member with a permanent UUID and cumulative roles, and emails a 7-day link", async () => {
    const { h, admin } = setup();
    const result = await inviteMember(h.deps, admin.auth, { email: " Alex@Example.COM ", displayName: "Alex", roles: ["ADMIN"] });

    expect(result.emailStatus).toBe("SENT");
    expect(result.expiresAt).toBe("2026-12-13T15:00:00.000Z");
    const member = h.repo.members.get(result.userUUID)!;
    expect(member).toMatchObject({ Email: "alex@example.com", Status: "INVITED", Roles: ["MEMBER", "ADMIN"], AuthUID: null });
    const email = h.transport.lastTo("alex@example.com")!;
    expect(email.subject).toBe("Welcome to Liberty Puzzle Club");
    expect(email.text).toContain(`${BASE_URL}/auth/accept-invitation#token=`);
    expect(email.text).toContain("expires in 7 days");
    expect(persistedText(h.repo)).not.toContain(tokenFromUrlIn(email.text));
  });

  it("requires unique normalized addresses", async () => {
    const { h, admin } = setup();
    await inviteMember(h.deps, admin.auth, { email: "alex@example.com", displayName: "Alex" });
    expect(await reasonOf(inviteMember(h.deps, admin.auth, { email: "ALEX@example.com ", displayName: "Alex 2" }))).toBe("EMAIL_IN_USE");
    expect(await reasonOf(inviteMember(h.deps, admin.auth, { email: "puzzlemaster@example.com", displayName: "Dup" }))).toBe("EMAIL_IN_USE");
  });

  it("validates input", async () => {
    const { h, admin } = setup();
    expect(await reasonOf(inviteMember(h.deps, admin.auth, { email: "not-an-email", displayName: "X" }))).toBe("EMAIL_INVALID");
    expect(await reasonOf(inviteMember(h.deps, admin.auth, { email: "x@example.com", displayName: "<script>" }))).toBe("DISPLAY_NAME_INVALID");
    expect(await reasonOf(inviteMember(h.deps, admin.auth, { email: "x@example.com", displayName: "X", roles: ["OWNER"] }))).toBe("ROLES_INVALID");
    expect(normalizeRoles(["ADMIN"])).toEqual(["MEMBER", "ADMIN"]);
    expect(normalizeRoles([])).toEqual(["MEMBER"]);
  });
});

describe("invitation acceptance", () => {
  async function invite(h: ReturnType<typeof setup>["h"], admin: ReturnType<typeof setup>["admin"], email = "alex@example.com") {
    const result = await inviteMember(h.deps, admin.auth, { email, displayName: "Alex" });
    return { ...result, token: tokenFromUrlIn(h.transport.lastTo(email)!.text) };
  }

  it("activates the member, verifies the address, creates the Firebase account and signs them in", async () => {
    const { h, admin } = setup();
    const { userUUID, token } = await invite(h, admin);
    const session = await acceptInvitation(h.deps, { token });

    expect(session).toEqual({ customToken: `custom-token-for-${userUUID}`, portal: "MEMBER", displayName: "Alex" });
    expect(h.identity.users.get(userUUID)).toMatchObject({ email: "alex@example.com", emailVerified: true });
    expect(h.repo.members.get(userUUID)).toMatchObject({ Status: "ACTIVE", AuthUID: userUUID, EmailVerifiedAt: h.clock.now().toISOString() });
    const welcome = [...h.repo.emails.values()].find((e) => e.TemplateId === "MEMBER_WELCOME");
    expect(welcome).toMatchObject({ Status: "QUEUED", RecipientUserUUID: userUUID });
    expect(await reasonOf(acceptInvitation(h.deps, { token }))).toBe("INVITATION_USED");
  });

  it("links to an existing verified Firebase account with the same address (shared CCE identity)", async () => {
    const { h, admin } = setup();
    h.identity.users.set("existing-cce-uid", { uid: "existing-cce-uid", email: "alex@example.com", emailVerified: true, disabled: false });
    const { userUUID, token } = await invite(h, admin);
    const session = await acceptInvitation(h.deps, { token });
    expect(session.customToken).toBe("custom-token-for-existing-cce-uid");
    expect(h.repo.members.get(userUUID)!.AuthUID).toBe("existing-cce-uid");
  });

  it("refuses to link an existing unverified account and alerts administrators", async () => {
    const { h, admin } = setup();
    h.identity.users.set("squatter", { uid: "squatter", email: "alex@example.com", emailVerified: false, disabled: false });
    const { userUUID, token } = await invite(h, admin);
    expect(await reasonOf(acceptInvitation(h.deps, { token }))).toBe("ACCOUNT_CONFLICT");
    expect(h.repo.members.get(userUUID)!.Status).toBe("INVITED");
    expect([...h.repo.emails.values()].some((e) => e.TemplateId === "ADMIN_ALERT")).toBe(true);
  });

  it("expires after seven days and records the invitation as EXPIRED", async () => {
    const { h, admin } = setup();
    const { invitationUUID, token } = await invite(h, admin);
    h.clock.advanceDays(7);
    expect(await reasonOf(acceptInvitation(h.deps, { token }))).toBe("INVITATION_EXPIRED");
    expect(h.repo.invitations.get(invitationUUID)!.Status).toBe("EXPIRED");
  });

  it("resend issues a new link and invalidates the old one", async () => {
    const { h, admin } = setup();
    const first = await invite(h, admin);
    h.clock.advanceDays(6);
    const again = await reinviteMember(h.deps, admin.auth, { userUUID: first.userUUID });
    const newToken = tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text);

    expect(again.expiresAt).toBe("2026-12-19T15:00:00.000Z");
    expect(h.repo.invitations.get(first.invitationUUID)!.Status).toBe("SUPERSEDED");
    expect(await reasonOf(acceptInvitation(h.deps, { token: first.token }))).toBe("INVITATION_INVALID");
    expect(await reasonOf(acceptInvitation(h.deps, { token: newToken }))).toBe("OK");
    expect(await reasonOf(reinviteMember(h.deps, admin.auth, { userUUID: first.userUUID }))).toBe("MEMBER_ALREADY_ACTIVE");
  });

  it("cancellation invalidates the link and withdraws the membership", async () => {
    const { h, admin } = setup();
    const { userUUID, invitationUUID, token } = await invite(h, admin);
    await cancelInvitation(h.deps, admin.auth, { invitationUUID });
    expect(h.repo.members.get(userUUID)!.Status).toBe("REVOKED");
    expect(await reasonOf(acceptInvitation(h.deps, { token }))).toBe("INVITATION_INVALID");
    expect(await reasonOf(cancelInvitation(h.deps, admin.auth, { invitationUUID }))).toBe("INVITATION_NOT_PENDING");
  });

  it("lists members with pending invitations for administrators only", async () => {
    const { h, admin } = setup();
    const { userUUID } = await invite(h, admin);
    const { members } = await listMembers(h.deps, admin.auth);
    expect(members.find((m) => m.userUUID === userUUID)!.pendingInvitation).toMatchObject({ expired: false });
    const plain = seedActiveMember(h, { email: "jo@example.com" });
    expect(await reasonOf(listMembers(h.deps, plain.auth))).toBe("ROLE_REQUIRED");
  });
});

describe("access management and last-admin protection (R06)", () => {
  it("never removes the last active administrator", async () => {
    const { h, admin } = setup();
    expect(await reasonOf(updateMemberRoles(h.deps, admin.auth, { userUUID: admin.member.UserUUID, roles: ["MEMBER"] }))).toBe("LAST_ADMIN");
    expect(await reasonOf(revokeMemberAccess(h.deps, admin.auth, { userUUID: admin.member.UserUUID, status: "SUSPENDED" }))).toBe("LAST_ADMIN");

    const second = seedActiveMember(h, { email: "second@example.com", roles: ["MEMBER", "ADMIN"] });
    expect(await reasonOf(updateMemberRoles(h.deps, admin.auth, { userUUID: admin.member.UserUUID, roles: ["MEMBER"] }))).toBe("OK");
    expect(await reasonOf(revokeMemberAccess(h.deps, second.auth, { userUUID: second.member.UserUUID }))).toBe("LAST_ADMIN");
  });

  it("revocation ends sessions immediately and revokes Firebase refresh tokens", async () => {
    const { h, admin } = setup();
    const jo = seedActiveMember(h, { email: "jo@example.com" });
    expect(await revokeMemberAccess(h.deps, admin.auth, { userUUID: jo.member.UserUUID, status: "SUSPENDED" })).toEqual({ status: "SUSPENDED" });
    expect(h.identity.revoked).toEqual([jo.member.AuthUID]);
    expect(await reasonOf(authorizeCaller(h.deps, jo.auth))).toBe("MEMBER_INACTIVE");
  });

  it("reinvites a suspended member so they can re-verify and return", async () => {
    const { h, admin } = setup();
    const jo = seedActiveMember(h, { email: "jo@example.com" });
    await revokeMemberAccess(h.deps, admin.auth, { userUUID: jo.member.UserUUID, status: "SUSPENDED" });
    await reinviteMember(h.deps, admin.auth, { userUUID: jo.member.UserUUID });
    const token = tokenFromUrlIn(h.transport.lastTo("jo@example.com")!.text);
    const session = await acceptInvitation(h.deps, { token });
    expect(session.customToken).toBe(`custom-token-for-${jo.member.AuthUID}`);
    expect(h.repo.members.get(jo.member.UserUUID)!.Status).toBe("ACTIVE");
  });
});

describe("first administrator bootstrap (operator command)", () => {
  it("invites the first administrator into an empty club, who then signs in to the Admin portal", async () => {
    const h = harness();
    const result = await bootstrapFirstAdmin(h.deps, { email: " PuzzleMaster@Example.com", displayName: "PuzzleMaster" });

    expect(result).toMatchObject({ emailStatus: "SENT", reissued: false, expiresAt: "2026-12-13T15:00:00.000Z" });
    expect(h.repo.members.get(result.userUUID)).toMatchObject({
      Email: "puzzlemaster@example.com",
      Roles: ["MEMBER", "ADMIN"],
      Status: "INVITED",
      InvitedByUserUUID: null,
    });
    const email = h.transport.lastTo("puzzlemaster@example.com")!;
    expect(email.text).toContain(`${BASE_URL}/auth/accept-invitation#token=`);
    expect(persistedText(h.repo)).not.toContain(tokenFromUrlIn(email.text));
    expect(h.repo.auditLog.at(-1)).toMatchObject({
      Type: "INVITATION_CREATED",
      ActorUserUUID: null,
      SubjectUserUUID: result.userUUID,
      Detail: { source: "operator-bootstrap", emailStatus: "SENT" },
    });

    const session = await acceptInvitation(h.deps, { token: tokenFromUrlIn(email.text) });
    expect(session.portal).toBe("ADMIN");
    expect(h.repo.members.get(result.userUUID)!.Status).toBe("ACTIVE");
  });

  it("refuses once an administrator is active", async () => {
    const { h } = setup();
    expect(await reasonOf(bootstrapFirstAdmin(h.deps, { email: "second@example.com", displayName: "Second" }))).toBe("ADMIN_EXISTS");
    expect(h.transport.sent).toHaveLength(0);
  });

  it("re-running for the pending administrator sends a fresh link and invalidates the old one", async () => {
    const h = harness();
    h.transport.script = [{ ok: false, code: "validation_error", statusCode: 422, disposition: "PERMANENT" }];
    const failed = await bootstrapFirstAdmin(h.deps, { email: "pm@example.com", displayName: "PuzzleMaster" });
    expect(failed.emailStatus).toBe("FAILED");

    const first = await bootstrapFirstAdmin(h.deps, { email: "pm@example.com", displayName: "PuzzleMaster" });
    const firstToken = tokenFromUrlIn(h.transport.lastTo("pm@example.com")!.text);
    h.clock.advanceDays(8);
    const again = await bootstrapFirstAdmin(h.deps, { email: "PM@example.com", displayName: "PuzzleMaster" });
    const newToken = tokenFromUrlIn(h.transport.lastTo("pm@example.com")!.text);

    expect(first).toMatchObject({ reissued: true, userUUID: failed.userUUID });
    expect(again).toMatchObject({ reissued: true, userUUID: failed.userUUID, emailStatus: "SENT" });
    expect(await reasonOf(acceptInvitation(h.deps, { token: firstToken }))).toBe("INVITATION_INVALID");
    expect(await reasonOf(acceptInvitation(h.deps, { token: newToken }))).toBe("OK");
    expect(await reasonOf(bootstrapFirstAdmin(h.deps, { email: "pm@example.com", displayName: "PuzzleMaster" }))).toBe("ADMIN_EXISTS");
  });

  it("does not turn an existing non-administrator into an administrator", async () => {
    const h = harness();
    seedActiveMember(h, { email: "jo@example.com" });
    expect(await reasonOf(bootstrapFirstAdmin(h.deps, { email: "jo@example.com", displayName: "Jo" }))).toBe("MEMBER_NOT_PENDING_ADMIN");
    expect(h.repo.members.size).toBe(1);
  });

  it("validates input before writing anything", async () => {
    const h = harness();
    expect(await reasonOf(bootstrapFirstAdmin(h.deps, { email: "nope", displayName: "X" }))).toBe("EMAIL_INVALID");
    expect(await reasonOf(bootstrapFirstAdmin(h.deps, { email: "x@example.com", displayName: "" }))).toBe("DISPLAY_NAME_INVALID");
    expect(h.repo.members.size).toBe(0);
  });
});
