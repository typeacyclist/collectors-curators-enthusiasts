import type { IdentityProvider } from "../auth/identity.js";
import type { ClubConfig } from "../config.js";
import type { EmailTransport } from "../email/transport.js";
import type { ClubRepository } from "../store/repository.js";
import type { Clock } from "./clock.js";
import type { Logger } from "./logger.js";

export interface ServiceDeps {
  config: ClubConfig;
  repo: ClubRepository;
  transport: EmailTransport;
  identity: IdentityProvider;
  clock: Clock;
  logger: Logger;
  sleep: (ms: number) => Promise<void>;
}

export const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
