import { newUUID } from "./crypto.js";
import type { ServiceDeps } from "./deps.js";
import type { AuditEvent, AuditEventType } from "./types.js";

export interface AuditInput {
  actor?: string | null;
  subject?: string | null;
  emailHash?: string | null;
  reason?: string | null;
  detail?: AuditEvent["Detail"];
}

/** Appends an audit event. Audit failures are logged but never block the user-facing outcome. */
export async function audit(deps: Pick<ServiceDeps, "repo" | "clock" | "logger">, type: AuditEventType, input: AuditInput = {}): Promise<void> {
  const event: AuditEvent = {
    AuditEventUUID: newUUID(),
    TenantUUID: deps.repo.tenantUUID,
    Type: type,
    ActorUserUUID: input.actor ?? null,
    SubjectUserUUID: input.subject ?? null,
    EmailHash: input.emailHash ?? null,
    Reason: input.reason ?? null,
    Detail: input.detail ?? null,
    OccurredAt: deps.clock.now().toISOString(),
  };
  try {
    await deps.repo.appendAudit(event);
  } catch {
    deps.logger.error("lpc_audit_append_failed", { type });
  }
}
