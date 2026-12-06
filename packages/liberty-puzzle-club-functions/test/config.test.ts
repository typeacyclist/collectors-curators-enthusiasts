import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, formatFromHeader, parseConfig } from "../src/config.js";
import { EnvFileError, loadEnvFileConfig } from "../src/ops/env-file.js";
import { BASE_URL, TENANT } from "./harness.js";

const base = { APP_ENV: "production", APP_BASE_URL: BASE_URL, LPC_TENANT_UUID: TENANT };

describe("configuration contract (guide section 6)", () => {
  it("applies the guide's defaults on the puzzle-collectors.com sending domain", () => {
    const config = parseConfig(base);
    expect(formatFromHeader(config.email)).toBe("CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>");
    expect(config.email.replyTo).toBe("puzzlemaster@puzzle-collectors.com");
    expect(config.magicLinkTtlMinutes).toBe(15);
    expect(config.invitationTtlDays).toBe(7);
    expect(config.sessionMaxAgeDays).toBe(7);
    expect(config.email.openTracking).toBe(false);
    expect(config.email.clickTracking).toBe(false);
  });

  it("refuses link or open tracking because tracking rewrites Magic Links", () => {
    expect(() => parseConfig({ ...base, EMAIL_CLICK_TRACKING: "true" })).toThrow(/EMAIL_CLICK_TRACKING must be false/);
    expect(() => parseConfig({ ...base, EMAIL_OPEN_TRACKING: "true" })).toThrow(/EMAIL_OPEN_TRACKING must be false/);
  });

  it("requires an https origin outside local development", () => {
    expect(() => parseConfig({ ...base, APP_BASE_URL: "http://club.puzzle-collectors.com" })).toThrow(/https/);
    expect(() => parseConfig({ ...base, APP_BASE_URL: `${BASE_URL}/portal` })).toThrow(/origin only/);
    expect(parseConfig({ ...base, APP_ENV: "development", APP_BASE_URL: "http://localhost:5173" }).appBaseUrl).toBe("http://localhost:5173");
  });

  it("reports every problem at once", () => {
    try {
      parseConfig({ APP_ENV: "prod", MAGIC_LINK_TTL_MINUTES: "120", EMAIL_FROM_NAME: "Evil <x@y.z>" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      expect(problems).toMatch(/APP_ENV/);
      expect(problems).toMatch(/APP_BASE_URL/);
      expect(problems).toMatch(/LPC_TENANT_UUID/);
      expect(problems).toMatch(/MAGIC_LINK_TTL_MINUTES/);
      expect(problems).toMatch(/EMAIL_FROM_NAME/);
    }
  });
});

describe(".env files (check-config and bootstrap-admin)", () => {
  const example = readFileSync(fileURLToPath(new URL("../.env.example", import.meta.url)), "utf8");
  const write = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), "lpc-env-"));
    const path = join(dir, ".env.test-project");
    writeFileSync(path, content);
    return path;
  };

  it("ships .env.example with blank required values, so an unedited copy fails validation", () => {
    const problems = (() => {
      try {
        loadEnvFileConfig(write(example));
        return [];
      } catch (error) {
        return (error as ConfigError).problems;
      }
    })();
    expect(problems.join("\n")).toContain("APP_BASE_URL");
    expect(problems.join("\n")).toContain("LPC_TENANT_UUID");
    expect(problems).toHaveLength(2);
  });

  it("accepts the example once the two required values are filled, keeping the guide's defaults", () => {
    const filled = example
      .replace(/^APP_BASE_URL=\r?$/m, "APP_BASE_URL=https://club.puzzle-collectors.com")
      .replace(/^LPC_TENANT_UUID=\r?$/m, `LPC_TENANT_UUID=${TENANT}`);
    const config = loadEnvFileConfig(write(filled));
    expect(config).toMatchObject({ appEnv: "production", magicLinkTtlMinutes: 15, invitationTtlDays: 7, sessionMaxAgeDays: 7 });
    expect(formatFromHeader(config.email)).toBe("CCE Liberty Puzzle Club <puzzlemaster@puzzle-collectors.com>");
  });

  it("refuses a file that contains a secret, and a missing file", () => {
    expect(() => loadEnvFileConfig(write(`${example}\nRESEND_API_KEY=re_x\n`))).toThrow(EnvFileError);
    expect(() => loadEnvFileConfig(write(`${example}\nRESEND_WEBHOOK_SECRET=whsec_x\n`))).toThrow(/Secret Manager/);
    expect(() => loadEnvFileConfig(join(tmpdir(), "does-not-exist", ".env.x"))).toThrow(EnvFileError);
  });
});
