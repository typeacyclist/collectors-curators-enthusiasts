import { formatFromHeader } from "../config.js";
import { audit } from "../domain/audit.js";
import { deterministicUUID, newUUID } from "../domain/crypto.js";
import type { ServiceDeps } from "../domain/deps.js";
import type { ClubMember, EmailRecord, EmailStatus, TemplateId } from "../domain/types.js";
import { isSecretTemplate, renderEmail, TemplateError, validateTemplateVariables, type RenderContext } from "./templates.js";
import type { TransportResult } from "./transport.js";

/** Backoff between in-request attempts for Magic Link and invitation emails. */
const IMMEDIATE_BACKOFF_MS = [300, 1200, 2500];
/** Backoff before queued attempt n+1, indexed by attempts already made. All within Resend's 24-hour idempotency window. */
const QUEUED_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];
const SEND_LEASE_MS = 2 * 60_000;
const ADMIN_ALERT_NAMESPACE = "lpc-admin-alert";

export interface SendOutcome {
  emailUUID: string;
  status: "SENT" | "FAILED";
  errorCode: string | null;
}

/**
 * Reusable Resend email service (guide R04).
 *
 * Two delivery paths:
 * - `sendNow` for secret-bearing emails (Magic Links, invitations). The email
 *   is rendered and sent inside the request with bounded retries; its record
 *   stores no template variables, so the raw token is never persisted.
 * - `enqueue` + `deliverQueued` for notifications. Variables are validated and
 *   stored; a Firestore trigger sends immediately and a scheduled sweeper
 *   retries with backoff.
 *
 * Every send carries the record's `IdempotencyKey`, so a retry after an
 * ambiguous failure cannot produce a duplicate email.
 */
export class EmailService {
  constructor(private readonly deps: ServiceDeps) {}

  renderContext(): RenderContext {
    const { config } = this.deps;
    return {
      appBaseUrl: config.appBaseUrl,
      magicLinkTtlMinutes: config.magicLinkTtlMinutes,
      invitationTtlDays: config.invitationTtlDays,
    };
  }

  async sendNow(params: { templateId: TemplateId; recipient: ClubMember; variables: Record<string, string>; emailUUID?: string }): Promise<SendOutcome> {
    const { repo, clock, config, logger } = this.deps;
    const emailUUID = params.emailUUID ?? newUUID();
    const rendered = renderEmail(params.templateId, params.variables, this.renderContext());
    const now = clock.now();
    const record = this.newRecord({
      emailUUID,
      templateId: params.templateId,
      recipientUserUUID: params.recipient.UserUUID,
      status: "SENDING",
      templateData: null,
      now,
    });
    // A lease lets the sweeper close out this record if the function dies mid-send.
    record.LeaseUntil = new Date(now.getTime() + SEND_LEASE_MS).toISOString();
    await repo.createEmail(record);

    let result: TransportResult = { ok: false, code: "not_attempted", statusCode: null, disposition: "PERMANENT" };
    let attempts = 0;
    while (attempts < config.maxImmediateSendAttempts) {
      attempts += 1;
      result = await this.deps.transport.send(
        {
          from: formatFromHeader(config.email),
          replyTo: config.email.replyTo,
          to: params.recipient.Email,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          tenantUUID: repo.tenantUUID,
          appEnv: config.appEnv,
          emailUUID,
          templateId: params.templateId,
        },
        record.IdempotencyKey,
      );
      if (result.ok || result.disposition !== "RETRYABLE" || attempts >= config.maxImmediateSendAttempts) break;
      await this.deps.sleep(IMMEDIATE_BACKOFF_MS[attempts - 1] ?? 2500);
    }

    const at = clock.now().toISOString();
    if (result.ok) {
      await repo.updateEmail(emailUUID, {
        Status: "SENT",
        ResendEmailId: result.providerId,
        Attempts: attempts,
        SentAt: at,
        LeaseUntil: null,
        LastErrorCode: null,
        UpdatedAt: at,
      });
      await repo.touchSettings({ LastSuccessfulSendAt: at, UpdatedAt: at });
      logger.info("lpc_email_sent", { emailUUID, templateId: params.templateId, attempts });
      return { emailUUID, status: "SENT", errorCode: null };
    }

    await repo.updateEmail(emailUUID, { Status: "FAILED", Attempts: attempts, LeaseUntil: null, LastErrorCode: result.code, UpdatedAt: at });
    await this.recordFailure(emailUUID, params.templateId, params.recipient.UserUUID, result.code, result.disposition);
    return { emailUUID, status: "FAILED", errorCode: result.code };
  }

