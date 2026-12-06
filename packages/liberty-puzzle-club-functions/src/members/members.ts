import { TOKEN_RETENTION_DAYS } from "../auth/magic-link.js";
import { authorizeCaller, type CallerAuth } from "../auth/session.js";
import { audit } from "../domain/audit.js";
import { addDays } from "../domain/clock.js";
import { deterministicUUID, generateToken, hashEmail, hashToken, newUUID, TOKEN_PATTERN } from "../domain/crypto.js";
import type { ServiceDeps } from "../domain/deps.js";
import { normalizeEmail } from "../domain/email-address.js";
import { ClubError } from "../domain/errors.js";
import { CLUB_ROLES, type AuthToken, type ClubInvitation, type ClubMember, type ClubRole, type Portal } from "../domain/types.js";
import { EmailService } from "../email/email-service.js";
import { buildTokenUrl, ROUTES } from "../email/templates.js";

/**
 * Member onboarding and access management (guide R06):
 * POST /api/admin/users/invite, /reinvite, /revoke, plus cancellation, role
 * changes and the invitee's acceptance. Every admin operation re-checks the
 * caller's ADMIN role server-side.
 */

/** Roles are cumulative: MEMBER is always held; ADMIN is added on top. */
export function normalizeRoles(input: unknown): ClubRole[] {
  if (input === undefined || input === null) return ["MEMBER"];
  if (!Array.isArray(input) || input.some((r) => !CLUB_ROLES.includes(r as ClubRole))) {
    throw new ClubError("invalid-argument", "ROLES_INVALID", `Roles must be drawn from ${CLUB_ROLES.join(", ")}.`);
  }
  return CLUB_ROLES.filter((role) => role === "MEMBER" || input.includes(role));
}

function normalizeDisplayName(input: unknown): string {
  const name = typeof input === "string" ? input.replace(/\s+/g, " ").trim() : "";
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 120 || /[\u0000-\u001f\u007f<>]/.test(name)) {
    throw new ClubError("invalid-argument", "DISPLAY_NAME_INVALID", "Enter a display name of up to 120 characters.");
  }
  return name;
}

function requireUUID(input: unknown, field: string): string {
  if (typeof input !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input)) {
    throw new ClubError("invalid-argument", "ID_INVALID", `${field} must be a UUID.`);
  }
  return input.toLowerCase();
}

function newInvitation(deps: ServiceDeps, input: { userUUID: string; roles: ClubRole[]; invitedBy: string; now: Date }) {
  const token = generateToken();
  const invitationUUID = newUUID();
  const emailUUID = newUUID();
  const at = input.now.toISOString();
  const expiresAt = addDays(input.now, deps.config.invitationTtlDays).toISOString();
  const tokenHash = hashToken(token);
  const invitation: ClubInvitation = {
    InvitationUUID: invitationUUID,
    TenantUUID: deps.repo.tenantUUID,
    UserUUID: input.userUUID,
    Roles: input.roles,
    Status: "PENDING",
    TokenHash: tokenHash,
    InvitedByUserUUID: input.invitedBy,
    ExpiresAt: expiresAt,
    CreatedAt: at,
    UpdatedAt: at,
    AcceptedAt: null,
    ClosedAt: null,
    EmailUUID: emailUUID,
  };
  const tokenRecord: AuthToken = {
    TokenHash: tokenHash,
    TenantUUID: deps.repo.tenantUUID,
    Purpose: "INVITATION",
    UserUUID: input.userUUID,
    InvitationUUID: invitationUUID,
    RequestedPortal: input.roles.includes("ADMIN") ? "ADMIN" : "MEMBER",
    ExpiresAt: expiresAt,
    ConsumedAt: null,
    RevokedAt: null,
    CreatedAt: at,
    PurgeAfter: addDays(input.now, deps.config.invitationTtlDays + TOKEN_RETENTION_DAYS).toISOString(),
  };
  return { token, invitation, tokenRecord, emailUUID };
}

