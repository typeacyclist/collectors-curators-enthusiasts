import type { IdentityProvider, IdentityUser } from "../src/auth/identity.js";
import type { CallerAuth } from "../src/auth/session.js";
import { parseConfig, type ClubConfig } from "../src/config.js";
import { hashEmail } from "../src/domain/crypto.js";
import type { ServiceDeps } from "../src/domain/deps.js";
import type { LogFields, Logger } from "../src/domain/logger.js";
import type { ClubMember, ClubRole } from "../src/domain/types.js";
import type { EmailTransport, OutboundEmail, TransportResult } from "../src/email/transport.js";
import { MemoryClubRepository } from "../src/store/memory-repository.js";

export const TENANT = "6f1c2a52-8d0e-4c47-9a3e-1b2c3d4e5f60";
export const BASE_URL = "https://club.puzzle-collectors.com";
export const T0 = new Date("2026-12-06T15:00:00.000Z");

export class FakeClock {
  current: Date;
  constructor(start = T0) {
    this.current = new Date(start);
  }
  now(): Date {
    return new Date(this.current);
  }
  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }
  advanceDays(days: number): void {
    this.advanceMinutes(days * 1440);
  }
}

export class FakeTransport implements EmailTransport {
  readonly sent: Array<{ email: OutboundEmail; idempotencyKey: string }> = [];
  readonly attempts: Array<{ email: OutboundEmail; idempotencyKey: string }> = [];
  /** Results returned for the next attempts, in order; defaults to success. */
  script: TransportResult[] = [];
  private counter = 0;

  async send(email: OutboundEmail, idempotencyKey: string): Promise<TransportResult> {
    this.attempts.push({ email, idempotencyKey });
    const next = this.script.shift();
    if (next && !next.ok) return next;
    const result: TransportResult = next ?? { ok: true, providerId: `re_email_${++this.counter}` };
    this.sent.push({ email, idempotencyKey });
    return result;
  }

  lastTo(address: string): OutboundEmail | undefined {
    return [...this.sent].reverse().find((s) => s.email.to === address)?.email;
  }
}

export class FakeIdentity implements IdentityProvider {
  readonly users = new Map<string, IdentityUser & { email: string; displayName?: string }>();
  readonly revoked: string[] = [];
  readonly customTokens: Array<{ uid: string; claims: Record<string, string> }> = [];

  async findUserByEmail(email: string) {
    const u = [...this.users.values()].find((x) => x.email === email);
    return u ? { uid: u.uid, emailVerified: u.emailVerified, disabled: u.disabled } : null;
  }
  async createUser(input: { uid: string; email: string; displayName: string }) {
    if (this.users.has(input.uid) || [...this.users.values()].some((u) => u.email === input.email)) throw new Error("auth/uid-already-exists");
    this.users.set(input.uid, { uid: input.uid, email: input.email, emailVerified: true, disabled: false, displayName: input.displayName });
  }
  async createCustomToken(uid: string, claims: Record<string, string>) {
    this.customTokens.push({ uid, claims });
    return `custom-token-for-${uid}`;
  }
  async revokeRefreshTokens(uid: string) {
    this.revoked.push(uid);
  }
}

export class RecordingLogger implements Logger {
  readonly entries: Array<{ level: string; event: string; fields?: LogFields }> = [];
  info(event: string, fields?: LogFields) {
    this.entries.push({ level: "info", event, fields });
  }
  warn(event: string, fields?: LogFields) {
    this.entries.push({ level: "warn", event, fields });
  }
  error(event: string, fields?: LogFields) {
    this.entries.push({ level: "error", event, fields });
  }
}

export function testConfig(overrides: Record<string, string> = {}): ClubConfig {
  return parseConfig({ APP_ENV: "staging", APP_BASE_URL: BASE_URL, LPC_TENANT_UUID: TENANT, ...overrides });
}

export interface Harness {
  deps: ServiceDeps;
  repo: MemoryClubRepository;
  transport: FakeTransport;
  identity: FakeIdentity;
  clock: FakeClock;
  logger: RecordingLogger;
  sleeps: number[];
}

export function harness(): Harness {
  const repo = new MemoryClubRepository(TENANT);
  const transport = new FakeTransport();
  const identity = new FakeIdentity();
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const sleeps: number[] = [];
  const deps: ServiceDeps = {
    config: testConfig(),
    repo,
    transport,
    identity,
    clock,
    logger,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { deps, repo, transport, identity, clock, logger, sleeps };
}

let seq = 0;
/** Seeds an ACTIVE member with a linked Firebase account; returns the member and its caller auth. */
export function seedActiveMember(
  h: Harness,
  input: { email: string; name?: string; roles?: ClubRole[]; authTime?: Date },
): { member: ClubMember; auth: CallerAuth } {
  seq += 1;
  const userUUID = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  const at = h.clock.now().toISOString();
  const email = input.email.toLowerCase();
  const member: ClubMember = {
    UserUUID: userUUID,
    TenantUUID: TENANT,
    Email: email,
    EmailHash: hashEmail(TENANT, email),
    DisplayName: input.name ?? "Jo",
    Roles: input.roles ?? ["MEMBER"],
    Status: "ACTIVE",
    AuthUID: `firebase-${userUUID}`,
    EmailVerifiedAt: at,
    LastSignInAt: null,
    SessionsRevokedAt: null,
    InvitedByUserUUID: null,
    Version: 1,
    CreatedAt: at,
    UpdatedAt: at,
  };
  h.repo.seedMember(member);
  h.identity.users.set(member.AuthUID as string, { uid: member.AuthUID as string, email, emailVerified: true, disabled: false });
  const authTime = Math.floor((input.authTime ?? h.clock.now()).getTime() / 1000);
  return { member, auth: { uid: member.AuthUID as string, authTime } };
}

export function tokenFromUrlIn(text: string): string {
  const match = /#token=([A-Za-z0-9_-]{43})/.exec(text);
  if (!match) throw new Error("no token link in email");
  return match[1] as string;
}

/** Everything persisted by the memory repository, serialized, for leak checks. */
export function persistedText(repo: MemoryClubRepository): string {
  return JSON.stringify({
    members: [...repo.members.values()],
    invitations: [...repo.invitations.values()],
    tokens: [...repo.tokens.values()],
    emails: [...repo.emails.values()],
    receipts: [...repo.receipts.values()],
    audit: repo.auditLog,
    settings: repo.settings,
  });
}
