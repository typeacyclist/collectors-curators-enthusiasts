/**
 * Operator command: invites the Liberty Puzzle Club's first administrator.
 *
 *   npm run bootstrap-admin -- --project <project> --email <address> --name "<display name>"
 *
 * The same command works in bash, zsh, PowerShell and cmd.
 *
 * - Non-secret configuration comes from `.env.<project>`, the same file the
 *   functions deploy with, so the invitation matches the deployed app.
 * - Firestore writes use the operator's Application Default Credentials
 *   (`gcloud auth application-default login`). FIRESTORE_EMULATOR_HOST is honoured.
 * - The API key comes from RESEND_API_KEY if that is set, otherwise from Secret
 *   Manager through the operator's `gcloud` sign-in. It is held in memory only,
 *   never printed, and the command refuses an env file that contains a secret.
 * - The invitation link and token are never printed; only the invitee receives them.
 *
 * Refuses once any administrator is active. Running it again for the same
 * pending administrator sends a fresh invitation and invalidates the old link.
 */
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { firebaseIdentity } from "../auth/firebase-identity.js";
import { ConfigError, formatFromHeader } from "../config.js";
import { systemClock } from "../domain/clock.js";
import { realSleep, type ServiceDeps } from "../domain/deps.js";
import { ClubError } from "../domain/errors.js";
import type { Logger, LogFields } from "../domain/logger.js";
import { ResendTransport } from "../email/resend-transport.js";
import { bootstrapFirstAdmin } from "../members/members.js";
import { FirestoreClubRepository } from "../store/firestore-repository.js";
import { EnvFileError, loadEnvFileConfig } from "./env-file.js";

class UsageError extends Error {}

const USAGE = `Usage:
  npm run bootstrap-admin -- --project <firebase-project-id> --email <address> --name "<display name>" [--env-file <path>] [--yes]

The Resend API key is read from Secret Manager with your gcloud sign-in
(gcloud auth login), unless RESEND_API_KEY is already set in the environment.`;

/** Firebase project ids: 6–30 lowercase letters, digits and hyphens. Checked before use in a command line. */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** Returns the API key and where it came from. The value is never printed. */
function resolveApiKey(project: string): { key: string; source: string } {
  const fromEnv = process.env.RESEND_API_KEY?.trim();
  if (fromEnv) {
    if (!fromEnv.startsWith("re_")) throw new UsageError("RESEND_API_KEY is set but is not a Resend API key.");
    return { key: fromEnv, source: "RESEND_API_KEY environment variable" };
  }
  const result = spawnSync(
    "gcloud",
    ["secrets", "versions", "access", "latest", "--secret=RESEND_API_KEY", `--project=${project}`, "--quiet"],
    // gcloud is a .cmd script on Windows, which needs a shell; the project id was validated above.
    { encoding: "utf8", shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] },
  );
  const key = result.status === 0 ? result.stdout.trim() : "";
  if (!key.startsWith("re_")) {
    const why = result.error
      ? "gcloud was not found on PATH"
      : result.status === 0
        ? "the stored value is not a Resend API key"
        : (result.stderr || "").trim().split("\n").pop() || "gcloud failed";
    throw new UsageError(
      `Could not read RESEND_API_KEY from Secret Manager in ${project} (${why}). ` +
        "Install the Google Cloud CLI and run `gcloud auth login`, or set RESEND_API_KEY for this command only.",
    );
  }
  return { key, source: `Secret Manager (${project}, via gcloud)` };
}

const stderrLogger: Logger = {
  info: (event, fields) => writeLog("INFO", event, fields),
  warn: (event, fields) => writeLog("WARNING", event, fields),
  error: (event, fields) => writeLog("ERROR", event, fields),
};

function writeLog(severity: string, event: string, fields?: LogFields) {
  process.stderr.write(`${JSON.stringify({ severity, event, ...fields })}\n`);
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      project: { type: "string" },
      email: { type: "string" },
      name: { type: "string" },
      "env-file": { type: "string" },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const { project, email, name } = values;
  if (!project || !email || !name) throw new UsageError("--project, --email and --name are required.");
  if (!PROJECT_ID.test(project)) throw new UsageError(`"${project}" is not a valid Firebase project id.`);
  return { project, email, name, envFile: values["env-file"] ?? `.env.${project}`, yes: values.yes };
}

async function confirm(project: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`Type the project id (${project}) to send the invitation: `);
    return answer.trim() === project;
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  const options = readOptions();
  const config = loadEnvFileConfig(options.envFile);
  const { key: apiKey, source: keySource } = resolveApiKey(options.project);

  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  console.log(
    [
      "Liberty Puzzle Club: invite the first administrator",
      `  Firebase project   ${options.project}${emulator ? ` (Firestore emulator at ${emulator})` : ""}`,
      `  Club tenant        ${config.tenantUUID}`,
      `  Environment        ${config.appEnv}`,
      `  App URL            ${config.appBaseUrl}`,
      `  Sender             ${formatFromHeader(config.email)}`,
      `  API key            from ${keySource}`,
      `  Administrator      ${options.name} <${options.email.trim().toLowerCase()}>`,
    ].join("\n"),
  );
  if (!options.yes && !(await confirm(options.project))) {
    console.log("Cancelled. Nothing was written or sent.");
    return 1;
  }

  initializeApp({ projectId: options.project });
  const transport = new ResendTransport(apiKey);
  const deps: ServiceDeps = {
    config,
    repo: new FirestoreClubRepository(getFirestore(), config.tenantUUID),
    transport,
    identity: firebaseIdentity(getAuth()),
    clock: systemClock,
    logger: stderrLogger,
    sleep: realSleep,
  };

  const result = await bootstrapFirstAdmin(deps, { email: options.email, displayName: options.name });
  console.log(
    [
      result.reissued ? "Sent a fresh invitation; the previous link no longer works." : "Created the administrator invitation.",
      `  UserUUID           ${result.userUUID}`,
      `  InvitationUUID     ${result.invitationUUID}`,
      `  Expires            ${result.expiresAt}`,
      `  Email              ${result.emailStatus}`,
    ].join("\n"),
  );
  if (result.emailStatus !== "SENT") {
    console.log("The invitation email was not accepted by Resend. Check the error above, fix it, then run this command again.");
    return 2;
  }
  console.log("The administrator accepts the invitation from their inbox and signs in to the Admin portal.");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
    } else if (error instanceof EnvFileError) {
      console.error(error.message);
    } else if (error instanceof ConfigError) {
      console.error(`Configuration is invalid:\n  - ${error.problems.join("\n  - ")}`);
    } else if (error instanceof ClubError) {
      console.error(`${error.reason}: ${error.message}`);
    } else {
      console.error(error instanceof Error ? `${error.name}: ${error.message}` : "Unexpected error");
    }
    process.exit(1);
  },
);
