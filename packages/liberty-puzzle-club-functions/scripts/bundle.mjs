#!/usr/bin/env node
/**
 * Builds a portable zip of the Liberty Puzzle Club module to copy to another
 * development computer:
 *
 *   npm run bundle                    from the current commit (HEAD)
 *   npm run bundle -- --ref main      from a branch, tag or commit
 *   npm run bundle -- --out <file>    choose the output path
 *
 * Only committed files are bundled (git archive). node_modules, lib, .env.local,
 * .secret.local and logs are never tracked, so they can never be bundled, and the
 * bundle is refused if anything secret-looking was committed. The zip keeps the
 * repository's layout, so relative links and the contract schema path still work.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKAGE = "packages/liberty-puzzle-club-functions";
const PATHS = [
  PACKAGE,
  "packages/contracts/schemas/liberty-puzzle-club.schema.json",
  "docs/architecture/ADR-005-liberty-puzzle-club-resend-email.md",
  "docs/modules/liberty-puzzle-club",
];
// portable/README.md becomes the bundle's top-level README; `export-ignore` in
// the package's .gitattributes keeps the original out of the zip.
const isBundled = (file) => !file.startsWith(`${PACKAGE}/portable/`);
const PREFIX = "liberty-puzzle-club/";

const FORBIDDEN_FILES = [
  /(^|\/)node_modules\//,
  new RegExp(`^${PACKAGE}/(lib|dist)/`),
  /(^|\/)\.env\.local$/,
  /\.secret\.local$/,
  /(^|\/)[^/]*(service-?account|credentials)[^/]*\.json$/i,
  /\.(pem|p12|pfx|key)$/i,
  /\.log$/,
];
const SECRET_CONTENT = String.raw`re_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|^(RESEND_API_KEY|RESEND_WEBHOOK_SECRET|AUTH_SESSION_SECRET)=`;

const { values } = parseArgs({
  options: { ref: { type: "string", default: "HEAD" }, out: { type: "string" }, help: { type: "boolean", default: false } },
});
if (values.help) {
  console.log("Usage: npm run bundle [-- --ref <git-ref>] [-- --out <file.zip>]");
  process.exit(0);
}

function git(args, { allowFail = false } = {}) {
  const result = spawnSync("git", args, { cwd: packageDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail("git was not found on PATH. Bundling needs a Git checkout of the repository.");
  const command = args[0] === "-C" ? args[2] : args[0];
  if (result.status !== 0 && !allowFail) fail(`git ${command} failed: ${result.stderr.trim()}`);
  return result;
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const root = git(["rev-parse", "--show-toplevel"]).stdout.trim();
const commit = git(["rev-parse", "--verify", `${values.ref}^{commit}`]).stdout.trim();
const short = commit.slice(0, 7);

// ── Safety checks on exactly what will be bundled ──────────────────────────
const files = git(["-C", root, "ls-tree", "-r", "--name-only", commit, "--", ...PATHS])
  .stdout.split("\n")
  .filter((file) => file && isBundled(file));
if (!files.includes(`${PACKAGE}/package.json`)) fail(`${values.ref} does not contain ${PACKAGE}.`);

const forbidden = files.filter((file) => FORBIDDEN_FILES.some((pattern) => pattern.test(file)));
if (forbidden.length > 0) fail(`Refusing to bundle files that must not be shared:\n  ${forbidden.join("\n  ")}`);

const leaks = git(["-C", root, "grep", "-I", "-l", "-E", SECRET_CONTENT, commit, "--", ...PATHS], { allowFail: true });
if (leaks.status === 0) {
  fail(`Refusing to bundle: secret-looking values are committed in:\n  ${leaks.stdout.trim().split("\n").join("\n  ")}`);
}

if (values.ref === "HEAD") {
  const dirty = git(["-C", root, "status", "--porcelain", "--", ...PATHS]).stdout.trim();
  if (dirty) console.log(`! Uncommitted changes are NOT included (commit them first to bundle them):\n${dirty}\n`);
}

// ── Build the zip ──────────────────────────────────────────────────────────
const out = resolve(values.out ?? join(packageDir, "dist", `liberty-puzzle-club-portable-${short}.zip`));
mkdirSync(dirname(out), { recursive: true });
const staging = mkdtempSync(join(tmpdir(), "lpc-bundle-"));
try {
  const readme = join(staging, "README.md");
  writeFileSync(readme, git(["-C", root, "show", `${commit}:${PACKAGE}/portable/README.md`]).stdout);
  git(["-C", root, "archive", "--format=zip", `--prefix=${PREFIX}`, `--add-file=${readme}`, "-o", out, commit, "--", ...PATHS]);
} finally {
  rmSync(staging, { recursive: true, force: true });
}

const sha256 = createHash("sha256").update(readFileSync(out)).digest("hex");
writeFileSync(`${out}.sha256`, `${sha256}  ${basename(out)}\n`);
console.log(`✓ ${out}
  Commit   ${commit}
  Files    ${files.length + 1}
  Size     ${(statSync(out).size / 1024).toFixed(0)} KiB
  SHA-256  ${sha256}

On the other computer, check the copy, unzip, then run setup:
  macOS/Linux:  shasum -a 256 ${basename(out)}
  Windows:      Get-FileHash ${basename(out)} -Algorithm SHA256
  then:         cd ${PREFIX}${PACKAGE}  and  npm run setup`);
