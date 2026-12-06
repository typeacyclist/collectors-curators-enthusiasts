# ADR-005: Resend Transactional Email and Magic Link Authentication for the Liberty Puzzle Club

- Status: Accepted
- Date: 2026-12-06
- Scope: CCE Liberty Puzzle Club module, release v3.0.0 (Admin and Member portals)
- Depends on: ADR-001, ADR-003
- Source: *CCE Liberty Puzzle Club — Resend DevOps Implementation Guide & Checklist* (v3.0.0 handoff), with the sending domain changed to `puzzle-collectors.com` on 2026-12-06

## Context

The Liberty Puzzle Club needs passwordless sign-in, member invitations, puzzle-sharing notifications and operational alerts. The implementation guide selects **Resend** as the transactional email provider and proposes a generic backend: application-generated Magic Link tokens, session cookies, REST endpoints under `/api/...`, and a signed delivery webhook.

CCE's accepted runtime is Firebase-native (ADR-001, ADR-003), and governance section 4.5 requires specialty sites to keep CCE's shared identity, privacy, security, tenant and governance model. The guide leaves the backend, database and secrets platform "not selected" (guide section 14); this ADR selects them by mapping the guide onto the accepted runtime.

`OPERATIONS-LAUNCH-READINESS.md` section 4 requires one designated transactional provider with SPF, DKIM and DMARC. This ADR records Resend as that provider **for the Liberty Puzzle Club module**. The Orchid Enthusiasts selection for `orchid-enthusiasts.com` remains open.

## Decision

### Provider and sender

| Item | Value |
|---|---|
| Provider | Resend (`https://api.resend.com/emails`, HTTPS) |
| Sending domain | `puzzle-collectors.com` (Resend domain `82fbb877-0a52-4dc6-a39a-7db59174a88a`, region us-east-1, DNS at GoDaddy; verified 2026-12-06) |
| From | `CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>` |
| Reply-To | `puzzlemaster@puzzle-collectors.com` (mailbox receipt still to be confirmed) |
| API key | Restricted, sending-only, scoped to `puzzle-collectors.com`; separate keys per environment |
| Tracking | Open and click tracking disabled; configuration refuses to load if either is enabled |

### Identity: Magic Links issue Firebase Authentication sessions

Resend only delivers email. The club application generates, stores and redeems tokens; Firebase Authentication remains the identity system.

1. **Request** (`lpcRequestLoginLink`): normalize the address; apply per-address and per-client rate limits; look up the member by a tenant-scoped email hash. Only `ACTIVE` members receive a link. The response is identical for every address and is padded to a minimum duration, so the endpoint cannot be used to discover members.
2. **Token**: 256 bits from the platform CSPRNG. Only its SHA-256 hash is stored (`lpcAuthTokens/{TokenHash}`) with the user, purpose, requested portal and a 15-minute expiry. The raw token exists only in the emailed link, inside the **URL fragment** (`/auth/verify#token=…`), so it never reaches server logs, CDNs or `Referer` headers.
3. **Scanner safety**: `GET /auth/verify` is a PWA page that shows **Confirm sign-in**; only that button calls `lpcRedeemLoginLink`. Link scanners that prefetch the URL do not run the page, and the fragment is not sent to any server.
4. **Redeem**: one Firestore transaction checks existence, purpose, expiry, revocation and prior use, and marks the token consumed (atomic single use). The member's status is re-checked, then a **Firebase custom token** is minted for the member's linked Firebase uid. The PWA exchanges it with `signInWithCustomToken`.
5. **Sessions**: Firebase Authentication session persistence. `SESSION_MAX_AGE_DAYS` (7) is enforced server-side from the ID token's `auth_time`. Sign-out everywhere revokes refresh tokens and sets `SessionsRevokedAt`, which trusted functions compare with `auth_time`. Firestore Security Rules for club data must apply the same `auth_time` bound.
6. **RBAC**: roles (`MEMBER`, plus `ADMIN` on top) and status are read from the server-side member record on every call. Custom-token claims carry only the tenant for routing and never authorize anything (AGENTS.md "Tenant authorization").

