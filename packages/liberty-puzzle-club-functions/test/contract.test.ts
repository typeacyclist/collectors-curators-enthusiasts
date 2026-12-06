import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { redeemLoginLink, requestLoginLink } from "../src/auth/magic-link.js";
import { EmailService } from "../src/email/email-service.js";
import { acceptInvitation, inviteMember, reinviteMember } from "../src/members/members.js";
import { queueSharingNotification } from "../src/notifications/sharing.js";
import { handleResendWebhook } from "../src/webhooks/resend-webhook.js";
import { signWebhook } from "../src/webhooks/verify.js";
import { harness, seedActiveMember, tokenFromUrlIn } from "./harness.js";

const schemaPath = fileURLToPath(new URL("../../contracts/schemas/liberty-puzzle-club.schema.json", import.meta.url));
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

function validator() {
  // Union types such as ["string", "null"] follow the convention of core.schema.json.
  const ajv = new Ajv2020.default({ strict: true, allowUnionTypes: true, allErrors: true });
  addFormats.default(ajv);
  ajv.addSchema(schema);
  for (const def of Object.keys(schema.$defs)) ajv.getSchema(`${schema.$id}#/$defs/${def}`); // compile every definition eagerly
  return (def: string, value: unknown) => {
    const validate = ajv.getSchema(`${schema.$id}#/$defs/${def}`)!;
    const ok = validate(value);
    return ok ? null : ajv.errorsText(validate.errors);
  };
}

describe("liberty-puzzle-club.schema.json contract", () => {
  it("compiles in strict mode", () => {
    expect(() => validator()).not.toThrow();
  });

  it("matches every record the services persist across a full lifecycle", async () => {
    const h = harness();
    const admin = seedActiveMember(h, { email: "admin@example.com", roles: ["MEMBER", "ADMIN"] });
    const sam = seedActiveMember(h, { email: "sam@example.com", name: "Sam" });

    const invited = await inviteMember(h.deps, admin.auth, { email: "alex@example.com", displayName: "Alex" });
    await reinviteMember(h.deps, admin.auth, { userUUID: invited.userUUID });
    await acceptInvitation(h.deps, { token: tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text) });
    await requestLoginLink(h.deps, { email: "alex@example.com" });
    await redeemLoginLink(h.deps, { token: tokenFromUrlIn(h.transport.lastTo("alex@example.com")!.text) });
    await requestLoginLink(h.deps, { email: "nobody@example.com" });
    await queueSharingNotification(h.deps, {
      requestUUID: "2b1f0a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
      event: "REQUESTED",
      actorUserUUID: sam.member.UserUUID,
      recipientUserUUID: invited.userUUID,
      puzzleTitle: "Garden",
      message: "May I?",
    });
    await new EmailService(h.deps).deliverDue();
    const sent = [...h.repo.emails.values()].find((e) => e.ResendEmailId)!;
    const raw = Buffer.from(JSON.stringify({ type: "email.delivered", data: { email_id: sent.ResendEmailId } }));
    const ts = String(Math.floor(h.clock.now().getTime() / 1000));
    const secret = `whsec_${Buffer.from("contract-test-webhook-secret").toString("base64")}`;
    const headers: Record<string, string> = { "svix-id": "msg_c1", "svix-timestamp": ts, "svix-signature": `v1,${signWebhook(secret, "msg_c1", ts, raw)}` };
    await handleResendWebhook(h.deps, { rawBody: raw, header: (n) => headers[n] }, secret);

    const check = validator();
    const groups: Array<[string, unknown[]]> = [
      ["clubMember", [...h.repo.members.values()]],
      ["clubInvitation", [...h.repo.invitations.values()]],
      ["authToken", [...h.repo.tokens.values()]],
      ["emailRecord", [...h.repo.emails.values()]],
      ["auditEvent", h.repo.auditLog],
      ["webhookReceipt", [...h.repo.receipts.values()]],
      ["clubEmailSettings", [h.repo.settings]],
    ];
    for (const [def, records] of groups) {
      expect(records.length, def).toBeGreaterThan(0);
      for (const record of records) expect(check(def, record), `${def}: ${JSON.stringify(record)}`).toBeNull();
    }
  });

  it("rejects unexpected keys and a raw token in place of a hash", () => {
    const check = validator();
    const token = {
      TokenHash: "not-a-hash",
      TenantUUID: "6f1c2a52-8d0e-4c47-9a3e-1b2c3d4e5f60",
      Purpose: "LOGIN",
      UserUUID: "6f1c2a52-8d0e-4c47-9a3e-1b2c3d4e5f61",
      InvitationUUID: null,
      RequestedPortal: "MEMBER",
      ExpiresAt: "2026-12-06T15:15:00.000Z",
      ConsumedAt: null,
      RevokedAt: null,
      CreatedAt: "2026-12-06T15:00:00.000Z",
      PurgeAfter: "2027-01-05T15:00:00.000Z",
      RawToken: "leak",
    };
    const errors = check("authToken", token) ?? "";
    expect(errors).toMatch(/additional properties/);
    expect(errors).toMatch(/TokenHash/);
  });
});

describe("Firestore timestamp mapping", () => {
  it("treats every timestamp-valued contract field as a Firestore Timestamp", async () => {
    const { isTimestampField } = await import("../src/store/firestore-repository.js");
    const timestampFields = new Set<string>();
    for (const def of Object.values(schema.$defs) as Array<{ properties?: Record<string, { $ref?: string; anyOf?: Array<{ $ref?: string }> }> }>) {
      for (const [key, prop] of Object.entries(def.properties ?? {})) {
        const refs = [prop.$ref, ...(prop.anyOf ?? []).map((p) => p.$ref)];
        if (refs.includes("#/$defs/timestamp")) timestampFields.add(key);
      }
    }
    expect(timestampFields.size).toBeGreaterThan(10);
    for (const key of timestampFields) expect(isTimestampField(key), key).toBe(true);
    for (const key of ["Email", "Status", "TemplateData", "Attempts", "TokenHash"]) expect(isTimestampField(key), key).toBe(false);
  });
});