function newInvitedMember(
  deps: ServiceDeps,
  input: { userUUID: string; email: string; displayName: string; roles: ClubRole[]; invitedBy: string | null; at: string },
): ClubMember {
  return {
    UserUUID: input.userUUID,
    TenantUUID: deps.repo.tenantUUID,
    Email: input.email,
    EmailHash: hashEmail(deps.repo.tenantUUID, input.email),
    DisplayName: input.displayName,
    Roles: input.roles,
    Status: "INVITED",
    AuthUID: null,
    EmailVerifiedAt: null,
    LastSignInAt: null,
    SessionsRevokedAt: null,
    InvitedByUserUUID: input.invitedBy,
    Version: 1,
    CreatedAt: input.at,
    UpdatedAt: input.at,
  };
}

export interface InvitationResult {
  userUUID: string;
  invitationUUID: string;
  expiresAt: string;
  emailStatus: "SENT" | "FAILED";
}

export async function inviteMember(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  input: { email: unknown; displayName: unknown; roles?: unknown },
): Promise<InvitationResult> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const email = normalizeEmail(input.email);
  if (!email) throw new ClubError("invalid-argument", "EMAIL_INVALID", "Enter a valid email address.");
  const displayName = normalizeDisplayName(input.displayName);
  const roles = normalizeRoles(input.roles);
  const now = deps.clock.now();
  const userUUID = newUUID();
  const member = newInvitedMember(deps, { userUUID, email, displayName, roles, invitedBy: admin.UserUUID, at: now.toISOString() });
  const { token, invitation, tokenRecord, emailUUID } = newInvitation(deps, { userUUID, roles, invitedBy: admin.UserUUID, now });
  const created = await deps.repo.createInvitedMember({ member, invitation, token: tokenRecord });
  if (created === "EMAIL_TAKEN") {
    throw new ClubError("already-exists", "EMAIL_IN_USE", "A member with this email address already exists. Use Resend Invitation instead.");
  }
  const outcome = await sendInvitation(deps, member, token, emailUUID);
  await audit(deps, "INVITATION_CREATED", {
    actor: admin.UserUUID,
    subject: userUUID,
    detail: { invitationUUID: invitation.InvitationUUID, roles: roles.join(","), emailStatus: outcome.status },
  });
  return { userUUID, invitationUUID: invitation.InvitationUUID, expiresAt: invitation.ExpiresAt, emailStatus: outcome.status };
}

/** Issues a fresh invitation (new token, new expiry) and supersedes any pending one. */
export async function reinviteMember(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  input: { userUUID: unknown; roles?: unknown },
): Promise<InvitationResult> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const userUUID = requireUUID(input.userUUID, "userUUID");
  const existing = await deps.repo.getMember(userUUID);
  if (!existing) throw new ClubError("not-found", "MEMBER_NOT_FOUND", "That member could not be found.");
  const roles = input.roles === undefined ? existing.Roles : normalizeRoles(input.roles);
  const now = deps.clock.now();
  const { token, invitation, tokenRecord, emailUUID } = newInvitation(deps, { userUUID, roles, invitedBy: admin.UserUUID, now });
  const reissued = await deps.repo.reissueInvitation({ userUUID, roles, invitation, token: tokenRecord, at: now.toISOString() });
  if (reissued.result !== "REISSUED") {
    throw reissued.result === "NOT_FOUND"
      ? new ClubError("not-found", "MEMBER_NOT_FOUND", "That member could not be found.")
      : new ClubError("failed-precondition", "MEMBER_ALREADY_ACTIVE", "This member is already active and can sign in with a Magic Link.");
  }
  const outcome = await sendInvitation(deps, reissued.member, token, emailUUID);
  await audit(deps, "INVITATION_RESENT", {
    actor: admin.UserUUID,
    subject: userUUID,
    detail: { invitationUUID: invitation.InvitationUUID, emailStatus: outcome.status },
  });
  return { userUUID, invitationUUID: invitation.InvitationUUID, expiresAt: invitation.ExpiresAt, emailStatus: outcome.status };
}

/**
 * Invites the club's first administrator. Every other invitation needs an
 * ADMIN caller, so a new club tenant has no other way in. This is an operator
 * command (`npm run bootstrap-admin`, run with the operator's own Google
 * credentials), never an endpoint, and it refuses once any administrator is
 * active. Running it again for the same pending administrator issues a fresh
 * invitation and supersedes the previous link, which covers a failed send or
 * an expired invitation.
 */
