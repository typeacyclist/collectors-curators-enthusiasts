import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { CONFIG_DEFAULTS, parseConfig, type ClubConfig } from "../config.js";

const CONFIG_KEYS = ["APP_ENV", "APP_BASE_URL", "LPC_TENANT_UUID", ...Object.keys(CONFIG_DEFAULTS)];
const SECRET_KEYS = ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "AUTH_SESSION_SECRET"];

export class EnvFileError extends Error {}

/**
 * Reads a Firebase `.env.<project>` file and validates it exactly as the
 * deployed functions will (src/config.ts). Refuses a file that holds a secret.
 * Throws EnvFileError for a missing or unsafe file and ConfigError for invalid values.
 */
export function loadEnvFileConfig(path: string): ClubConfig {
  if (!existsSync(path)) throw new EnvFileError(`Configuration file ${path} was not found. Create it from .env.example.`);
  const file = parseEnv(readFileSync(path, "utf8"));
  const secrets = SECRET_KEYS.filter((key) => key in file);
  if (secrets.length > 0) {
    throw new EnvFileError(`${path} contains ${secrets.join(", ")}. Remove it: secrets belong in Secret Manager only.`);
  }
  return parseConfig(Object.fromEntries(CONFIG_KEYS.map((key) => [key, file[key]])));
}
