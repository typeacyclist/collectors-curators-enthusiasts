import { audit } from "../domain/audit.js";
import { addDays, addMinutes } from "../domain/clock.js";
import { generateToken, hashEmail, hashToken, sha256Hex, TOKEN_PATTERN } from "../domain/crypto.js";
import type { ServiceDeps } from "../domain/deps.js";
import { normalizeEmail } from "../domain/email-address.js";
import { ClubError } from "../domain/errors.js";
import type { AuthToken, Portal } from "../domain/types.js";
import { EmailService } from "../email/email-service.js";
import { buildTokenUrl, ROUTES } from "../email/templates.js";

/** Tokens are kept (hashed, unusable) for this long after issue for incident review, then purged by a TTL policy. */
export const TOKEN_RETENTION_DAYS = 30;

export interface LinkRequestResponse {
  accepted: true;
  message: string;
}

/**
 * POST /api/auth/request-link (guide section 7, steps 1–4).
 *
 * The response is identical whether or not the address belongs to an active
 * member, and takes at least `authResponseFloorMs`, so the endpoint cannot be
 * used to discover members. Rate limits apply per address and per client to
 * any address, so a rate-limit error reveals nothing about membership either.
 */
export async function requestLoginLink(
  deps: ServiceDeps,
  input: { email: unknown; portal?: unknown; clientKey?: string | null },
): Promise<LinkRequestResponse> {
  const started = deps.clock.now().getTime();
  try {
    return await issueLoginLink(deps, input);
  } finally {
    const elapsed = deps.clock.now().getTime() - started;
    const remaining = deps.config.authResponseFloorMs - elapsed;
    if (remaining > 0) await deps.sleep(remaining);
  }
}

async function issueLoginLink(deps: ServiceDeps, input: { email: unknown; portal?: unknown; clientKey?: string | null }): Promise<LinkRequestResponse> {
  const { repo, config, clock } = deps;
  const email = normalizeEmail(input.email);
  if (!email) throw new ClubError("invalid-argument", "EMAIL_INVALID", "Enter a valid email address.");
  const portal: Portal = input.portal === "ADMIN" ? "ADMIN" : "MEMBER";
  const emailHash = hashEmail(repo.tenantUUID, email);
  const now = clock.now();
  const response: LinkRequestResponse = {
    accepted: true,
    message: `If that address belongs to a Liberty Puzzle Club member, a sign-in link is on its way. It expires in ${config.magicLinkTtlMinutes} minutes.`,
  };

  const perEmailOk = await repo.hitRateLimit(`login-email-${emailHash}`, config.rateLimits.loginPerEmail, now);
  const perClientOk = input.clientKey
    ? await repo.hitRateLimit(`login-client-${sha256Hex(`${repo.tenantUUID}:${input.clientKey}`)}`, config.rateLimits.loginPerClient, now)
    : true;
  if (!perEmailOk || !perClientOk) {
    await audit(deps, "LOGIN_LINK_RATE_LIMITED", { emailHash, reason: perEmailOk ? "CLIENT_LIMIT" : "EMAIL_LIMIT" });
    throw new ClubError("resource-exhausted", "RATE_LIMITED", "Too many sign-in requests. Please wait a few minutes and try again.");
  }

  const member = await repo.getMemberByEmailHash(emailHash);
  if (!member || member.Status !== "ACTIVE" || !member.AuthUID) {
    await audit(deps, "LOGIN_LINK_SUPPRESSED", {
      subject: member?.UserUUID ?? null,
      emailHash: member ? null : emailHash,
      reason: member ? `STATUS_${member.Status}` : "NOT_A_MEMBER",
    });
    return response;
  }

  const token = generateToken();
  const record: AuthToken = {
    TokenHash: hashToken(token),
    TenantUUID: repo.tenantUUID,
    Purpose: "LOGIN",
    UserUUID: member.UserUUID,
    InvitationUUID: null,
    RequestedPortal: portal,
    ExpiresAt: addMinutes(now, config.magicLinkTtlMinutes).toISOString(),
    ConsumedAt: null,
    RevokedAt: null,
    CreatedAt: now.toISOString(),
    PurgeAfter: addDays(now, TOKEN_RETENTION_DAYS).toISOString(),
  };
  await repo.createAuthToken(record);

  const outcome = await new EmailService(deps).sendNow({
    templateId: "AUTH_MAGIC_LINK",
    recipient: member,
    variables: { displayName: member.DisplayName, actionUrl: buildTokenUrl(config.appBaseUrl, ROUTES.verifySignIn, token) },
  });
  await audit(deps, "LOGIN_LINK_REQUESTED", {
    subject: member.UserUUID,
    detail: { portal, emailUUID: outcome.emailUUID, sendStatus: outcome.status },
  });
  return response;
}

