# Liberty Puzzle Club — Resend DevOps Runbook and Tracker

- Release: Liberty Puzzle Club v3.0.0
- Decision record: [ADR-005](../../architecture/ADR-005-liberty-puzzle-club-resend-email.md)
- Code: [`packages/liberty-puzzle-club-functions`](../../../packages/liberty-puzzle-club-functions/README.md)
- Source checklist: *CCE Liberty Puzzle Club — Resend DevOps Implementation Guide & Checklist* (R01–R09, section 12 sign-off). The sending domain changed from `collectors-curators-enthusiasts.com` to **`puzzle-collectors.com`** on 2026-12-06.
- Last updated: 2026-12-06

> **Never** paste an API key or webhook secret into chat, email, tickets, `.env` files, ZIPs, backups or this repository. Secrets go into Cloud Secret Manager through `npx firebase functions:secrets:set`, which prompts for the value.

Every command below works the same in bash, zsh and PowerShell on macOS, Linux and Windows. Run them from `packages/liberty-puzzle-club-functions` after `npm run setup` (section 5.0). The Firebase CLI comes with the package, so it is run as `npx firebase`; no global install is needed.

Status words used below: **Done** (evidenced), **Implemented** (in code with automated tests; still to be deployed and checked in an environment), **Pending** (DevOps or QA action), **Open** (needs a decision or another module).

## 1. Current state

| Item | Value | Evidence |
|---|---|---|
| Resend account | Active | Provided by the account owner, 2026-12-06 |
| Sending domain | `puzzle-collectors.com` | Resend domain `82fbb877-0a52-4dc6-a39a-7db59174a88a` |
| Domain status | **Verified** (Resend Forge: Ready) | Domain added 06:01, DNS verified 06:02, domain verified 06:03 (2026-12-06) |
| DNS provider | GoDaddy | Resend domain page |
| Resend region | North Virginia (us-east-1) | Resend domain page |
| Sender | `CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>` | Code default; `npm run check-config` prints it |
| Reply-To | `puzzlemaster@puzzle-collectors.com` | Mailbox receipt **not yet confirmed** |
| Functions region | us-central1 | `src/index.ts` |

## 2. Workstream tracker (R01–R09)

### R01 — Resend account provisioning (DevOps)

| Item | Status | Notes / next step |
|---|---|---|
| Create organization-owned Resend account | Done, ownership to confirm | Account is active. Confirm it is registered to an organization mailbox (not a personal address) |
| Assign authorized administrators | Pending | At least two named administrators; record them in the access register |
| Enable available account security controls | Pending | Two-factor authentication for every Resend user |
| Confirm subscription and email volume requirements | Pending | Record the plan, daily and monthly limits. Quota exhaustion is reported as `QUOTA` and alerts admins |
| Document account ownership and recovery procedures | Pending | See section 9 |

### R02 — Domain and DNS configuration (DevOps / DNS administrator)

| Item | Status | Notes / next step |
|---|---|---|
| Confirm ownership of the sending domain | Done | `puzzle-collectors.com` verified by DNS in Resend |
| Identify authoritative DNS provider | Done | GoDaddy |
| Add sending domain in Resend | Done | Domain id `82fbb877-…a88a`, us-east-1 |
| Configure Resend-provided SPF records | Done | Verified by Resend 2026-12-06 |
| Configure Resend-provided DKIM records | Done | Verified by Resend 2026-12-06 |
| Configure required return-path DNS records | Done | Verified by Resend 2026-12-06 |
| Review and configure DMARC policy | Pending | See section 3.1 |
| Preserve existing corporate email configuration | Pending check | See section 3.2 |
| Verify domain in Resend | Done | Status Verified |
| Verify PuzzleMaster reply-to mailbox receives email | Pending | See section 3.3. Replies bounce until a mailbox or forwarding exists |

### R03 — API credentials and secrets (DevOps)