`AUTH_SESSION_SECRET` from the guide is not used: Firebase signs the sessions.

### Shared CCE identity on invitation acceptance

An invitation link proves control of the address. On acceptance:

- If a **verified** Firebase account already uses the address (for example an existing CCE account), the membership links to that uid.
- If an **unverified or disabled** account uses it, acceptance is refused and administrators are alerted. Whoever registered that account may not own the address (account pre-hijacking).
- Otherwise a passwordless Firebase account is created with `uid = UserUUID` and `emailVerified = true`.

### First administrator

Every invitation needs an ADMIN caller, so a new club tenant cannot invite anyone until it has an administrator. `npm run bootstrap-admin` is an operator command, never an endpoint. It runs with the operator's own Google credentials and the environment's validated `.env.<project>` file, and the API key is passed to that process only. It sends a normal `MEMBER_INVITATION` with roles `MEMBER` and `ADMIN`. It refuses once any administrator is active. Run again for the same pending administrator, it sends a fresh link and invalidates the old one. The audit event records `source: operator-bootstrap` with no actor.

### Endpoint mapping

The guide's proposed REST endpoints become callable functions: Firebase SDK transport, Firebase Authentication context, and **App Check enforced on every callable**. Login-link requests also consume App Check tokens (replay protection).

| Guide endpoint | Firebase function | Notes |
|---|---|---|
| `POST /api/auth/request-link` | `lpcRequestLoginLink` | App Check with replay protection; rate-limited; generic response |
| `GET /auth/verify` | PWA route | Confirmation page; reads the token from the fragment |
| `POST /api/auth/verify` | `lpcRedeemLoginLink` | Returns a custom token and the authorized portal |
| `GET /api/auth/session` | `lpcGetSession` | Roles and session expiry from the server-side record |
| `POST /api/auth/logout` | `lpcLogout` | `allDevices: true` revokes every session |
| `POST /api/admin/users/invite` | `lpcInviteMember` | ADMIN only |
| `POST /api/admin/users/reinvite` | `lpcReinviteMember` | Supersedes the pending invitation with a new token and expiry |
| `POST /api/admin/users/revoke` | `lpcRevokeMemberAccess` | `SUSPENDED` or `REVOKED`; ends sessions |
| (added) | `lpcCancelInvitation`, `lpcUpdateMemberRoles`, `lpcListMembers` | ADMIN only; last-admin protection |
| (added) | `lpcAcceptInvitation` | Invitee confirmation from `/auth/accept-invitation` |
| (added) | `lpcGetEmailDiagnostics`, `lpcSendTestEmail` | Admin View → Resend Email Services |
| `POST /api/webhooks/resend` | `lpcResendWebhook` (HTTPS) | Svix signature over the raw body; Hosting rewrite from the guide path |

### Email delivery paths

- **Secret-bearing** templates (`AUTH_MAGIC_LINK`, `MEMBER_INVITATION`) are rendered and sent inside the request, with up to three attempts on retryable provider errors. Their email record stores no template variables, so the raw token is never written to storage. If a function dies mid-send, the record's lease expires and the sweeper marks it failed. The member simply requests a new link.
- **Notifications** (`MEMBER_WELCOME`, sharing templates, `ADMIN_ALERT`) are written to the `lpcEmails` outbox with validated variables (never the address). A Firestore trigger sends them immediately; a 5-minute scheduled sweeper retries with backoff (1 min, 5 min, 15 min, 1 h, 4 h) and recovers expired leases. After six attempts the email is marked failed.
- Every send uses the record's `IdempotencyKey` (Resend `Idempotency-Key`, 24-hour window; all retries fall within it).
- Failures are classified as **RETRYABLE** (rate limit, 5xx, network), **PERMANENT** (validation, sender, credentials) or **QUOTA** (daily or monthly quota). Permanent and quota failures alert administrators, at most once per template, code and hour.
- Emails carry Resend tags `tenant_uuid`, `email_uuid`, `template` and `app_env`. The webhook ignores events tagged for another tenant or environment, so environments can share a Resend account safely.

