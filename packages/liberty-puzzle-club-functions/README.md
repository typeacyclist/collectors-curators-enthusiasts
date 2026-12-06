# @cce/liberty-puzzle-club-functions

Cloud Functions for Firebase (TypeScript) for the **CCE Liberty Puzzle Club v3.0.0** module:

- Resend transactional email
- passwordless Magic Link sign-in issuing Firebase Authentication sessions
- member invitations and access management
- puzzle-sharing notifications
- the signed Resend delivery webhook
- Admin email diagnostics

Design: [ADR-005](../../docs/architecture/ADR-005-liberty-puzzle-club-resend-email.md). Setup and tracker: [DevOps runbook](../../docs/modules/liberty-puzzle-club/RESEND-DEVOPS-RUNBOOK.md). Data contract: [`liberty-puzzle-club.schema.json`](../contracts/schemas/liberty-puzzle-club.schema.json).

Sending domain: `puzzle-collectors.com`. Sender: `CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>`.

## Commands

Requires Node 22 (`.nvmrc`). The emulator tests also need Java 21 or later. The Firebase CLI is a dev dependency: run it as `npx firebase`. Every command works on macOS, Linux and Windows.

| Command | Purpose |
|---|---|
| `npm run setup` | Set up a new computer: check tools, clean install, typecheck, all tests, build |
| `npm run typecheck` | TypeScript, strict |
| `npm test` | Unit tests (in-memory repository, fake transport and identity) |
| `npm run test:emulator` | Transaction, isolation and contract tests on the Firestore emulator |
| `npm run check` | All of the above |
| `npm run check-config -- .env.<project>` | Validate an environment's configuration before deploying |
| `npm run bootstrap-admin -- --project <id> --email <address> --name "<name>"` | Operator command: invite the club's first administrator (runbook section 6) |
| `npm run deploy` | `firebase deploy --only functions:liberty-puzzle-club` (add `-- --project <id>`) |
| `npm run bundle` | Build a portable zip of the module for another computer |

## Configuration

Non-secret values (guide section 6) live in `.env.<firebase-project-id>`; start from [`.env.example`](.env.example). `APP_BASE_URL` and `LPC_TENANT_UUID` are required. The tracking flags must stay `false`.

Secrets live only in Cloud Secret Manager:

```bash
npx firebase functions:secrets:set RESEND_API_KEY --project <firebase-project-id>
```

```bash
npx firebase functions:secrets:set RESEND_WEBHOOK_SECRET --project <firebase-project-id>
```

Never put a key in `.env` files, source, chat or email. `check-config` and `bootstrap-admin` refuse an env file that contains one.

## Moving to another computer

There are two ways:

- **Clone the repository**, then run `npm run setup` in this folder.
- **Portable bundle.** Run `npm run bundle` here. It writes `dist/liberty-puzzle-club-portable-<commit>.zip` with this package, the data contract, ADR-005 and the runbook, keeping the repository layout. Copy the zip, unzip it, then run `npm run setup` in `liberty-puzzle-club/packages/liberty-puzzle-club-functions`. The zip's own `README.md` (from `portable/README.md`) covers tool installation for each operating system.

The bundle holds committed files only. It never contains `node_modules`, `lib`, `.env.local`, `.secret.local` or logs, and the command refuses to build if anything secret-looking was committed. Secrets are not copied: they stay in each Firebase project's Secret Manager. Uncommitted `.env.<project>` files must be copied separately; keep each environment's existing `LPC_TENANT_UUID`.

## Functions

| Function | Trigger | Access |
|---|---|---|
| `lpcRequestLoginLink` | callable | public, App Check with replay protection, rate-limited |
| `lpcRedeemLoginLink` | callable | public, App Check |
| `lpcAcceptInvitation` | callable | public, App Check |
| `lpcGetSession`, `lpcLogout` | callable | signed-in member |
| `lpcInviteMember`, `lpcReinviteMember`, `lpcCancelInvitation`, `lpcUpdateMemberRoles`, `lpcRevokeMemberAccess`, `lpcListMembers` | callable | ADMIN |
| `lpcGetEmailDiagnostics`, `lpcSendTestEmail` | callable | ADMIN |
| `lpcResendWebhook` | HTTPS `POST` | Resend, Svix signature required |
| `lpcDeliverQueuedEmail` | Firestore `onDocumentCreated` | internal |
| `lpcEmailRetrySweep` | schedule, every 5 minutes | internal |

## Layout

```text
src/
  index.ts                 Function definitions, parameters, secrets, App Check
  config.ts                Configuration contract and validation
  domain/                  Types, errors, crypto (tokens, hashes, ids), clock, audit
  auth/                    Magic Links, sessions and RBAC, Firebase identity adapter
  members/                 Invitations, acceptance, roles, revocation, first-admin bootstrap
  email/                   Templates, Resend transport, send and queue service
  notifications/           Puzzle-sharing notifications (library for the sharing command)
  webhooks/                Signature verification and delivery-status handling
  diagnostics/             Admin View → Resend Email Services
  store/                   Repository port, Firestore adapter, in-memory adapter
  ops/                     Operator commands: check-config, bootstrap-admin
test/                      Unit tests; test/emulator/ runs against the Firestore emulator
scripts/                   setup.mjs (new computer) and bundle.mjs (portable zip), Node built-ins only
portable/README.md         Top-level README of the portable bundle
firestore.indexes.json     Indexes and TTL policies to merge into the project index file
```

## Rules this package keeps

- Only SHA-256 hashes of tokens are stored. Raw tokens exist only in the emailed link fragment.
- The secret-bearing templates (`AUTH_MAGIC_LINK`, `MEMBER_INVITATION`) are never queued or persisted with their variables.
- Every record lives under `tenants/{LPC_TENANT_UUID}/lpc*`. These collections are server-only, so Security Rules must deny clients.
- Audit events and logs never contain tokens, token hashes, email addresses or IP addresses.
- Roles and status are read from the server-side member record on every call. Token claims never authorize.
