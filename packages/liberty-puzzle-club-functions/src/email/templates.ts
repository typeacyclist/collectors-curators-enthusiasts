import type { TemplateId } from "../domain/types.js";

/**
 * Email templates from section 8 of the Resend implementation guide.
 *
 * Every template renders responsive HTML and a plain-text alternative. All
 * variables are validated (known keys only, bounded length) and HTML-escaped;
 * subjects are fixed strings so no variable can reach a mail header. Links are
 * built here from `appBaseUrl`, except the secret-bearing `actionUrl`, which
 * must point at this application's `/auth/` routes.
 */

export const ROUTES = {
  verifySignIn: "/auth/verify",
  acceptInvitation: "/auth/accept-invitation",
  memberPortal: "/my-liberty-puzzles",
  adminPortal: "/admin",
  sharingRequest: (requestUUID: string) => `/my-liberty-puzzles/requests/${requestUUID}`,
} as const;

/** Tokens travel in the URL fragment so they never reach server logs, CDNs or Referer headers. */
export function buildTokenUrl(appBaseUrl: string, route: string, token: string): string {
  return `${appBaseUrl}${route}#token=${encodeURIComponent(token)}`;
}

export interface RenderContext {
  appBaseUrl: string;
  magicLinkTtlMinutes: number;
  invitationTtlDays: number;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

type VariableKind = "name" | "title" | "message" | "summary" | "uuid" | "actionUrl";

const LIMITS: Record<VariableKind, number> = {
  name: 120,
  title: 200,
  message: 2000,
  summary: 1000,
  uuid: 36,
  actionUrl: 2048,
};

interface TemplateSpec {
  subject: string;
  /** Secret-bearing templates are never queued or persisted with their variables. */
  secret: boolean;
  required: Record<string, VariableKind>;
  optional: Record<string, VariableKind>;
  compose(vars: Record<string, string>, ctx: RenderContext): Composition;
}

interface Composition {
  heading: string;
  paragraphs: string[];
  quote?: { label: string; text: string };
  action?: { label: string; url: string };
  finePrint?: string;
}

const SHARING_VARS = { displayName: "name", counterpartName: "name", puzzleTitle: "title", requestUUID: "uuid" } as const;

function requestLink(vars: Record<string, string>, ctx: RenderContext): string {
  return `${ctx.appBaseUrl}${ROUTES.sharingRequest(vars.requestUUID as string)}`;
}

function optionalNote(vars: Record<string, string>, label: string): Composition["quote"] {
  return vars.message ? { label, text: vars.message } : undefined;
}

export const TEMPLATES: Record<TemplateId, TemplateSpec> = {
  AUTH_MAGIC_LINK: {
    subject: "Your Liberty Puzzle Club Sign-In Link",
    secret: true,
    required: { displayName: "name", actionUrl: "actionUrl" },
    optional: {},
    compose: (v, ctx) => ({
      heading: "Welcome back to the Circle",
      paragraphs: ["Your personal sign-in link is ready. Select the link below to securely access Liberty Puzzle Club."],
      action: { label: "Sign In to Liberty Puzzle Club", url: v.actionUrl as string },
      finePrint: `This link expires in ${ctx.magicLinkTtlMinutes} minutes and can only be used once. If you did not request this email, you may safely disregard it.`,
    }),
  },
  MEMBER_INVITATION: {
    subject: "Welcome to Liberty Puzzle Club",
    secret: true,
    required: { displayName: "name", actionUrl: "actionUrl" },
    optional: {},
    compose: (v, ctx) => ({
      heading: "You are invited to the Circle",
      paragraphs: [
        "The PuzzleMaster has invited you to join CCE Liberty Puzzle Club, where members share their puzzle collections and pass puzzles along to one another.",
        "Select the link below to accept your invitation. You will be signed in right away, and there is no password to remember.",
      ],
      action: { label: "Accept Your Invitation", url: v.actionUrl as string },
      finePrint: `This invitation expires in ${ctx.invitationTtlDays} days and can only be used once. If you were not expecting it, you may safely disregard this email.`,
    }),
  },
  MEMBER_WELCOME: {
    subject: "Welcome to the Circle",
    secret: false,
    required: { displayName: "name" },
    optional: {},
    compose: (_v, ctx) => ({
      heading: "Welcome to the Circle",
      paragraphs: [
        "Your Liberty Puzzle Club membership is active.",
        "Whenever you would like to visit, request a sign-in link from the club's sign-in page and we will email one to you.",
      ],
      action: { label: "Visit My Liberty Puzzles", url: `${ctx.appBaseUrl}${ROUTES.memberPortal}` },
    }),
  },
  PUZZLE_REQUEST: {
    subject: "A Liberty Puzzle Sharing Request",
    secret: false,
    required: SHARING_VARS,
    optional: { message: "message" },
    compose: (v, ctx) => ({
      heading: "A fellow member would like to borrow a puzzle",
      paragraphs: [`${v.counterpartName} has asked to borrow ${v.puzzleTitle}.`],
      quote: optionalNote(v, "Their note"),
      action: { label: "Review the Request", url: requestLink(v, ctx) },
      finePrint: "You can accept, defer or decline this request in Liberty Puzzle Club. Your email address has not been shared with the requesting member.",
    }),
  },
  REQUEST_ACCEPTED: {
    subject: "Your Puzzle Request Has Been Accepted",
    secret: false,
    required: SHARING_VARS,
    optional: { message: "message" },
    compose: (v, ctx) => ({
      heading: "Good news about your puzzle request",
      paragraphs: [`${v.counterpartName} has accepted your request to borrow ${v.puzzleTitle}.`, "Visit Liberty Puzzle Club to arrange the handoff."],
      quote: optionalNote(v, "Their note"),
      action: { label: "View the Request", url: requestLink(v, ctx) },
    }),
  },
  REQUEST_DEFERRED: {
    subject: "An Update on Your Puzzle Request",
    secret: false,
    required: SHARING_VARS,
    optional: { message: "message" },
    compose: (v, ctx) => ({
      heading: "An update on your puzzle request",
      paragraphs: [
        `${v.counterpartName} would like to share ${v.puzzleTitle} with you, but not just yet.`,
        "Your request remains open, and the club will let you know when the puzzle is ready.",
      ],
      quote: optionalNote(v, "Their note"),
      action: { label: "View the Request", url: requestLink(v, ctx) },
    }),
  },
  REQUEST_DECLINED: {
    subject: "An Update on Your Puzzle Request",
    secret: false,
    required: SHARING_VARS,
    optional: { message: "message" },
    compose: (v, ctx) => ({
      heading: "An update on your puzzle request",
      paragraphs: [
        `${v.counterpartName} is not able to share ${v.puzzleTitle} at this time.`,
        "There are plenty more puzzles in the Circle to discover.",
      ],
      quote: optionalNote(v, "Their note"),
      action: { label: "Explore My Liberty Puzzles", url: `${ctx.appBaseUrl}${ROUTES.memberPortal}` },
    }),
  },
  PUZZLE_HANDOFF: {
    subject: "Your Next Puzzle Adventure",
    secret: false,
    required: SHARING_VARS,
    optional: { message: "message" },
    compose: (v, ctx) => ({
      heading: "Your next puzzle adventure awaits",
      paragraphs: [`The handoff of ${v.puzzleTitle} with ${v.counterpartName} has been confirmed.`],
      quote: optionalNote(v, "A note for you"),
      action: { label: "View My Liberty Puzzles", url: requestLink(v, ctx) },
    }),
  },
  ADMIN_ALERT: {
    subject: "Liberty Puzzle Club — System Alert",
    secret: false,
    required: { displayName: "name", alertSummary: "summary" },
    optional: {},
    compose: (v, ctx) => ({
      heading: "System alert",
      paragraphs: [v.alertSummary as string, "Open Resend Email Services in the Admin dashboard for details."],
      action: { label: "Open the Admin Dashboard", url: `${ctx.appBaseUrl}${ROUTES.adminPortal}` },
    }),
  },
};

export function isSecretTemplate(templateId: TemplateId): boolean {
  return TEMPLATES[templateId].secret;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates variables for a template; returns a trimmed copy containing only known keys. */
export function validateTemplateVariables(
  templateId: TemplateId,
  variables: Record<string, unknown>,
  ctx: Pick<RenderContext, "appBaseUrl">,
): Record<string, string> {
  const spec = TEMPLATES[templateId];
  if (!spec) throw new TemplateError(`Unknown template ${String(templateId)}`);
  const allowed: Record<string, VariableKind> = { ...spec.required, ...spec.optional };
  const result: Record<string, string> = {};

  for (const key of Object.keys(variables)) {
    if (!(key in allowed)) throw new TemplateError(`${templateId} does not accept variable ${key}`);
  }
  for (const [key, kind] of Object.entries(allowed)) {
    const raw = variables[key];
    const isRequired = key in spec.required;
    if (raw === undefined || raw === null || raw === "") {
      if (isRequired) throw new TemplateError(`${templateId} requires variable ${key}`);
      continue;
    }
    if (typeof raw !== "string") throw new TemplateError(`${templateId} variable ${key} must be a string`);
    const value = kind === "message" || kind === "summary" ? raw.replace(/\r\n?/g, "\n").trim() : raw.replace(/\s+/g, " ").trim();
    if (!value) {
      if (isRequired) throw new TemplateError(`${templateId} requires variable ${key}`);
      continue;
    }
    if (value.length > LIMITS[kind]) throw new TemplateError(`${templateId} variable ${key} exceeds ${LIMITS[kind]} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new TemplateError(`${templateId} variable ${key} contains control characters`);
    if (kind === "uuid" && !UUID_PATTERN.test(value)) throw new TemplateError(`${templateId} variable ${key} must be a UUID`);
    if (kind === "actionUrl" && !value.startsWith(`${ctx.appBaseUrl}/auth/`)) {
      throw new TemplateError(`${templateId} variable ${key} must link to this application's /auth/ routes`);
    }
    result[key] = value;
  }
  return result;
}

export function renderEmail(templateId: TemplateId, variables: Record<string, unknown>, ctx: RenderContext): RenderedEmail {
  const vars = validateTemplateVariables(templateId, variables, ctx);
  const spec = TEMPLATES[templateId];
  const composition = spec.compose(vars, ctx);
  return {
    subject: spec.subject,
    html: renderHtml(vars.displayName as string, composition, spec.subject),
    text: renderText(vars.displayName as string, composition),
  };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const INK = "#2f2418";
const ACCENT = "#7a2e1d";
const PAPER = "#fbf7f0";
const MUTED = "#6b5d4f";
const FONT = "Georgia, 'Times New Roman', serif";

function renderHtml(displayName: string, c: Composition, title: string): string {
  const paragraphs = c.paragraphs
    .map((p) => `<p style="margin:0 0 16px;font-family:${FONT};font-size:17px;line-height:1.6;color:${INK};">${escapeHtml(p)}</p>`)
    .join("\n");
  const quote = c.quote
    ? `<p style="margin:0 0 6px;font-family:${FONT};font-size:15px;color:${MUTED};">${escapeHtml(c.quote.label)}:</p>
<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:4px solid ${ACCENT};background:#f3ece1;font-family:${FONT};font-size:16px;line-height:1.6;color:${INK};white-space:pre-line;">${escapeHtml(c.quote.text)}</blockquote>`
    : "";
  const action = c.action
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 24px;"><tr><td style="border-radius:6px;background:${ACCENT};">
<a href="${escapeHtml(c.action.url)}" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:17px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(c.action.label)}</a>
</td></tr></table>`
    : "";
  const finePrint = c.finePrint
    ? `<p style="margin:0 0 16px;font-family:${FONT};font-size:14px;line-height:1.5;color:${MUTED};">${escapeHtml(c.finePrint)}</p>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:${PAPER};">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:${PAPER};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background:#ffffff;border:1px solid #e6dccd;border-radius:8px;">
<tr><td style="padding:28px 28px 8px;text-align:center;border-bottom:1px solid #eee4d6;">
<p style="margin:0;font-family:${FONT};font-size:24px;font-weight:bold;color:${ACCENT};">Liberty Puzzle Club</p>
<p style="margin:6px 0 0;font-family:${FONT};font-size:12px;letter-spacing:2px;color:${MUTED};">COLLECTORS · CURATORS · ENTHUSIASTS</p>
<p style="margin:10px 0 16px;font-family:${FONT};font-size:15px;font-style:italic;color:${MUTED};">Sit Long, Talk Much.</p>
</td></tr>
<tr><td style="padding:28px;">
<h1 style="margin:0 0 20px;font-family:${FONT};font-size:26px;line-height:1.3;color:${INK};">${escapeHtml(c.heading)}</h1>
<p style="margin:0 0 16px;font-family:${FONT};font-size:17px;line-height:1.6;color:${INK};">Hello ${escapeHtml(displayName)},</p>
${paragraphs}
${quote}
${action}
${finePrint}
<p style="margin:24px 0 0;font-family:${FONT};font-size:17px;line-height:1.6;color:${INK};">Happy puzzling,<br><strong>The PuzzleMaster</strong><br>CCE Liberty Puzzle Club</p>
</td></tr>
<tr><td style="padding:16px 28px;text-align:center;border-top:1px solid #eee4d6;font-family:${FONT};font-size:12px;color:${MUTED};">Collectors · Curators · Enthusiasts</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

function renderText(displayName: string, c: Composition): string {
  const lines = [
    "LIBERTY PUZZLE CLUB",
    "Collectors · Curators · Enthusiasts",
    "Sit Long, Talk Much.",
    "",
    c.heading,
    "",
    `Hello ${displayName},`,
    "",
    ...c.paragraphs.flatMap((p) => [p, ""]),
  ];
  if (c.quote) lines.push(`${c.quote.label}:`, ...c.quote.text.split("\n").map((l) => `> ${l}`), "");
  if (c.action) lines.push(`${c.action.label}:`, c.action.url, "");
  if (c.finePrint) lines.push(c.finePrint, "");
  lines.push("Happy puzzling,", "The PuzzleMaster", "CCE Liberty Puzzle Club");
  return lines.join("\n");
}
