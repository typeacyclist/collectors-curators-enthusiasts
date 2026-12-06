/**
 * Firebase Authentication port. Sessions are Firebase Authentication sessions:
 * a redeemed Magic Link yields a custom token that the PWA exchanges with
 * `signInWithCustomToken`. Authorization never relies on token claims alone;
 * trusted functions reload the member record on every call.
 */
export interface IdentityUser {
  uid: string;
  emailVerified: boolean;
  disabled: boolean;
}

export interface IdentityProvider {
  findUserByEmail(email: string): Promise<IdentityUser | null>;
  /** Creates a passwordless user whose address was proven by the invitation link. */
  createUser(input: { uid: string; email: string; displayName: string }): Promise<void>;
  createCustomToken(uid: string, claims: Record<string, string>): Promise<string>;
  /** Invalidates every refresh token for the user (sign out everywhere). */
  revokeRefreshTokens(uid: string): Promise<void>;
}