| Item | Status | Notes / next step |
|---|---|---|
| Create restricted sending-only API key | Pending | Section 4 |
| Restrict key to authorized sending domain | Pending | Domain: `puzzle-collectors.com` |
| Create separate development and production credentials | Pending | One key per Firebase project |
| Store credentials in secure secret manager | Pending | Cloud Secret Manager through `npx firebase functions:secrets:set` |
| Inject environment variables into backend | Implemented | Secrets bound per function; non-secret values from `.env.<project>` |
| Exclude secrets from source control, ZIPs and backups | Implemented | `.gitignore`; `check-config` and `bootstrap-admin` refuse env files that contain secrets; no secret reaches the PWA |
| Document API key rotation and revocation | Done | Section 9.1 |

### R04 — Backend email service (Application Development)

| Item | Status | Notes |
|---|---|---|
| Implement reusable Resend email service | Implemented | `src/email/email-service.ts`, `resend-transport.ts` |
| Implement approved sender and reply-to configuration | Implemented | Validated by `src/config.ts` |
| Validate email recipients and templates | Implemented | Strict variable allowlists per template; recipients must be ACTIVE members |
| Support HTML and plain-text messages | Implemented | Every template renders both |
| Implement email queue and retry handling | Implemented | Firestore outbox, trigger, 5-minute sweeper, backoff 1 min → 4 h, 6 attempts |
| Implement idempotency to prevent duplicate sends | Implemented | Resend `Idempotency-Key` per email record; deterministic ids for notifications |
| Capture Resend email IDs | Implemented | `ResendEmailId` on each `lpcEmails` record |
| Implement safe application audit logging | Implemented | No tokens, token hashes, addresses or IPs in audit events or logs |
| Handle rate limits and provider failures | Implemented | RETRYABLE / PERMANENT / QUOTA classification; admin alerts |

### R05 — Magic Link authentication (Application Development / Security)

| Item | Status | Notes |
|---|---|---|
| Create secure authentication request endpoint | Implemented | `lpcRequestLoginLink` (App Check, replay-protected) |
| Generate cryptographically secure random tokens | Implemented | 256-bit CSPRNG |
| Store token hashes instead of raw tokens | Implemented | SHA-256; test asserts the raw token is never persisted |
| Enforce 15-minute expiration | Implemented | `MAGIC_LINK_TTL_MINUTES` |
| Enforce atomic single-use token redemption | Implemented | Firestore transaction; concurrency tested on the emulator |
| Prevent email enumeration | Implemented | Identical response and 750 ms response floor |
| Protect against automated login requests | Implemented | App Check plus per-address and per-client rate limits |
| Handle email security scanners without consuming tokens | Implemented | Token in URL fragment; explicit **Confirm sign-in** step (PWA requirement, section 8) |
| Implement secure session cookies | Implemented (deviation) | Firebase Authentication sessions replace cookies; 7-day maximum enforced server-side (ADR-005) |
| Implement logout and session revocation | Implemented | `lpcLogout`, with `allDevices` option |
| Enforce server-side RBAC | Implemented | Member record reloaded on every call |
| Reject suspended and unauthorized users | Implemented | Tested |

### R06 — Member invitation workflow (Application Development)

| Item | Status | Notes |
|---|---|---|
| Implement Admin-created member accounts | Implemented | `lpcInviteMember`; first administrator through `npm run bootstrap-admin` (section 6) |
| Require unique normalized email addresses | Implemented | Transactional unique index |
| Assign permanent user UUIDs | Implemented | |
| Assign cumulative user roles | Implemented | MEMBER always; ADMIN on top |
| Create invitation email template | Implemented | `MEMBER_INVITATION` |
| Enforce seven-day invitation expiration | Implemented | `INVITATION_TTL_DAYS` |
| Support invitation resend and cancellation | Implemented | Resend supersedes the old link |
| Record invitation acceptance and verification | Implemented | `AcceptedAt`, `EmailVerifiedAt`, audit events |
| Protect last active Admin account | Implemented | Enforced inside transactions |

### R07 — Puzzle sharing notifications (Application Development)

