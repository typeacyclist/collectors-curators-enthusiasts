/**
 * Validates a Firebase `.env.<project>` file before deployment:
 *
 *   npm run check-config -- .env.<project>
 *
 * The functions validate configuration on their first call, not at deploy
 * time, so run this before every deploy. It reads no secrets.
 */
import { ConfigError, formatFromHeader } from "../config.js";
import { EnvFileError, loadEnvFileConfig } from "./env-file.js";

const path = process.argv[2];
if (!path) {
  console.error("Usage: npm run check-config -- .env.<firebase-project-id>");
  process.exit(1);
}
try {
  const config = loadEnvFileConfig(path);
  console.log(
    [
      `${path}: valid`,
      `  Environment        ${config.appEnv}`,
      `  App URL            ${config.appBaseUrl}`,
      `  Club tenant        ${config.tenantUUID}`,
      `  Sender             ${formatFromHeader(config.email)}`,
      `  Reply-To           ${config.email.replyTo}`,
      `  Magic Link TTL     ${config.magicLinkTtlMinutes} minutes`,
      `  Invitation TTL     ${config.invitationTtlDays} days`,
      `  Session max age    ${config.sessionMaxAgeDays} days`,
      "  Tracking           open and click tracking off",
    ].join("\n"),
  );
} catch (error) {
  if (error instanceof ConfigError) console.error(`${path}: invalid\n  - ${error.problems.join("\n  - ")}`);
  else if (error instanceof EnvFileError) console.error(error.message);
  else throw error;
  process.exit(1);
}
