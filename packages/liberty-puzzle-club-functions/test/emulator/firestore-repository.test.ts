import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { beforeAll, describe, expect, it } from "vitest";
import { redeemLoginLink, requestLoginLink } from "../../src/auth/magic-link.js";
import { getEmailDiagnostics } from "../../src/diagnostics/diagnostics.js";
import { hashEmail } from "../../src/domain/crypto.js";
import { EmailService } from "../../src/email/email-service.js";
import { acceptInvitation, bootstrapFirstAdmin, inviteMember, reinviteMember, revokeMemberAccess, updateMemberRoles } from "../../src/members/members.js";
import { FirestoreClubRepository } from "../../src/store/firestore-repository.js";
import { handleResendWebhook } from "../../src/webhooks/resend-webhook.js";
import { signWebhook } from "../../src/webhooks/verify.js";
import type { ClubMember } from "../../src/domain/types.js";
import { harness, testConfig, tokenFromUrlIn, type Harness } from "../harness.js";

/**
 * Runs the services against the Firestore emulator to prove the transactional
 * guarantees the in-memory adapter only simulates. Start with `npm run test:emulator`.
 */

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST is not set: run `npm run test:emulator`");
  if (getApps().length === 0) initializeApp({ projectId: "demo-lpc" });
});

function firestoreHarness(tenant = randomUUID()): Harness & { fsRepo: FirestoreClubRepository } {
  const h = harness();
  const fsRepo = new FirestoreClubRepository(getFirestore(), tenant);
  h.deps.repo = fsRepo;
  h.deps.config = testConfig({ LPC_TENANT_UUID: tenant });
  return { ...h, fsRepo };
}

async function seedAdmin(h: ReturnType<typeof firestoreHarness>, email = "admin@example.com") {
  const userUUID = randomUUID();
  const at = h.clock.now().toISOString();
  const member: ClubMember = {
    UserUUID: userUUID,
    TenantUUID: h.fsRepo.tenantUUID,
    Email: email,
    EmailHash: hashEmail(h.fsRepo.tenantUUID, email),
    DisplayName: "PuzzleMaster",
    Roles: ["MEMBER", "ADMIN"],
    Status: "INVITED",
    AuthUID: null,
    EmailVerifiedAt: null,
    LastSignInAt: null,
    SessionsRevokedAt: null,
    InvitedByUserUUID: null,
    Version: 1,
    CreatedAt: at,
    UpdatedAt: at,
  };
  // Mirrors the production bootstrap: the first administrator joins through an invitation token.
  const tokenHashless = await h.fsRepo.createInvitedMember({
    member,
    invitation: {
      InvitationUUID: randomUUID(),
      TenantUUID: h.fsRepo.tenantUUID,
      UserUUID: userUUID,
      Roles: ["MEMBER", "ADMIN"],
      Status: "PENDING",
      TokenHash: "0".repeat(64),
      InvitedByUserUUID: userUUID,
      ExpiresAt: new Date(h.clock.now().getTime() + 86_400_000).toISOString(),
      CreatedAt: at,
      UpdatedAt: at,
      AcceptedAt: null,
      ClosedAt: null,
      EmailUUID: null,
    },
    token: {
      TokenHash: "0".repeat(64),
      TenantUUID: h.fsRepo.tenantUUID,
      Purpose: "INVITATION",
      UserUUID: userUUID,
      InvitationUUID: null,
      RequestedPortal: "ADMIN",
      ExpiresAt: new Date(h.clock.now().getTime() + 86_400_000).toISOString(),
      ConsumedAt: null,
      RevokedAt: null,
      CreatedAt: at,
      PurgeAfter: at,
    },
  });
  expect(tokenHashless).toBe("CREATED");
  await getFirestore().doc(`tenants/${h.fsRepo.tenantUUID}/lpcMembers/${userUUID}`).update({ Status: "ACTIVE", AuthUID: `uid-${userUUID}` });
  h.identity.users.set(`uid-${userUUID}`, { uid: `uid-${userUUID}`, email, emailVerified: true, disabled: false });
  return { userUUID, auth: { uid: `uid-${userUUID}`, authTime: Math.floor(h.clock.now().getTime() / 1000) } };
}

