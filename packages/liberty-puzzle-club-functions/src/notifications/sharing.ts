import { deterministicUUID } from "../domain/crypto.js";
import type { ServiceDeps } from "../domain/deps.js";
import { ClubError } from "../domain/errors.js";
import type { TemplateId } from "../domain/types.js";
import { EmailService } from "../email/email-service.js";

export const SHARING_EVENTS = ["REQUESTED", "ACCEPTED", "DEFERRED", "DECLINED", "HANDOFF_CONFIRMED"] as const;
export type SharingEvent = (typeof SHARING_EVENTS)[number];

const TEMPLATE_FOR: Record<SharingEvent, TemplateId> = {
  REQUESTED: "PUZZLE_REQUEST",
  ACCEPTED: "REQUEST_ACCEPTED",
  DEFERRED: "REQUEST_DEFERRED",
  DECLINED: "REQUEST_DECLINED",
  HANDOFF_CONFIRMED: "PUZZLE_HANDOFF",
};

export interface SharingNotification {
  requestUUID: string;
  event: SharingEvent;
  /** The member whose action produced the event (requester for REQUESTED, owner otherwise). */
  actorUserUUID: string;
  /** The other party. Resolved to an address on the server only. */
  recipientUserUUID: string;
  puzzleTitle: string;
  /** The member-reviewed note (for REQUESTED, the confirmed GenAI draft). Treated as untrusted text and escaped. */
  message?: string;
}

/**
 * Queues the email for a puzzle-sharing event (guide R07).
 *
 * This is a library function, deliberately not a public endpoint: it must be
 * called by the puzzle-sharing trusted command after that command has
 * authorized the actor against the sharing request, recorded the new status,
 * and (for REQUESTED) received the member's confirmation of the reviewed text.
 *
 * - Recipient addresses are resolved here and never returned to either member.
 * - The email id derives from (request, event, recipient), so a retried or
 *   duplicated command produces at most one email per event.
 */
export async function queueSharingNotification(deps: ServiceDeps, input: SharingNotification): Promise<{ emailUUID: string; created: boolean }> {
  if (!SHARING_EVENTS.includes(input.event)) throw new ClubError("invalid-argument", "EVENT_INVALID", "Unknown sharing event.");
  if (input.actorUserUUID === input.recipientUserUUID) {
    throw new ClubError("invalid-argument", "SELF_NOTIFICATION", "A sharing notification needs two different members.");
  }
  const [actor, recipient] = await Promise.all([deps.repo.getMember(input.actorUserUUID), deps.repo.getMember(input.recipientUserUUID)]);
  if (!actor || actor.Status !== "ACTIVE") throw new ClubError("permission-denied", "ACTOR_INACTIVE", "Only active members can share puzzles.");
  if (!recipient || recipient.Status !== "ACTIVE") {
    throw new ClubError("failed-precondition", "RECIPIENT_INACTIVE", "That member is not currently active in the club.");
  }

  const variables: Record<string, string> = {
    displayName: recipient.DisplayName,
    counterpartName: actor.DisplayName,
    puzzleTitle: input.puzzleTitle,
    requestUUID: input.requestUUID,
  };
  if (input.message) variables.message = input.message;

  return new EmailService(deps).enqueue({
    templateId: TEMPLATE_FOR[input.event],
    recipientUserUUID: recipient.UserUUID,
    variables,
    emailUUID: deterministicUUID("lpc-sharing", `${deps.repo.tenantUUID}:${input.requestUUID}:${input.event}:${recipient.UserUUID}`),
  });
}