export async function bootstrapFirstAdmin(
  deps: ServiceDeps,
  input: { email: unknown; displayName: unknown },
): Promise<InvitationResult & { reissued: boolean }> {
  if ((await deps.repo.listActiveAdmins()).length > 0) {
    throw new ClubError(
      "failed-precondition",
      "ADMIN_EXISTS",
      "The club already has an active administrator. Invite members from the Admin portal instead.",
    );
  }
  const email = normalizeEmail(input.email);
  if (!email) throw new ClubError("invalid-argument", "EMAIL_INVALID", "Enter a valid email address.");
  const displayName = normalizeDisplayName(input.displayName);
  const roles: ClubRole[] = ["MEMBER", "ADMIN"];
  const now = deps.clock.now();
  const at = now.toISOString();
  const notPending = () =>
    new ClubError(
      "failed-precondition",
      "MEMBER_NOT_PENDING_ADMIN",
      "This address belongs to an existing member who is not a pending administrator.",
    );

  const existing = await deps.repo.getMemberByEmailHash(hashEmail(deps.repo.tenantUUID, email));
  let member: ClubMember;
  let prepared: ReturnType<typeof newInvitation>;
  if (existing) {
    if (existing.Status !== "INVITED" || !existing.Roles.includes("ADMIN")) throw notPending();
    // The pending administrator invites themselves; the operator is not a member.
    prepared = newInvitation(deps, { userUUID: existing.UserUUID, roles, invitedBy: existing.UserUUID, now });
    const reissued = await deps.repo.reissueInvitation({
      userUUID: existing.UserUUID,
      roles,
      invitation: prepared.invitation,
      token: prepared.tokenRecord,
      at,
    });
    if (reissued.result !== "REISSUED") throw notPending();
    member = reissued.member;
  } else {
    const userUUID = newUUID();
    member = newInvitedMember(deps, { userUUID, email, displayName, roles, invitedBy: null, at });
    prepared = newInvitation(deps, { userUUID, roles, invitedBy: userUUID, now });
    const created = await deps.repo.createInvitedMember({ member, invitation: prepared.invitation, token: prepared.tokenRecord });
    if (created === "EMAIL_TAKEN") throw notPending();
  }

  const outcome = await sendInvitation(deps, member, prepared.token, prepared.emailUUID);
  await audit(deps, existing ? "INVITATION_RESENT" : "INVITATION_CREATED", {
    actor: null,
    subject: member.UserUUID,
    detail: {
      invitationUUID: prepared.invitation.InvitationUUID,
      roles: roles.join(","),
      emailStatus: outcome.status,
      source: "operator-bootstrap",
    },
  });
  return {
    userUUID: member.UserUUID,
    invitationUUID: prepared.invitation.InvitationUUID,
    expiresAt: prepared.invitation.ExpiresAt,
    emailStatus: outcome.status,
    reissued: existing !== null,
  };
}

async function sendInvitation(deps: ServiceDeps, member: ClubMember, token: string, emailUUID: string) {
  return new EmailService(deps).sendNow({
    templateId: "MEMBER_INVITATION",
    recipient: member,
    emailUUID,
    variables: { displayName: member.DisplayName, actionUrl: buildTokenUrl(deps.config.appBaseUrl, ROUTES.acceptInvitation, token) },
  });
}

export async function cancelInvitation(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  input: { invitationUUID: unknown },
): Promise<{ cancelled: true }> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const invitationUUID = requireUUID(input.invitationUUID, "invitationUUID");
  const result = await deps.repo.cancelInvitation(invitationUUID, deps.clock.now().toISOString());
  if (result.result !== "CANCELLED") {
    throw result.result === "NOT_FOUND"
      ? new ClubError("not-found", "INVITATION_NOT_FOUND", "That invitation could not be found.")
      : new ClubError("failed-precondition", "INVITATION_NOT_PENDING", "Only pending invitations can be cancelled.");
  }
  await audit(deps, "INVITATION_CANCELLED", { actor: admin.UserUUID, subject: result.userUUID, detail: { invitationUUID } });
  return { cancelled: true };
}