### Delivery webhook

`lpcResendWebhook` verifies the Svix signature (HMAC-SHA256 over the raw body, 5-minute tolerance, rotation-friendly). It then, in one transaction, deduplicates on `svix-id` and advances the email's status by precedence (`SENT < DELIVERY_DELAYED < DELIVERED < BOUNCED = FAILED = SUPPRESSED < COMPLAINED`), so retries and out-of-order events are safe. Bounces, failures, suppressions and complaints are audited without the address and alert administrators. Storage errors return 500 so that Resend retries.

### Data model and tenancy

All records live under `tenants/{TenantUUID}/lpc*` for the configured club tenant (`LPC_TENANT_UUID`). Contracts are in `packages/contracts/schemas/liberty-puzzle-club.schema.json`. The collections are **server-only**: Security Rules must deny all client access, and only the trusted functions (Admin SDK) read or write them. TTL policies purge `PurgeAfter` on auth tokens (30 days after issue), rate-limit counters and webhook receipts. Audit events are append-only and never contain tokens, token hashes, raw addresses or IP addresses.

### Puzzle-sharing notifications

`queueSharingNotification` is a library function, not a public endpoint. The puzzle-sharing trusted command must call it **after** that command has authorized the actor against the sharing request, recorded the status and (for requests) received the member's confirmation of the reviewed message. Recipient addresses are resolved server-side and never returned to either member. Email ids derive from (request, event, recipient), so duplicate commands send one email.

## Deviations from the guide and open items

1. **OpenAI.** The guide lists OpenAI for AI-generated request text. CCE governance routes AI through Genkit and Vertex AI with `READ_ONLY`/`PROPOSE` permissions. The sharing flow's drafting step must either move to Genkit or receive a governance exception before v3.0.0. The email layer treats any drafted text as untrusted, escaped member content.
2. **Session cookies** are replaced by Firebase Authentication sessions with server-enforced maximum age and revocation (above).
3. **Domain verification diagnostics.** A sending-only key cannot read domain status from the Resend API. The Admin panel infers verification from delivery evidence and labels the reply-to mailbox check as manual.
4. **Puzzle data model** (ownership, sharing-request records, Guest View) is outside this ADR; R07 items that depend on it remain open.
5. **Role mapping** between club roles (`MEMBER`, `ADMIN`) and CCE tenant roles (`Owner`, `Editor`, `Viewer`) is to be decided with the puzzle data model.

## Consequences

- One identity system across CCE specialty sites, with passwordless club sign-in.
- No raw token is ever persisted or logged; replay, enumeration, scanner pre-fetch and duplicate-send risks are handled by design and covered by tests.
- Resend outages degrade gracefully: login requests still answer generically, and notifications queue and retry.
- A provider change is confined to `src/email/resend-transport.ts` and the webhook verifier.

## Validation

Implemented in `packages/liberty-puzzle-club-functions`:

- Unit tests (`npm test`): configuration contract, templates and escaping, Magic Link issue and redemption (expiry, reuse, concurrency, enumeration, rate limits), sessions and RBAC, invitations and last-admin protection, queue retry and recovery, sharing notifications, webhook signatures (cross-checked against the Standard Webhooks reference implementation), webhook dedupe and precedence, diagnostics, and JSON Schema conformance of every persisted record.
- Firestore Emulator tests (`npm run test:emulator`): transactional single-use redemption under concurrency, unique-email enforcement, tenant isolation, last-admin protection, lease claiming, webhook dedupe, rate limits, Timestamp storage and contract round-trip.
- Functions Emulator smoke test: all 16 functions load with parameterized configuration, App Check rejects unattested callable requests, and the webhook rejects unsigned requests.
- Operator commands: `check-config` validates an environment file with the same rules the functions apply, because the functions validate on first call rather than at deploy. Both operator commands refuse env files that contain secrets.