| Item | Status | Notes |
|---|---|---|
| Implement Request Puzzle email template | Implemented | `PUZZLE_REQUEST` |
| Integrate existing GenAI request prompt | Open | Guide uses OpenAI; CCE governance requires Genkit/Vertex AI or an exception (ADR-005 open item 1) |
| Support review, edit and confirmation before sending | Open | Puzzle-sharing UI and trusted command |
| Resolve owner email securely on server | Implemented | `queueSharingNotification` resolves recipients server-side |
| Send acceptance, deferment and decline notifications | Implemented | Templates and queueing |
| Record sharing request status | Open | Puzzle data model |
| Prevent duplicate sharing requests | Partly implemented | Duplicate emails prevented; duplicate request records belong to the puzzle data model |
| Protect member email addresses from other users | Implemented | Addresses never returned to members |

### R08 — Delivery monitoring and webhooks (DevOps)

| Item | Status | Notes / next step |
|---|---|---|
| Create public HTTPS webhook endpoint | Implemented; deploy pending | `lpcResendWebhook`; section 5.4 |
| Configure Resend webhook signing secret | Pending | Section 5.4 |
| Verify signatures against raw request body | Implemented | Cross-checked against the Standard Webhooks reference library |
| Reject invalid signatures and stale requests | Implemented | 5-minute tolerance |
| Deduplicate webhook events | Implemented | Keyed by `svix-id`, in the same transaction as the status change |
| Capture sent and delivered events | Implemented | |
| Capture delayed, failed and bounced events | Implemented | |
| Capture spam complaint events | Implemented | |
| Configure delivery failure alerts | Partly implemented | Admin alert emails are built in; Cloud Monitoring alerts pending (section 7) |
| Implement webhook recovery and replay procedures | Done | Section 9.3 |

### R09 — Security and acceptance testing (QA / DevOps)

| Item | Status | Notes |
|---|---|---|
| Send successful test email | Pending | First real send is the bootstrap invitation (section 6) |
| Verify SPF, DKIM and DMARC results | Pending | Section 6, step 4 |
| Test Gmail, Outlook and Apple Mail delivery | Pending | Manual |
| Test expired and previously used Magic Links | Automated; manual pending | Unit and emulator tests |
| Test forwarded links and automated link scanners | Automated in part; manual pending | Fragment token and confirmation step; check with a real scanner (for example Microsoft Defender Safe Links) |
| Test unauthorized and suspended accounts | Automated; manual pending | |
| Test Admin and Member role restrictions | Automated; manual pending | |
| Test invitation resend and cancellation | Automated; manual pending | |
| Test API failures and retry behavior | Automated | Scripted provider failures in unit tests |
| Verify no secrets or authentication tokens in application logs | Automated; manual pending | Tests assert tokens are never persisted; review Cloud Logging after the first sends |
| Verify no private information in Guest View | Open | Guest View is outside this package |
| Complete production acceptance sign-off | Pending | Section 10 |

## 3. DNS follow-up for `puzzle-collectors.com`

Resend verified its records on 2026-12-06. Take the remaining record values from the Resend dashboard and GoDaddy, not from this document.

### 3.1 DMARC (R02)

1. In GoDaddy DNS, check for an existing TXT record at `_dmarc.puzzle-collectors.com`. Keep at most one.
2. If none exists, start in monitoring mode: `v=DMARC1; p=none; rua=mailto:<reporting mailbox>`.
3. After two to four weeks of clean reports showing Resend mail aligned with SPF or DKIM, move to `p=quarantine`, then `p=reject`.

### 3.2 Preserve existing mail configuration (R02)

- Resend's records sit on a sending subdomain and a DKIM selector. Confirm in GoDaddy that no **root** MX record and no **root** SPF (`v=spf1`) TXT record was replaced or duplicated.
- A domain may have only one SPF record per hostname. If a mailbox host is added for the root domain later (section 3.3), merge its `include:` into the single root SPF record.

### 3.3 PuzzleMaster reply-to mailbox (R02)

Replies go to `puzzlemaster@puzzle-collectors.com`. Confirm that a mailbox or forwarding rule exists for that address (GoDaddy email forwarding, Google Workspace, Microsoft 365 or similar). Then send a message to it from an outside account and confirm it arrives. Until then, member replies bounce. The Admin diagnostics panel shows this check as `MANUAL_CHECK` because a sending-only key cannot test it.

### 3.4 Disable tracking at the provider (required)

