import { normalizeEmail } from "./domain/email-address.js";

/**
 * Backend configuration contract from section 6 of the Resend implementation
 * guide, mapped onto Firebase parameterized configuration.
 *
 * Secrets (`RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`) are Cloud Secret Manager
 * secrets bound with `defineSecret` in `src/index.ts`; they never pass through
 * this parser. `AUTH_SESSION_SECRET` from the guide is not used: Firebase
 * Authentication signs sessions (see ADR-005).
 */

export const APP_ENVS = ["development", "staging", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export interface EmailConfig {
  provider: "resend";
  fromName: string;
  fromAddress: string;
  replyTo: string;
  /** Always false. Provider tracking rewrites links and would break Magic Links. */
  openTracking: false;
  clickTracking: false;
}

export interface RateLimitRule {
  limit: number;
  windowMinutes: number;
}

export interface ClubConfig {
  appEnv: AppEnv;
  /** Origin of the club PWA, without a trailing slash. */
  appBaseUrl: string;
  /** The CCE tenant that represents the club. Every record is scoped to it. */
  tenantUUID: string;
  email: EmailConfig;
  magicLinkTtlMinutes: number;
  invitationTtlDays: number;
  sessionMaxAgeDays: number;
  rateLimits: {
    loginPerEmail: RateLimitRule;
    loginPerClient: RateLimitRule;
  };
  /** Login-link requests take at least this long, whatever the outcome, to blunt timing-based enumeration. */
  authResponseFloorMs: number;
  /** Send attempts for queued (non-secret) emails before they are marked FAILED. */
  maxQueuedSendAttempts: number;
  /** In-request attempts for Magic Link and invitation emails. */
  maxImmediateSendAttempts: number;
}

export const CONFIG_DEFAULTS = {
  EMAIL_PROVIDER: "resend",
  EMAIL_FROM_NAME: "CCE Liberty Puzzle Club",
  EMAIL_FROM_ADDRESS: "puzzlemaster@puzzle-collectors.com",
  EMAIL_REPLY_TO: "puzzlemaster@puzzle-collectors.com",
  MAGIC_LINK_TTL_MINUTES: "15",
  INVITATION_TTL_DAYS: "7",
  SESSION_MAX_AGE_DAYS: "7",
  EMAIL_OPEN_TRACKING: "false",
  EMAIL_CLICK_TRACKING: "false",
} as const;

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid Liberty Puzzle Club configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type RawConfig = Partial<Record<keyof typeof CONFIG_DEFAULTS | "APP_ENV" | "APP_BASE_URL" | "LPC_TENANT_UUID", string>>;

export function parseConfig(raw: RawConfig): ClubConfig {
  const problems: string[] = [];
  const value = (name: keyof RawConfig): string => {
    const given = raw[name]?.trim();
    if (given) return given;
    return (CONFIG_DEFAULTS as Record<string, string>)[name] ?? "";
  };
  const integer = (name: keyof RawConfig, min: number, max: number): number => {
    const text = value(name);
    const parsed = Number(text);
    if (!/^\d+$/.test(text) || parsed < min || parsed > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return min;
    }
    return parsed;
  };

  const appEnv = value("APP_ENV") as AppEnv;
  if (!APP_ENVS.includes(appEnv)) problems.push(`APP_ENV must be one of ${APP_ENVS.join(", ")}`);

  const appBaseUrl = value("APP_BASE_URL").replace(/\/+$/, "");
  try {
    const url = new URL(appBaseUrl);
    const localDev = appEnv === "development" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol !== "https:" && !localDev) problems.push("APP_BASE_URL must use https (http is allowed only for localhost in development)");
    if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      problems.push("APP_BASE_URL must be an origin only, for example https://club.example.com");
    }
  } catch {
    problems.push("APP_BASE_URL is required and must be an absolute URL");
  }

  const tenantUUID = value("LPC_TENANT_UUID").toLowerCase();
  if (!UUID_PATTERN.test(tenantUUID)) problems.push("LPC_TENANT_UUID must be the club tenant's UUID");

  if (value("EMAIL_PROVIDER") !== "resend") problems.push("EMAIL_PROVIDER must be resend");

  const fromName = value("EMAIL_FROM_NAME");
  if (!fromName || /[<>"\r\n]/.test(fromName) || fromName.length > 78) {
    problems.push("EMAIL_FROM_NAME must be a plain display name without <, >, quotes or line breaks");
  }
  const fromAddress = normalizeEmail(value("EMAIL_FROM_ADDRESS"));
  if (!fromAddress) problems.push("EMAIL_FROM_ADDRESS must be a valid email address on the verified sending domain");
  const replyTo = normalizeEmail(value("EMAIL_REPLY_TO"));
  if (!replyTo) problems.push("EMAIL_REPLY_TO must be a valid email address");

  for (const name of ["EMAIL_OPEN_TRACKING", "EMAIL_CLICK_TRACKING"] as const) {
    if (value(name).toLowerCase() !== "false") {
      problems.push(`${name} must be false: provider tracking rewrites links and breaks Magic Links`);
    }
  }

  const magicLinkTtlMinutes = integer("MAGIC_LINK_TTL_MINUTES", 5, 60);
  const invitationTtlDays = integer("INVITATION_TTL_DAYS", 1, 30);
  const sessionMaxAgeDays = integer("SESSION_MAX_AGE_DAYS", 1, 30);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    appEnv,
    appBaseUrl,
    tenantUUID,
    email: {
      provider: "resend",
      fromName,
      fromAddress: fromAddress as string,
      replyTo: replyTo as string,
      openTracking: false,
      clickTracking: false,
    },
    magicLinkTtlMinutes,
    invitationTtlDays,
    sessionMaxAgeDays,
    rateLimits: {
      loginPerEmail: { limit: 5, windowMinutes: 15 },
      loginPerClient: { limit: 20, windowMinutes: 15 },
    },
    authResponseFloorMs: 750,
    maxQueuedSendAttempts: 6,
    maxImmediateSendAttempts: 3,
  };
}

export function formatFromHeader(email: EmailConfig): string {
  return `${email.fromName} <${email.fromAddress}>`;
}