export async function updateMemberRoles(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  input: { userUUID: unknown; roles: unknown },
): Promise<{ roles: ClubRole[] }> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const userUUID = requireUUID(input.userUUID, "userUUID");
  const roles = normalizeRoles(input.roles);
  const result = await deps.repo.updateMemberRoles(userUUID, roles, deps.clock.now().toISOString());
  if (result === "NOT_FOUND") throw new ClubError("not-found", "MEMBER_NOT_FOUND", "That member could not be found.");
  if (result === "LAST_ADMIN") throw new ClubError("failed-precondition", "LAST_ADMIN", "At least one active administrator must remain.");
  await audit(deps, "MEMBER_ROLES_CHANGED", { actor: admin.UserUUID, subject: userUUID, detail: { roles: roles.join(",") } });
  return { roles };
}

/** POST /api/admin/users/revoke: suspends or revokes a member and ends their sessions. */
export async function revokeMemberAccess(
  deps: ServiceDeps,
  auth: CallerAuth | null | undefined,
  input: { userUUID: unknown; status?: unknown },
): Promise<{ status: "SUSPENDED" | "REVOKED" }> {
  const admin = await authorizeCaller(deps, auth, "ADMIN");
  const userUUID = requireUUID(input.userUUID, "userUUID");
  const status = input.status === "SUSPENDED" ? "SUSPENDED" : "REVOKED";
  const before = await deps.repo.getMember(userUUID);
  const result = await deps.repo.revokeMemberAccess(userUUID, status, deps.clock.now().toISOString());
  if (result === "NOT_FOUND" || !before) throw new ClubError("not-found", "MEMBER_NOT_FOUND", "That member could not be found.");
  if (result === "LAST_ADMIN") throw new ClubError("failed-precondition", "LAST_ADMIN", "At least one active administrator must remain.");
  if (before.AuthUID) await deps.identity.revokeRefreshTokens(before.AuthUID);
  await audit(deps, "MEMBER_ACCESS_REVOKED", { actor: admin.UserUUID, subject: userUUID, detail: { status } });
  return { status };
}

export interface MemberView {
  userUUID: string;
  displayName: string;
  email: string;
  roles: ClubRole[];
  status: ClubMember["Status"];
  lastSignInAt: string | null;
  pendingInvitation: { invitationUUID: string; expiresAt: string; expired: boolean } | null;
}