export interface RedeemResponse {
  /** Exchange with Firebase `signInWithCustomToken`. */
  customToken: string;
  portal: Portal;
  displayName: string;
}

const REJECTIONS = {
  INVALID: ["LINK_INVALID", "This sign-in link is not valid. Please request a new one."],
  USED: ["LINK_USED", "This sign-in link has already been used. Please request a new one."],
  EXPIRED: ["LINK_EXPIRED", "This sign-in link has expired. Please request a new one."],
  REVOKED: ["LINK_INVALID", "This sign-in link is no longer valid. Please request a new one."],
  NOT_PENDING: ["LINK_INVALID", "This sign-in link is no longer valid. Please request a new one."],
  CONFLICT: ["LINK_INVALID", "This sign-in link is no longer valid. Please request a new one."],
} as const;

/**
 * POST /api/auth/verify (guide section 7, steps 5–8).
 *
 * The emailed link opens the PWA page GET /auth/verify, which shows a
 * "Confirm sign-in" button and calls this function only when the person
 * selects it. Link scanners that prefetch the URL therefore never consume the
 * token; the token also sits in the URL fragment, which is never sent to a server.
 */
export async function redeemLoginLink(deps: ServiceDeps, input: { token: unknown }): Promise<RedeemResponse> {
  const { repo, clock } = deps;
  if (typeof input.token !== "string" || !TOKEN_PATTERN.test(input.token)) {
    await audit(deps, "LOGIN_REJECTED", { reason: "MALFORMED" });
    throw new ClubError("invalid-argument", REJECTIONS.INVALID[0], REJECTIONS.INVALID[1]);
  }
  const at = clock.now().toISOString();
  const redemption = await repo.consumeLoginToken(hashToken(input.token), at);
  if (redemption.result !== "OK") {
    const [reason, message] = REJECTIONS[redemption.result];
    await audit(deps, "LOGIN_REJECTED", { reason: redemption.result });
    throw new ClubError("failed-precondition", reason, message);
  }

  const member = await repo.getMember(redemption.token.UserUUID);
  if (!member || member.Status !== "ACTIVE" || !member.AuthUID) {
    await audit(deps, "LOGIN_REJECTED", { subject: redemption.token.UserUUID, reason: member ? `STATUS_${member.Status}` : "MEMBER_MISSING" });
    throw new ClubError("permission-denied", "MEMBER_INACTIVE", "This account cannot sign in. Please contact the PuzzleMaster.");
  }

  const customToken = await deps.identity.createCustomToken(member.AuthUID, { lpc_tenant: repo.tenantUUID });
  await repo.recordSignIn(member.UserUUID, at);
  const portal: Portal = redemption.token.RequestedPortal === "ADMIN" && member.Roles.includes("ADMIN") ? "ADMIN" : "MEMBER";
  await audit(deps, "LOGIN_SUCCEEDED", { actor: member.UserUUID, subject: member.UserUUID, detail: { portal } });
  return { customToken, portal, displayName: member.DisplayName };
}
