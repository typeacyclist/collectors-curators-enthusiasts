/**
 * Normalization used for uniqueness: trim and lower-case the whole address.
 * Provider-specific rewriting (dots, plus tags) is deliberately not applied, so
 * that two members can never be merged by a guess about their mail provider.
 */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const email = input.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  // Practical validation: one @, no whitespace or control characters, a dotted domain.
  if (!/^[^\s@<>()[\]\\,;:"\u0000-\u001f]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(email)) {
    return null;
  }
  const local = email.slice(0, email.indexOf("@"));
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  return email;
}

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}