/** Admin member list. Email addresses are visible to administrators only. */
export async function listMembers(deps: ServiceDeps, auth: CallerAuth | null | undefined): Promise<{ members: MemberView[] }> {
  await authorizeCaller(deps, auth, "ADMIN");
  const now = deps.clock.now().getTime();
  const [members, pending] = await Promise.all([deps.repo.listMembers(), deps.repo.listInvitations("PENDING")]);
  const byUser = new Map(pending.map((i) => [i.UserUUID, i]));
  return {
    members: members
      .map((m) => {
        const inv = byUser.get(m.UserUUID);
        return {
          userUUID: m.UserUUID,
          displayName: m.DisplayName,
          email: m.Email,
          roles: [...m.Roles],
          status: m.Status,
          lastSignInAt: m.LastSignInAt,
          pendingInvitation: inv ? { invitationUUID: inv.InvitationUUID, expiresAt: inv.ExpiresAt, expired: Date.parse(inv.ExpiresAt) <= now } : null,
        };
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
  };
}

const INVITE_REJECTIONS = {
  INVALID: ["INVITATION_INVALID", "This invitation link is not valid. Please ask the PuzzleMaster for a new invitation."],
  USED: ["INVITATION_USED", "This invitation has already been accepted. Request a sign-in link to continue."],
  EXPIRED: ["INVITATION_EXPIRED", "This invitation has expired. Please ask the PuzzleMaster to send a new one."],
  REVOKED: ["INVITATION_INVALID", "This invitation is no longer valid. Please ask the PuzzleMaster for a new invitation."],
  NOT_PENDING: ["INVITATION_INVALID", "This invitation is no longer valid. Please ask the PuzzleMaster for a new invitation."],
  CONFLICT: ["ACCOUNT_CONFLICT", "This invitation cannot be accepted. Please contact the PuzzleMaster."],
} as const;

async function rejectInvitation(deps: ServiceDeps, kind: keyof typeof INVITE_REJECTIONS, subject: string | null): Promise<never> {
  const [reason, message] = INVITE_REJECTIONS[kind];
  await audit(deps, "INVITATION_REJECTED", { subject, reason: kind });
  throw new ClubError("failed-precondition", reason, message);
}

/**
 * Invitee acceptance (unauthenticated; the emailed token proves control of the
 * address). Opened from the PWA page /auth/accept-invitation after the person
 * confirms, for the same scanner-safety reasons as Magic Links.
 *
 * Identity linking: if a verified Firebase account already uses the address
 * (for example a CCE account), the membership links to it, preserving CCE's
 * shared identity. An existing unverified account is refused, because whoever
 * registered it may not own the address.
 */
export async function acceptInvitation(deps: ServiceDeps, input: { token: unknown }): Promise<{ customToken: string; portal: Portal; displayName: string }> {
  const { repo, clock, identity } = deps;
  if (typeof input.token !== "string" || !TOKEN_PATTERN.test(input.token)) return rejectInvitation(deps, "INVALID", null);
  const tokenHash = hashToken(input.token);
  const peek = await repo.peekInvitationToken(tokenHash);
  if (!peek) return rejectInvitation(deps, "INVALID", null);
  const subject = peek.member.UserUUID;
  if (peek.token.ConsumedAt) return rejectInvitation(deps, "USED", subject);
  if (peek.token.RevokedAt || peek.invitation.Status !== "PENDING" || peek.member.Status !== "INVITED") {
    return rejectInvitation(deps, "NOT_PENDING", subject);
  }
  const now = clock.now();
  if (Date.parse(peek.invitation.ExpiresAt) <= now.getTime()) {
    await repo.expireInvitation(peek.invitation.InvitationUUID, now.toISOString());
    return rejectInvitation(deps, "EXPIRED", subject);
  }

  let authUid: string;
  const existing = await identity.findUserByEmail(peek.member.Email);
  if (existing) {
    if (!existing.emailVerified || existing.disabled) {
      await new EmailService(deps).alertAdmins(
        `An invitation for member ${subject} could not be accepted because an existing ${existing.disabled ? "disabled" : "unverified"} account uses the same email address.`,
        `account-conflict:${peek.invitation.InvitationUUID}`,
      );
      return rejectInvitation(deps, "CONFLICT", subject);
    }
    authUid = existing.uid;
  } else {
    try {
      await identity.createUser({ uid: peek.member.UserUUID, email: peek.member.Email, displayName: peek.member.DisplayName });
      authUid = peek.member.UserUUID;
    } catch (error) {
      // A concurrent or earlier interrupted acceptance may have created the account already.
      const retry = await identity.findUserByEmail(peek.member.Email);
      if (!retry || retry.uid !== peek.member.UserUUID) throw error;
      authUid = retry.uid;
    }
  }

  const accepted = await repo.acceptInvitation(tokenHash, authUid, clock.now().toISOString());
  if (accepted.result !== "OK") return rejectInvitation(deps, accepted.result, subject);

  const member = accepted.member;
  const customToken = await identity.createCustomToken(authUid, { lpc_tenant: repo.tenantUUID });
  const at = clock.now().toISOString();
  await repo.recordSignIn(member.UserUUID, at);
  await new EmailService(deps).enqueue({
    templateId: "MEMBER_WELCOME",
    recipientUserUUID: member.UserUUID,
    variables: { displayName: member.DisplayName },
    emailUUID: deterministicUUID("lpc-welcome", `${repo.tenantUUID}:${accepted.invitation.InvitationUUID}`),
  });
  await audit(deps, "INVITATION_ACCEPTED", { actor: member.UserUUID, subject: member.UserUUID, detail: { invitationUUID: accepted.invitation.InvitationUUID } });
  return { customToken, portal: member.Roles.includes("ADMIN") ? "ADMIN" : "MEMBER", displayName: member.DisplayName };
}