describe("FirestoreClubRepository on the emulator", () => {
  it("runs invite → accept → Magic Link → redeem, with single-use tokens under concurrency", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    const invited = await inviteMember(h.deps, admin.auth, { email: "alex@example.com", displayName: "Alex" });
    const inviteToken = tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text);

    const accepts = await Promise.allSettled([acceptInvitation(h.deps, { token: inviteToken }), acceptInvitation(h.deps, { token: inviteToken })]);
    expect(accepts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await h.fsRepo.getMember(invited.userUUID))!.Status).toBe("ACTIVE");

    await requestLoginLink(h.deps, { email: "ALEX@example.com" });
    const loginToken = tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text);
    const redeems = await Promise.allSettled(Array.from({ length: 5 }, () => redeemLoginLink(h.deps, { token: loginToken })));
    expect(redeems.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(redeems.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.reason)).toEqual(Array(4).fill("LINK_USED"));
  });

  it("enforces unique normalized email addresses transactionally", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    const results = await Promise.allSettled([
      inviteMember(h.deps, admin.auth, { email: "dup@example.com", displayName: "One" }),
      inviteMember(h.deps, admin.auth, { email: "DUP@example.com", displayName: "Two" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("keeps tenants isolated: a token or member from one tenant is invisible to another", async () => {
    const a = firestoreHarness();
    const b = firestoreHarness();
    const adminA = await seedAdmin(a);
    await inviteMember(a.deps, adminA.auth, { email: "alex@example.com", displayName: "Alex" });
    const token = tokenFromUrlIn(a.transport.lastTo("alex@example.com")!.text);

    await expect(acceptInvitation(b.deps, { token })).rejects.toMatchObject({ reason: "INVITATION_INVALID" });
    expect(await b.fsRepo.getMemberByEmailHash(hashEmail(b.fsRepo.tenantUUID, "alex@example.com"))).toBeNull();
    expect(await b.fsRepo.listMembers()).toEqual([]);
    expect(await b.fsRepo.getMemberByAuthUid(adminA.auth.uid)).toBeNull();
  });

  it("protects the last administrator inside the transaction", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    await expect(updateMemberRoles(h.deps, admin.auth, { userUUID: admin.userUUID, roles: ["MEMBER"] })).rejects.toMatchObject({ reason: "LAST_ADMIN" });
    await expect(revokeMemberAccess(h.deps, admin.auth, { userUUID: admin.userUUID })).rejects.toMatchObject({ reason: "LAST_ADMIN" });
  });

  it("supersedes invitations on resend and stores timestamps as Firestore Timestamps", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    const first = await inviteMember(h.deps, admin.auth, { email: "alex@example.com", displayName: "Alex" });
    const oldToken = tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text);
    await reinviteMember(h.deps, admin.auth, { userUUID: first.userUUID });
    await expect(acceptInvitation(h.deps, { token: oldToken })).rejects.toMatchObject({ reason: "INVITATION_INVALID" });
    expect((await h.fsRepo.getInvitation(first.invitationUUID))!.Status).toBe("SUPERSEDED");

    const raw = (await getFirestore().doc(`tenants/${h.fsRepo.tenantUUID}/lpcInvitations/${first.invitationUUID}`).get()).data()!;
    expect(raw.ExpiresAt).toBeInstanceOf(Timestamp);
    expect(raw.ClosedAt).toBeInstanceOf(Timestamp);
  });

  it("leases queued emails to exactly one sender and finds due work with range queries", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    const service = new EmailService(h.deps);
    const { emailUUID } = await service.enqueue({ templateId: "MEMBER_WELCOME", recipientUserUUID: admin.userUUID, variables: { displayName: "PM" } });
    expect(await h.fsRepo.listDueEmailIds(h.clock.now().toISOString(), 10)).toContain(emailUUID);

    const at = h.clock.now().toISOString();
    const lease = new Date(h.clock.now().getTime() + 60_000).toISOString();
    const claims = await Promise.all([h.fsRepo.claimEmailForSend(emailUUID, at, lease), h.fsRepo.claimEmailForSend(emailUUID, at, lease)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await h.fsRepo.listDueEmailIds(at, 10)).not.toContain(emailUUID);
    h.clock.advanceMinutes(2);
    const leased = (await getFirestore().doc(`tenants/${h.fsRepo.tenantUUID}/lpcEmails/${emailUUID}`).get()).data()!;
    expect(leased.LeaseUntil).toBeInstanceOf(Timestamp);
    expect(await h.fsRepo.listDueEmailIds(h.clock.now().toISOString(), 10)).toContain(emailUUID); // expired lease is recoverable
    expect(await service.deliverQueued(emailUUID)).toBe("SENT");
    expect(await h.fsRepo.listDueEmailIds(h.clock.now().toISOString(), 10)).not.toContain(emailUUID);
  });

  it("applies each webhook once, by precedence, and feeds diagnostics", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    await requestLoginLink(h.deps, { email: "admin@example.com" });
    const email = (await getFirestore().collection(`tenants/${h.fsRepo.tenantUUID}/lpcEmails`).get()).docs[0]!.data();
    const secret = `whsec_${Buffer.from("emulator-webhook-secret-value").toString("base64")}`;
    const send = (id: string, type: string) => {
      const raw = Buffer.from(JSON.stringify({ type, data: { email_id: email.ResendEmailId, tags: { email_uuid: email.EmailUUID } } }));
      const ts = String(Math.floor(h.clock.now().getTime() / 1000));
      const headers: Record<string, string> = { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${signWebhook(secret, id, ts, raw)}` };
      return handleResendWebhook(h.deps, { rawBody: raw, header: (n) => headers[n] }, secret);
    };
    const parallel = await Promise.all([send("msg_same", "email.delivered"), send("msg_same", "email.delivered")]);
    expect(parallel.map((r) => r.body).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual([{ duplicate: true }, { received: true }]);
    await send("msg_late", "email.sent");
    expect((await h.fsRepo.getEmail(email.EmailUUID))!.Status).toBe("DELIVERED");

    const d = await getEmailDiagnostics(h.deps, admin.auth, { apiKeyConfigured: true, webhookSecretConfigured: true });
    expect(d.metrics).toMatchObject({ emailsSent: 1, delivered: 1, magicLinksIssued: 1, deliveryRate: 1 });
    expect(d.checks.webhook).toBe("CONNECTED");
    expect(d.authenticationAudit).toEqual([]);
  });

  it("bootstraps the first administrator once, then defers to the Admin portal", async () => {
    const h = firestoreHarness();
    const first = await bootstrapFirstAdmin(h.deps, { email: "pm@example.com", displayName: "PuzzleMaster" });
    const again = await bootstrapFirstAdmin(h.deps, { email: "pm@example.com", displayName: "PuzzleMaster" });
    expect(again).toMatchObject({ userUUID: first.userUUID, reissued: true });
    expect((await h.fsRepo.getInvitation(first.invitationUUID))!.Status).toBe("SUPERSEDED");

    const session = await acceptInvitation(h.deps, { token: tokenFromUrlIn(h.transport.lastTo("pm@example.com")!.text) });
    expect(session.portal).toBe("ADMIN");
    expect((await h.fsRepo.listActiveAdmins()).map((m) => m.UserUUID)).toEqual([first.userUUID]);
    await expect(bootstrapFirstAdmin(h.deps, { email: "other@example.com", displayName: "Other" })).rejects.toMatchObject({ reason: "ADMIN_EXISTS" });
  });

  it("enforces rate limits transactionally", async () => {
    const h = firestoreHarness();
    const rule = { limit: 3, windowMinutes: 15 };
    const results = await Promise.all(Array.from({ length: 6 }, () => h.fsRepo.hitRateLimit("k", rule, h.clock.now())));
    expect(results.filter(Boolean)).toHaveLength(3);
  });

  it("round-trips records that satisfy the JSON Schema contract", async () => {
    const h = firestoreHarness();
    const admin = await seedAdmin(h);
    await inviteMember(h.deps, admin.auth, { email: "alex@example.com", displayName: "Alex" });
    await acceptInvitation(h.deps, { token: tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text) });

    const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/schemas/liberty-puzzle-club.schema.json", import.meta.url)), "utf8"));
    const ajv = new Ajv2020.default({ strict: true, allowUnionTypes: true, allErrors: true });
    addFormats.default(ajv);
    ajv.addSchema(schema);
    const validate = ajv.getSchema(`${schema.$id}#/$defs/clubMember`)!;
    for (const member of await h.fsRepo.listMembers()) expect(validate(member), ajv.errorsText(validate.errors)).toBe(true);
    const validateInvitation = ajv.getSchema(`${schema.$id}#/$defs/clubInvitation`)!;
    for (const inv of await h.fsRepo.listInvitations("ACCEPTED")) expect(validateInvitation(inv), ajv.errorsText(validateInvitation.errors)).toBe(true);
  });
});
