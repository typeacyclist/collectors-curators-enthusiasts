/**
 * Structured logging port. Callers pass identifiers (UUIDs, template ids,
 * provider codes) only: never email addresses, tokens, token hashes, API keys
 * or template bodies. `src/index.ts` binds it to `firebase-functions/logger`.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
