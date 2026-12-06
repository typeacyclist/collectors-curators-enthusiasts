import { audit } from "../domain/audit.js";
import type { ServiceDeps } from "../domain/deps.js";
import { ClubError } from "../domain/errors.js";
import type { ClubMember, ClubRole, Portal } from "../domain/types.js";

/** The verified Firebase Authentication identity of a callable request. */
export interface CallerAuth {
  uid: string;
  /** `auth_time` claim: seconds since the epoch when the user signed in. */
  authTime: number;
}

/**
 * Server-side RBAC for every restricted operation (guide R05). Roles and status
 * are read from the member record on each call, never from token claims, so a
 * suspension or role change applies immediately. Sessions older than
 * SESSION_MAX_AGE_DAYS, or authenticated before the member's sessions were
 * revoked, are rejected.
 */
export async function authorizeCaller(
  deps: Pick<ServiceDeps, "repo" | "clock" | "config">,
  auth: CallerAuth | null | undefined,
  required: ClubRole = "MEMBER",
): Promise<ClubMember> {
  if (!auth?.uid) throw new ClubError("unauthenticated", "SIGN_IN_REQUIRED", "Please sign in to continue.");
  const member = await deps.repo.getMemberByAuthUid(auth.uid);
  if (!member) throw new ClubError("permission-denied", "NOT_A_MEMBER", "This account is not a Liberty Puzzle Club member.");
  if (member.Status !== "ACTIVE") throw new ClubError("permission-denied", "MEMBER_INACTIVE", "This membership is not active. Contact the PuzzleMaster.");

  const authMs = auth.authTime * 1000;
  if (!Number.isFinite(authMs) || deps.clock.now().getTime() - authMs > deps.config.sessionMaxAgeDays * 86_400_000) {
    throw new ClubError("unauthenticated", "SESSION_EXPIRED", "Your session has expired. Request a new sign-in link.");
  }
  if (member.SessionsRevokedAt && auth.authTime < Math.floor(Date.parse(member.SessionsRevokedAt) / 1000)) {
    throw new ClubError("unauthenticated", "SESSION_REVOKED", "You have been signed out. Request a new sign-in link.");
  }
  if (!member.Roles.includes(required)) {
    throw new ClubError("permission-denied", "ROLE_REQUIRED", "You do not have permission for this action.");
  }
  return member;
}

export interface SessionView {
  userUUID: string;
  displayName: string;
  email: string;
  roles: ClubRole[];
  defaultPortal: Portal;
  sessionExpiresAt: string;
}

export async function getSession(deps: Pick<ServiceDeps, "repo" | "clock" | "config">, auth: CallerAuth | null | undefined): Promise<SessionView> {
  const member = await authorizeCaller(deps, auth);
  return {
    userUUID: member.UserUUID,
    displayName: member.DisplayName,
    email: member.Email,
    roles: [...member.Roles],
    defaultPortal: member.Roles.includes("ADMIN") ? "ADMIN" : "MEMBER",
    sessionExpiresAt: new Date((auth as CallerAuth).authTime * 1000 + deps.config.sessionMaxAgeDays * 86_400_000).toISOString(),
  };
}

/**
 * Server half of sign-out. The PWA always calls Firebase `signOut()` locally;
 * with `allDevices` the member's refresh tokens are revoked and every existing
 * session is rejected by `authorizeCaller`.
 */
export async function logout(deps: ServiceDeps, auth: CallerAuth | null | undefined, input: { allDevices?: unknown }): Promise<{ signedOutEverywhere: boolean }> {
  const member = await authorizeCaller(deps, auth);
  const allDevices = input.allDevices === true;
  if (allDevices) {
    const at = deps.clock.now().toISOString();
    await deps.repo.revokeSessions(member.UserUUID, at);
    if (member.AuthUID) await deps.identity.revokeRefreshTokens(member.AuthUID);
    await audit(deps, "SESSIONS_REVOKED", { actor: member.UserUUID, subject: member.UserUUID, reason: "SELF_SIGN_OUT_EVERYWHERE" });
  }
  await audit(deps, "LOGOUT", { actor: member.UserUUID, subject: member.UserUUID, detail: { allDevices } });
  return { signedOutEverywhere: allDevices };
}