  /** Queues a non-secret notification. A repeated `emailUUID` is a no-op, which makes callers idempotent. */
  async enqueue(params: {
    templateId: TemplateId;
    recipientUserUUID: string;
    variables: Record<string, string>;
    emailUUID?: string;
  }): Promise<{ emailUUID: string; created: boolean }> {
    if (isSecretTemplate(params.templateId)) {
      throw new TemplateError(`${params.templateId} carries a secret link and cannot be queued`);
    }
    const templateData = validateTemplateVariables(params.templateId, params.variables, this.renderContext());
    const emailUUID = params.emailUUID ?? newUUID();
    const record = this.newRecord({
      emailUUID,
      templateId: params.templateId,
      recipientUserUUID: params.recipientUserUUID,
      status: "QUEUED",
      templateData,
      now: this.deps.clock.now(),
    });
    const created = (await this.deps.repo.createEmail(record)) === "CREATED";
    return { emailUUID, created };
  }

  /** Sends one queued or retry-due email if it can be leased. Safe to call concurrently. */
  async deliverQueued(emailUUID: string): Promise<EmailStatus | null> {
    const { repo, clock, config, logger } = this.deps;
    const now = clock.now();
    const claimed = await repo.claimEmailForSend(emailUUID, now.toISOString(), new Date(now.getTime() + SEND_LEASE_MS).toISOString());
    if (!claimed) return null;

    const fail = async (code: string, disposition: "PERMANENT" | "QUOTA" | "RETRYABLE"): Promise<EmailStatus> => {
      const at = clock.now().toISOString();
      await repo.updateEmail(emailUUID, { Status: "FAILED", LeaseUntil: null, LastErrorCode: code, UpdatedAt: at });
      await this.recordFailure(emailUUID, claimed.TemplateId, claimed.RecipientUserUUID, code, disposition);
      return "FAILED";
    };

    if (claimed.TemplateData === null) {
      // A secret-bearing send was interrupted; its token is gone, so the user must request a new link.
      return fail("interrupted_secret_send", "PERMANENT");
    }

    const recipient = await repo.getMember(claimed.RecipientUserUUID);
    const eligible =
      recipient !== null && recipient.Status === "ACTIVE" && (claimed.TemplateId !== "ADMIN_ALERT" || recipient.Roles.includes("ADMIN"));
    if (!recipient || !eligible) return fail("recipient_ineligible", "PERMANENT");

    let rendered;
    try {
      rendered = renderEmail(claimed.TemplateId, claimed.TemplateData, this.renderContext());
    } catch {
      return fail("template_invalid", "PERMANENT");
    }

    const result = await this.deps.transport.send(
      {
        from: formatFromHeader(config.email),
        replyTo: config.email.replyTo,
        to: recipient.Email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        tenantUUID: repo.tenantUUID,
        appEnv: config.appEnv,
        emailUUID,
        templateId: claimed.TemplateId,
      },
      claimed.IdempotencyKey,
    );

    const at = clock.now().toISOString();
    if (result.ok) {
      await repo.updateEmail(emailUUID, {
        Status: "SENT",
        ResendEmailId: result.providerId,
        SentAt: at,
        LeaseUntil: null,
        NextAttemptAt: null,
        LastErrorCode: null,
        UpdatedAt: at,
      });
      await repo.touchSettings({ LastSuccessfulSendAt: at, UpdatedAt: at });
      logger.info("lpc_email_sent", { emailUUID, templateId: claimed.TemplateId, attempts: claimed.Attempts });
      return "SENT";
    }

    if (result.disposition === "RETRYABLE" && claimed.Attempts < config.maxQueuedSendAttempts) {
      const delay = QUEUED_BACKOFF_MS[claimed.Attempts - 1] ?? QUEUED_BACKOFF_MS[QUEUED_BACKOFF_MS.length - 1]!;
      await repo.updateEmail(emailUUID, {
        Status: "RETRY_SCHEDULED",
        NextAttemptAt: new Date(clock.now().getTime() + delay).toISOString(),
        LeaseUntil: null,
        LastErrorCode: result.code,
        UpdatedAt: at,
      });
      logger.warn("lpc_email_retry_scheduled", { emailUUID, templateId: claimed.TemplateId, attempts: claimed.Attempts, code: result.code });
      return "RETRY_SCHEDULED";
    }
    return fail(result.code, result.disposition);
  }

