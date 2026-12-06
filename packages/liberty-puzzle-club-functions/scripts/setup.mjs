#!/usr/bin/env node
/**
 * Sets up this package on a new development computer (macOS, Linux or Windows):
 *
 *   npm run setup                       check tools, clean install, typecheck, unit and emulator tests
 *   npm run setup -- --skip-emulator    skip the Firestore emulator tests (no Java needed)
 *   npm run setup -- --project <id>     also create .env.<id> from .env.example if it is missing
 *
 * Uses only Node built-ins, because it runs before dependencies are installed.
 * It never reads, writes or asks for a secret.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const isWindows = process.platform === "win32";
const REQUIRED_NODE_MAJOR = 22;
const MIN_NODE_MAJOR = 20;
const MIN_JAVA_MAJOR = 21;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

const { values } = parseArgs({
  options: {
    "skip-emulator": { type: "boolean", default: false },
    project: { type: "string" },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  console.log("Usage: npm run setup [-- --skip-emulator] [-- --project <firebase-project-id>]");
  process.exit(0);
}

const notes = [];
const step = (title) => console.log(`\n▶ ${title}`);
const ok = (text) => console.log(`  ✓ ${text}`);
const warn = (text) => {
  console.log(`  ! ${text}`);
  notes.push(text);
};
const fail = (text) => {
  console.error(`\n✗ ${text}`);
  process.exit(1);
};

/** Runs a tool and captures its output. Windows needs a shell for npm/npx/gcloud .cmd shims. */
function probe(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: isWindows, cwd: packageDir });
  return { ok: result.status === 0 && !result.error, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** Runs an npm script with live output; stops setup if it fails. */
function npm(args, what) {
  step(what);
  const result = spawnSync("npm", args, { stdio: "inherit", shell: isWindows, cwd: packageDir });
  if (result.status !== 0) fail(`${what} failed. Fix the error above and run \`npm run setup\` again.`);
  ok(`${what} passed`);
}

// ── 1. Tools ──────────────────────────────────────────────────────────────
step("Checking tools");
const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < MIN_NODE_MAJOR) fail(`Node ${process.versions.node} is too old. Install Node ${REQUIRED_NODE_MAJOR} (see .nvmrc).`);
if (nodeMajor !== REQUIRED_NODE_MAJOR) {
  warn(`Node ${process.versions.node} found; the functions run on Node ${REQUIRED_NODE_MAJOR}. Use Node ${REQUIRED_NODE_MAJOR} (nvm use / fnm use) to match production.`);
} else {
  ok(`Node ${process.versions.node}`);
}

const npmVersion = probe("npm", ["--version"]);
if (!npmVersion.ok) fail("npm was not found on PATH.");
ok(`npm ${npmVersion.output.trim()}`);

let runEmulator = !values["skip-emulator"];
if (runEmulator) {
  const java = probe("java", ["-version"]);
  const match = /version "(\d+)(?:\.(\d+))?/.exec(java.output);
  const javaMajor = match ? (match[1] === "1" ? Number(match[2]) : Number(match[1])) : 0;
  if (!java.ok || javaMajor < MIN_JAVA_MAJOR) {
    warn(
      `${java.ok ? `Java ${javaMajor}` : "Java was not found"}; the Firestore emulator needs Java ${MIN_JAVA_MAJOR} or later. ` +
        "Emulator tests were skipped. Install a JDK (for example Temurin 21) and run `npm run test:emulator`.",
    );
    runEmulator = false;
  } else {
    ok(`Java ${javaMajor}`);
  }
}

for (const [tool, args, purpose] of [
  ["gcloud", ["--version"], "deploy-time IAM steps and `npm run bootstrap-admin`"],
  ["git", ["--version"], "`npm run bundle`"],
]) {
  if (probe(tool, args).ok) ok(`${tool} found`);
  else warn(`${tool} was not found. It is only needed for ${purpose}.`);
}

// ── 2. Install and verify ─────────────────────────────────────────────────
// `npm ci` deletes any node_modules copied from another computer: those can hold
// binaries built for a different operating system.
npm(["ci", "--no-audit", "--no-fund"], "Clean install of exact dependency versions (npm ci)");
npm(["run", "typecheck"], "TypeScript typecheck");
npm(["test"], "Unit tests");
if (runEmulator) npm(["run", "test:emulator"], "Firestore emulator tests");
npm(["run", "build"], "Build");

// ── 3. Environment file ───────────────────────────────────────────────────
if (values.project) {
  step(`Configuration for ${values.project}`);
  if (!PROJECT_ID.test(values.project)) fail(`"${values.project}" is not a valid Firebase project id.`);
  const envFile = join(packageDir, `.env.${values.project}`);
  if (existsSync(envFile)) {
    ok(`.env.${values.project} already exists; validate it with: npm run check-config -- .env.${values.project}`);
  } else {
    copyFileSync(join(packageDir, ".env.example"), envFile);
    warn(
      `Created .env.${values.project} from .env.example. Fill in APP_BASE_URL and LPC_TENANT_UUID. ` +
        "If this environment already exists, use its existing LPC_TENANT_UUID (a new one points at an empty club).",
    );
  }
}

// ── 4. Summary ────────────────────────────────────────────────────────────
console.log(`\n${notes.length === 0 ? "✓ Setup complete." : "✓ Setup complete, with notes:"}`);
for (const note of notes) console.log(`  - ${note}`);
console.log(`
Next steps on this computer:
  1. Sign in to Firebase:            npx firebase login
  2. Sign in to Google Cloud:        gcloud auth login   and   gcloud auth application-default login
  3. Validate an environment file:   npm run check-config -- .env.<firebase-project-id>
  4. Follow the DevOps runbook:      docs/modules/liberty-puzzle-club/RESEND-DEVOPS-RUNBOOK.md

Secrets are not copied between computers: they stay in each Firebase project's Secret Manager.`);