In Resend → Domains → `puzzle-collectors.com`, turn **off** click tracking and open tracking. Click tracking rewrites links and would break Magic Links. The functions also treat `EMAIL_OPEN_TRACKING` or `EMAIL_CLICK_TRACKING` set to anything but `false` as invalid configuration (`check-config` fails and every call logs `lpc_config_invalid`), but the provider setting must be off as well.

## 4. API keys (R03)

For **each** Firebase project (development, staging, production):

1. Resend → API Keys → Create API key.
   - Name: `lpc-<environment>-functions`
   - Permission: **Sending access**
   - Domain: `puzzle-collectors.com`
2. Copy the key once, straight into the secret prompt (nothing else):

   ```bash
   npx firebase functions:secrets:set RESEND_API_KEY --project <firebase-project-id>
   ```

3. Record in the access register: key name, environment, creation date and owner. Never record the value.

The functions check that the key starts with `re_`. Secrets are pinned to a version at deploy time, so **redeploy after any change** (section 5.3).

## 5. Firebase environment and deployment

Run these steps once per Firebase project.

### 5.0 Workstation setup (any computer)

Install Node.js 22 (pinned in `.nvmrc`), Java 21 or later (Firestore emulator tests only) and the Google Cloud CLI. Then, from a clone of the repository or an unzipped portable bundle (`npm run bundle`; see the package README):

```bash
cd packages/liberty-puzzle-club-functions
```

```bash
npm run setup
```

`npm run setup` checks the tools, does a clean install, and runs the typecheck, unit tests, emulator tests and build. Then sign in:

```bash
npx firebase login
```

```bash
gcloud auth login
```

```bash
gcloud auth application-default login
```

Secrets are never copied between computers. They stay in each project's Secret Manager, and a signed-in workstation reads them there.

### 5.1 Project prerequisites

- Blaze plan; Cloud Firestore (Native mode), Firebase Authentication and App Check enabled.
- APIs: Cloud Functions, Cloud Run, Cloud Build, Artifact Registry, Eventarc, Cloud Scheduler, Secret Manager, IAM Service Account Credentials.
- **Custom tokens.** `createCustomToken` signs through IAM. Grant the functions' runtime service account (by default `PROJECT_NUMBER-compute@developer.gserviceaccount.com`) the *Service Account Token Creator* role on itself:

  ```bash
  gcloud iam service-accounts add-iam-policy-binding PROJECT_NUMBER-compute@developer.gserviceaccount.com --member="serviceAccount:PROJECT_NUMBER-compute@developer.gserviceaccount.com" --role="roles/iam.serviceAccountTokenCreator" --project <firebase-project-id>
  ```

- **App Check.** Register the PWA (reCAPTCHA Enterprise) and later the iOS and Android shells (App Attest, Play Integrity). Every club callable enforces App Check.
- **Security Rules.** The `tenants/{TenantUUID}/lpc*` collections are server-only. Under deny-by-default rules, make sure no rule grants client access to any `lpc*` collection, and add a Rules test that proves it.
- **Indexes and TTL.** Merge `packages/liberty-puzzle-club-functions/firestore.indexes.json` into the project's `firestore.indexes.json`. It holds five composite indexes and TTL policies on `PurgeAfter` for `lpcAuthTokens`, `lpcRateLimits` and `lpcWebhookReceipts`. Deploy with `npx firebase deploy --only firestore:indexes`.

### 5.2 Configuration

Create the environment file from `.env.example`:

```bash
npm run setup -- --skip-emulator --project <firebase-project-id>
```

Fill in `APP_ENV`, `APP_BASE_URL` (the PWA origin) and `LPC_TENANT_UUID` (a new UUID per environment, for example from `node -e "console.log(crypto.randomUUID())"`; keep it stable, and reuse the existing value when moving to another computer). Then validate the file:

```bash
npm run check-config -- .env.<firebase-project-id>
```

`.env.<project>` files hold no secrets and may be committed once the values are approved. The check refuses a file that contains one.

### 5.3 Build, test and deploy

The Firestore emulator needs Java 21 or later. `npm run setup` has already run the full check; to run it again:

```bash
npm run check
```

```bash
npx firebase deploy --only functions:liberty-puzzle-club --project <firebase-project-id>
```