  /** Processes due queue entries with bounded, sequential work per invocation. */
  async deliverDue(limit = 25): Promise<Partial<Record<EmailStatus, number>>> {
    const ids = await this.deps.repo.listDueEmailIds(this.deps.clock.now().toISOString(), limit);
    const tally: Partial<Record<EmailStatus, number>> = {};
    for (const id of ids) {
      const status = await this.deliverQueued(id);
      if (status) tally[status] = (tally[status] ?? 0) + 1;
    }
    return tally;
  }

  /**
   * Queues an ADMIN_ALERT to every active administrator. `dedupeKey` makes the
   * alert idempotent: the same condition never alerts the same admin twice.
   */
  async alertAdmins(summary: string, dedupeKey: string): Promise<number> {
    const admins = await this.deps.repo.listActiveAdmins();
    let queued = 0;
    for (const admin of admins) {
      const { created } = await this.enqueue({
        templateId: "ADMIN_ALERT",
        recipientUserUUID: admin.UserUUID,
        variables: { displayName: admin.DisplayName, alertSummary: summary },
        emailUUID: deterministicUUID(ADMIN_ALERT_NAMESPACE, `${this.deps.repo.tenantUUID}:${dedupeKey}:${admin.UserUUID}`),
      });
      if (created) queued += 1;
    }
    return queued;
  }

  private async recordFailure(
    emailUUID: string,
    templateId: TemplateId,
    recipientUserUUID: string,
    code: string,
    disposition: "PERMANENT" | "QUOTA" | "RETRYABLE",
  ): Promise<void> {
    this.deps.logger.error("lpc_email_failed", { emailUUID, templateId, code, disposition });
    await audit(this.deps, "EMAIL_SEND_FAILED", { subject: recipientUserUUID, reason: code, detail: { emailUUID, templateId, disposition } });
    if (templateId === "ADMIN_ALERT") return; // never alert about alerts
    // One alert per template, provider code and hour keeps an outage from flooding administrators.
    const hourBucket = this.deps.clock.now().toISOString().slice(0, 13);
    try {
      await this.alertAdmins(
        `${templateId} emails are failing (provider code: ${code}). First failed reference this hour: ${emailUUID}.`,
        `email-failed:${templateId}:${code}:${hourBucket}`,
      );
    } catch {
      this.deps.logger.error("lpc_admin_alert_failed", { emailUUID });
    }
  }

  private newRecord(input: {
    emailUUID: string;
    templateId: TemplateId;
    recipientUserUUID: string;
    status: EmailStatus;
    templateData: Record<string, string> | null;
    now: Date;
  }): EmailRecord {
    const at = input.now.toISOString();
    return {
      EmailUUID: input.emailUUID,
      TenantUUID: this.deps.repo.tenantUUID,
      TemplateId: input.templateId,
      RecipientUserUUID: input.recipientUserUUID,
      Status: input.status,
      TemplateData: input.templateData,
      IdempotencyKey: `lpc-email-${input.emailUUID}`,
      ResendEmailId: null,
      Attempts: 0,
      NextAttemptAt: input.status === "QUEUED" ? at : null,
      LeaseUntil: null,
      LastErrorCode: null,
      LastEventType: null,
      LastEventAt: null,
      SentAt: null,
      DeliveredAt: null,
      CreatedAt: at,
      UpdatedAt: at,
    };
  }
}
