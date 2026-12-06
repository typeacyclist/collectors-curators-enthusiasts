/**
 * CCE Liberty Puzzle Club v3.0.0 — Cloud Functions codebase `liberty-puzzle-club`.
 *
 * Maps the proposed endpoints in section 7 of the Resend implementation guide
 * onto Firebase (see docs/architecture/ADR-005-liberty-puzzle-club-resend-email.md):
 *
 *   POST /api/auth/request-link      → lpcRequestLoginLink   (callable, App Check, replay-protected)
 *   GET  /auth/verify                → PWA route; shows "Confirm sign-in", then calls ↓
 *   POST /api/auth/verify            → lpcRedeemLoginLink    (callable, App Check)
 *   GET  /api/auth/session           → lpcGetSession         (callable)
 *   POST /api/auth/logout            → lpcLogout             (callable)
 *   POST /api/admin/users/invite     → lpcInviteMember       (callable, ADMIN)
 *   POST /api/admin/users/reinvite   → lpcReinviteMember     (callable, ADMIN)
 *   POST /api/admin/users/revoke     → lpcRevokeMemberAccess (callable, ADMIN)
 *   POST /api/webhooks/resend        → lpcResendWebhook      (HTTPS, Svix signature)
 *
 * This file only wires Firebase to the framework-independent services.
 */
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { setGlobalOptions } from "firebase-functions/v2";
import * as functionsLogger from "firebase-functions/logger";
import { defineSecret, defineString } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { HttpsError, onCall, onRequest, type CallableRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import type { SecretParam } from "firebase-functions/params";

import { firebaseIdentity } from "./auth/firebase-identity.js";
import { redeemLoginLink, requestLoginLink } from "./auth/magic-link.js";
import { getSession, logout, type CallerAuth } from "./auth/session.js";
import { CONFIG_DEFAULTS, ConfigError, parseConfig, type ClubConfig } from "./config.js";
import { getEmailDiagnostics, sendTestEmail } from "./diagnostics/diagnostics.js";
import { systemClock } from "./domain/clock.js";
import { realSleep, type ServiceDeps } from "./domain/deps.js";
import { ClubError } from "./domain/errors.js";
import type { Logger } from "./domain/logger.js";
import { EmailService } from "./email/email-service.js";
import { ResendTransport } from "./email/resend-transport.js";
import {
  acceptInvitation,
  cancelInvitation,
  inviteMember,
  listMembers,
  reinviteMember,
  revokeMemberAccess,
  updateMemberRoles,
} from "./members/members.js";
import { FirestoreClubRepository } from "./store/firestore-repository.js";
import { handleResendWebhook } from "./webhooks/resend-webhook.js";

if (getApps().length === 0) initializeApp();

setGlobalOptions({ region: "us-central1", maxInstances: 10 });

// ── Configuration contract (guide section 6) ──────────────────────────────
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const RESEND_WEBHOOK_SECRET = defineSecret("RESEND_WEBHOOK_SECRET");

const params = {
  APP_ENV: defineString("APP_ENV", { description: "development, staging or production" }),
  APP_BASE_URL: defineString("APP_BASE_URL", { description: "Origin of the Liberty Puzzle Club PWA (https)" }),
  LPC_TENANT_UUID: defineString("LPC_TENANT_UUID", { description: "UUID of the CCE tenant that represents the club" }),
  EMAIL_PROVIDER: defineString("EMAIL_PROVIDER", { default: CONFIG_DEFAULTS.EMAIL_PROVIDER }),
  EMAIL_FROM_NAME: defineString("EMAIL_FROM_NAME", { default: CONFIG_DEFAULTS.EMAIL_FROM_NAME }),
  EMAIL_FROM_ADDRESS: defineString("EMAIL_FROM_ADDRESS", { default: CONFIG_DEFAULTS.EMAIL_FROM_ADDRESS }),
  EMAIL_REPLY_TO: defineString("EMAIL_REPLY_TO", { default: CONFIG_DEFAULTS.EMAIL_REPLY_TO }),
  MAGIC_LINK_TTL_MINUTES: defineString("MAGIC_LINK_TTL_MINUTES", { default: CONFIG_DEFAULTS.MAGIC_LINK_TTL_MINUTES }),
  INVITATION_TTL_DAYS: defineString("INVITATION_TTL_DAYS", { default: CONFIG_DEFAULTS.INVITATION_TTL_DAYS }),
  SESSION_MAX_AGE_DAYS: defineString("SESSION_MAX_AGE_DAYS", { default: CONFIG_DEFAULTS.SESSION_MAX_AGE_DAYS }),
  EMAIL_OPEN_TRACKING: defineString("EMAIL_OPEN_TRACKING", { default: CONFIG_DEFAULTS.EMAIL_OPEN_TRACKING }),
  EMAIL_CLICK_TRACKING: defineString("EMAIL_CLICK_TRACKING", { default: CONFIG_DEFAULTS.EMAIL_CLICK_TRACKING }),
};

let cachedConfig: ClubConfig | null = null;
function config(): ClubConfig {
  cachedConfig ??= parseConfig(Object.fromEntries(Object.entries(params).map(([name, param]) => [name, param.value()])));
  return cachedConfig;
}

const logger: Logger = {
  info: (event, fields) => functionsLogger.info(event, { event, ...fields }),
  warn: (event, fields) => functionsLogger.warn(event, { event, ...fields }),
  error: (event, fields) => functionsLogger.error(event, { event, ...fields }),
};

function deps(): ServiceDeps {
  const cfg = config();
  return {
    config: cfg,
    repo: new FirestoreClubRepository(getFirestore(), cfg.tenantUUID),
    // Resolved per send so functions without the API key binding can still queue email.
    transport: { send: (email, key) => new ResendTransport(RESEND_API_KEY.value()).send(email, key) },
    identity: firebaseIdentity(getAuth()),
    clock: systemClock,
    logger,
    sleep: realSleep,
  };
}

// ── Callable plumbing ─────────────────────────────────────────────────────
function callerAuth(request: CallableRequest): CallerAuth | null {
  if (!request.auth) return null;
  return { uid: request.auth.uid, authTime: Number(request.auth.token.auth_time) };
}

function clientKey(request: CallableRequest): string | null {
  const forwarded = request.rawRequest.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || request.rawRequest.ip || null;
}

function toHttpsError(error: unknown, name: string): HttpsError {
  if (error instanceof ClubError) return new HttpsError(error.code, error.message, { reason: error.reason });
  if (error instanceof ConfigError) {
    logger.error("lpc_config_invalid", { function: name, problems: error.problems.join("; ") });
    return new HttpsError("internal", "Something went wrong. Please try again.");
  }
  logger.error("lpc_unhandled_error", { function: name, error: error instanceof Error ? error.name : "unknown" });
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

interface CallableSpec {
  secrets?: SecretParam[];
  /** App Check replay protection: each attestation token is accepted once. */
  consumeAppCheckToken?: boolean;
}

function callable<T>(name: string, spec: CallableSpec, handler: (request: CallableRequest, d: ServiceDeps) => Promise<T>) {
  return onCall(
    {
      enforceAppCheck: true,
      consumeAppCheckToken: spec.consumeAppCheckToken ?? false,
      cors: params.APP_BASE_URL,
      secrets: spec.secrets ?? [],
    },
    async (request) => {
      try {
        return await handler(request, deps());
      } catch (error) {
        throw toHttpsError(error, name);
      }
    },
  );
}

const body = (request: CallableRequest): Record<string, unknown> =>
  request.data && typeof request.data === "object" ? (request.data as Record<string, unknown>) : {};

// ── Authentication (R05) ──────────────────────────────────────────────────
export const lpcRequestLoginLink = callable("lpcRequestLoginLink", { secrets: [RESEND_API_KEY], consumeAppCheckToken: true }, (req, d) =>
  requestLoginLink(d, { email: body(req).email, portal: body(req).portal, clientKey: clientKey(req) }),
);

export const lpcRedeemLoginLink = callable("lpcRedeemLoginLink", {}, (req, d) =>
  redeemLoginLink(d, { token: body(req).token }),
);

export const lpcGetSession = callable("lpcGetSession", {}, (req, d) => getSession(d, callerAuth(req)));

export const lpcLogout = callable("lpcLogout", {}, (req, d) => logout(d, callerAuth(req), { allDevices: body(req).allDevices }));

// ── Invitations and member administration (R06) ───────────────────────────
export const lpcAcceptInvitation = callable("lpcAcceptInvitation", {}, (req, d) =>
  acceptInvitation(d, { token: body(req).token }),
);

export const lpcInviteMember = callable("lpcInviteMember", { secrets: [RESEND_API_KEY] }, (req, d) =>
  inviteMember(d, callerAuth(req), { email: body(req).email, displayName: body(req).displayName, roles: body(req).roles }),
);

export const lpcReinviteMember = callable("lpcReinviteMember", { secrets: [RESEND_API_KEY] }, (req, d) =>
  reinviteMember(d, callerAuth(req), { userUUID: body(req).userUUID, roles: body(req).roles }),
);

export const lpcCancelInvitation = callable("lpcCancelInvitation", {}, (req, d) =>
  cancelInvitation(d, callerAuth(req), { invitationUUID: body(req).invitationUUID }),
);

export const lpcUpdateMemberRoles = callable("lpcUpdateMemberRoles", {}, (req, d) =>
  updateMemberRoles(d, callerAuth(req), { userUUID: body(req).userUUID, roles: body(req).roles }),
);

export const lpcRevokeMemberAccess = callable("lpcRevokeMemberAccess", {}, (req, d) =>
  revokeMemberAccess(d, callerAuth(req), { userUUID: body(req).userUUID, status: body(req).status }),
);

export const lpcListMembers = callable("lpcListMembers", {}, (req, d) => listMembers(d, callerAuth(req)));

// ── Admin diagnostics (guide section 10) ──────────────────────────────────
export const lpcGetEmailDiagnostics = callable("lpcGetEmailDiagnostics", { secrets: [RESEND_API_KEY, RESEND_WEBHOOK_SECRET] }, (req, d) =>
  getEmailDiagnostics(d, callerAuth(req), {
    apiKeyConfigured: RESEND_API_KEY.value().startsWith("re_"),
    webhookSecretConfigured: RESEND_WEBHOOK_SECRET.value().startsWith("whsec_"),
  }),
);

export const lpcSendTestEmail = callable("lpcSendTestEmail", { secrets: [RESEND_API_KEY] }, (req, d) => sendTestEmail(d, callerAuth(req)));

// ── Delivery webhooks (R08) ───────────────────────────────────────────────
export const lpcResendWebhook = onRequest({ secrets: [RESEND_WEBHOOK_SECRET], cors: false, invoker: "public" }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).set("Allow", "POST").send();
    return;
  }
  try {
    const result = await handleResendWebhook(
      deps(),
      { rawBody: req.rawBody, header: (name) => req.get(name) ?? undefined },
      RESEND_WEBHOOK_SECRET.value(),
    );
    res.status(result.status).json(result.body);
  } catch {
    logger.error("lpc_webhook_failed", {});
    res.status(500).json({ error: "temporarily unavailable" }); // Resend retries
  }
});

// ── Email queue (R04) ─────────────────────────────────────────────────────
/** Sends each queued notification as soon as it is written. */
export const lpcDeliverQueuedEmail = onDocumentCreated(
  { document: "tenants/{tenantUUID}/lpcEmails/{emailUUID}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const d = deps();
    if (event.params.tenantUUID !== d.config.tenantUUID) return;
    if (event.data?.get("Status") !== "QUEUED") return;
    await new EmailService(d).deliverQueued(event.params.emailUUID);
  },
);

/** Retries scheduled sends and recovers interrupted ones. */
export const lpcEmailRetrySweep = onSchedule({ schedule: "every 5 minutes", secrets: [RESEND_API_KEY] }, async () => {
  const tally = await new EmailService(deps()).deliverDue(50);
  if (Object.keys(tally).length > 0) logger.info("lpc_email_sweep", tally);
});
