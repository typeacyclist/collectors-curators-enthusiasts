/**
 * Error codes map one-to-one onto Firebase callable `HttpsError` codes in
 * `src/index.ts`. Messages are safe to show to the caller: they never reveal
 * whether an email address belongs to a member.
 */
export type ClubErrorCode =
  | "invalid-argument"
  | "unauthenticated"
  | "permission-denied"
  | "not-found"
  | "already-exists"
  | "failed-precondition"
  | "resource-exhausted"
  | "unavailable"
  | "internal";

export class ClubError extends Error {
  readonly code: ClubErrorCode;
  /** Stable machine-readable reason for clients and audit records. */
  readonly reason: string;

  constructor(code: ClubErrorCode, reason: string, message: string) {
    super(message);
    this.name = "ClubError";
    this.code = code;
    this.reason = reason;
  }
}
