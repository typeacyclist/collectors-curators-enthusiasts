import type { Auth } from "firebase-admin/auth";
import type { IdentityProvider } from "./identity.js";

/** Firebase Authentication adapter for the identity port. */
export function firebaseIdentity(auth: Auth): IdentityProvider {
  return {
    async findUserByEmail(email) {
      try {
        const user = await auth.getUserByEmail(email);
        return { uid: user.uid, emailVerified: user.emailVerified, disabled: user.disabled };
      } catch (error) {
        if ((error as { code?: string }).code === "auth/user-not-found") return null;
        throw error;
      }
    },
    async createUser({ uid, email, displayName }) {
      await auth.createUser({ uid, email, emailVerified: true, displayName });
    },
    createCustomToken: (uid, claims) => auth.createCustomToken(uid, claims),
    revokeRefreshTokens: (uid) => auth.revokeRefreshTokens(uid),
  };
}