The deploy prompts for any missing parameter. It deploys 16 functions: 13 callables, the webhook, the outbox trigger and the retry sweeper.

### 5.4 Delivery webhook (R08)

1. Choose the endpoint URL:
   - Preferred: the guide's path on the app origin, `https://<APP_BASE_URL host>/api/webhooks/resend`, through a Firebase Hosting rewrite:

     ```json
     { "source": "/api/webhooks/resend", "function": { "functionId": "lpcResendWebhook", "region": "us-central1" } }
     ```

   - Until Hosting exists: the function URL that the deploy prints for `lpcResendWebhook`.
2. Resend → Webhooks → Add endpoint, with events `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.failed`, `email.suppressed` and `email.complained`. Do not enable open or click events.
3. Copy the endpoint's signing secret (`whsec_…`) into Secret Manager, then redeploy:

   ```bash
   npx firebase functions:secrets:set RESEND_WEBHOOK_SECRET --project <firebase-project-id>
   ```

   ```bash
   npx firebase deploy --only functions:liberty-puzzle-club --project <firebase-project-id>
   ```

4. Send any email (section 6). In Resend → Webhooks, deliveries should show HTTP 200, and the Admin diagnostics panel should show the webhook as `CONNECTED`.

Events from another environment or tenant on a shared Resend account are acknowledged and ignored, using the `app_env` and `tenant_uuid` tags.

## 6. First administrator and first test email

Every invitation needs an existing administrator, so the first one is created by an operator command. It runs on an operator workstation signed in as in section 5.0. It reads the API key from the project's Secret Manager with the operator's `gcloud` sign-in, holds it in memory only and never prints it. `RESEND_API_KEY`, if set in the environment, takes precedence.

```bash
npm run bootstrap-admin -- --project <firebase-project-id> --email <admin address> --name "<display name>"
```

The command:

- prints the target project, tenant, app URL and sender, then asks you to type the project id to confirm;
- refuses once any administrator is active;
- if run again for the same pending administrator, sends a fresh link and invalidates the old one (use this if the send failed or the invitation expired);
- never prints the invitation link or token.

Then:

1. The administrator opens the invitation, confirms, and lands in the Admin portal.
2. That email is the first production test email (R09). Check delivery in Resend → Emails, then the webhook status (section 5.4).
3. From the Admin portal, use **Resend Email Services → Send test email** (`lpcSendTestEmail`, at most 5 per hour).
4. In Gmail, open the message → *Show original*. Confirm **SPF: PASS**, **DKIM: PASS** (`d=puzzle-collectors.com`) and **DMARC: PASS**. Repeat for Outlook and Apple Mail.

## 7. Monitoring and alerts (R08)

The functions write structured logs with a `jsonPayload.event` field. Create log-based metrics and Cloud Monitoring alert policies for these events:

| Event | Meaning | Suggested alert |
|---|---|---|
| `lpc_email_failed` | A send failed permanently, failed on quota, or ran out of retries | Any occurrence |
| `lpc_webhook_rejected` | Webhook with a bad or stale signature | 5 or more in 15 minutes (probing or secret mismatch) |
| `lpc_webhook_failed` | Webhook could not be stored; Resend will retry | Any occurrence |
| `lpc_config_invalid` | Functions started with invalid configuration | Any occurrence |
| `lpc_admin_alert_failed`, `lpc_audit_append_failed`, `lpc_unhandled_error` | Internal failures | Any occurrence |

Example metric:

```bash
gcloud logging metrics create lpc_email_failed --project <firebase-project-id> --description="Liberty Puzzle Club email send failures" --log-filter='resource.type="cloud_run_revision" AND jsonPayload.event="lpc_email_failed"'
```

Administrators also receive an `ADMIN_ALERT` email for permanent and quota failures (at most once per template and error code per hour), and for each bounce, failure, suppression, complaint and invitation account conflict. Each cause alerts once.

## 8. PWA requirements (Application Development)

The functions assume the following in the club PWA:

- **`/auth/verify`** reads `#token=` from `location.hash` and immediately removes it with `history.replaceState`. It shows **Confirm sign-in**, and only that button calls `lpcRedeemLoginLink`. It then calls `signInWithCustomToken` and routes to the returned portal. `/auth/accept-invitation` works the same way with `lpcAcceptInvitation`.
- **`lpcRequestLoginLink`** is called with `httpsCallable(functions, "lpcRequestLoginLink", { limitedUseAppCheckTokens: true })`, because the function consumes App Check tokens.
- **Responses** for `/auth/*` send `Referrer-Policy: no-referrer` and a restrictive Content Security Policy.
- **Sessions** are re-checked with `lpcGetSession` on start. Security Rules for any club data the client reads must reject `request.auth.token.auth_time` older than 7 days.
- **No Resend secret** may be present in browser code, service workers or puzzle backups. The PWA never calls Resend.

## 9. Rotation, revocation and recovery

### 9.1 API key rotation (planned: every 90 days, or immediately if exposed)

1. Create a new sending-only key (section 4).
2. Run `npx firebase functions:secrets:set RESEND_API_KEY`, then redeploy the codebase.
3. Send a test email from the Admin portal and confirm `SENT`.
4. Delete the old key in Resend. If the key was exposed, delete it **first** and accept a short sending outage; notifications queue and retry, and members request new links.

### 9.2 Webhook secret rotation

Create a replacement endpoint (or rotate the secret, if Resend offers it for the endpoint). Store the new `whsec_…` with `npx firebase functions:secrets:set RESEND_WEBHOOK_SECRET`, redeploy, confirm deliveries return 200, then remove the old endpoint. While the two are out of step, Resend retries the rejected deliveries.

### 9.3 Webhook recovery and replay

The handler is idempotent (deduplicated on `svix-id`) and order-safe (status precedence), so replaying is always safe. After an outage, find failed deliveries in Resend → Webhooks → endpoint → deliveries and replay them. Resend signs each delivery attempt when it is sent, so a replay should pass the 5-minute tolerance. If replays are rejected as stale (`lpc_webhook_rejected` with reason `STALE`), check the server clock and raise it with Resend support.

### 9.4 Account recovery

Keep at least two Resend administrators with two-factor authentication, and an organization-owned login mailbox. Record the recovery owner in the access register. If the account is lost, create a new one: re-add and re-verify `puzzle-collectors.com`, then rotate both secrets as above.

## 10. Production acceptance (guide section 12)

| Criterion | Status |
|---|---|
| Sending domain successfully verified | **Done** (2026-12-06) |
| Restricted production API key securely provisioned | Pending (section 4) |
| PuzzleMaster sender and reply-to tested | Pending (sections 3.3, 6) |
| Admin Magic Link authentication successful | Pending; automated tests pass |
| Member Magic Link authentication successful | Pending; automated tests pass |
| Expired and reused tokens rejected | Automated tests pass; manual check pending |
| Role-based access independently verified | Pending (independent QA) |
| Member invitations successfully delivered | Pending |
| Sharing request notifications successfully delivered | Open (puzzle-sharing command) |
| Webhook signatures and duplicate handling tested | Automated tests pass; live check pending (section 5.4) |
| Failure monitoring and alerts operational | Pending (section 7) |
| Credential rotation and recovery documented | **Done** (section 9) |
| DevOps and Admin production approval received | Pending |

## 11. Outstanding decisions (guide section 14)

| Item | Status |
|---|---|
| Resend account ownership | Active; organization ownership to confirm |
| DNS hosting provider | **GoDaddy** |
| Sending domain verification | **Verified** (`puzzle-collectors.com`) |
| PuzzleMaster mailbox availability | Unverified |
| Resend subscription | Not recorded |
| Production application URL (`APP_BASE_URL`) | Not finalized; **blocks deployment** |
| Cloud backend and database | **Selected:** Firebase (Cloud Functions, Firestore, Authentication) per ADR-005 |
| Secrets management platform | **Selected:** Cloud Secret Manager through Firebase secret parameters |
| Firebase projects per environment | Not created |
| Club tenant UUIDs (`LPC_TENANT_UUID`) | To generate per environment |
| Member email addresses | Required; invited through the Admin portal after bootstrap |
| GenAI provider for sharing requests | Open (ADR-005 open item 1) |
| Production authentication implementation | Backend implemented; PWA pending |
