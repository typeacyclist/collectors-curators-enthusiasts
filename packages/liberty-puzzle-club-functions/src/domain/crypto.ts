import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/** 256 bits from the platform CSPRNG, base64url encoded (43 characters). */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Tokens are stored only as this hash. */
export function hashToken(token: string): string {
  return sha256Hex(`lpc-auth-token:${token}`);
}

/** Stable, non-reversible key for an email address inside one tenant. */
export function hashEmail(tenantUUID: string, normalizedEmail: string): string {
  return sha256Hex(`lpc-email:${tenantUUID}:${normalizedEmail}`);
}

export function newUUID(): string {
  return randomUUID();
}

export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Name-based UUID (RFC 9562 version 5). Used for idempotent records whose
 * identity derives from a business key, such as one notification per sharing
 * request event, so retries and duplicate submissions collapse to one email.
 */
export function deterministicUUID(namespace: string, name: string): string {
  const bytes = createHash("sha1").update(`${namespace}\u0000${name}`, "utf8").digest().subarray(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
