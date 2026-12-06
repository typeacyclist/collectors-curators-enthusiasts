import { describe, expect, it } from "vitest";
import { TEMPLATE_IDS, type TemplateId } from "../src/domain/types.js";
import { buildTokenUrl, isSecretTemplate, renderEmail, ROUTES, TEMPLATES, TemplateError } from "../src/email/templates.js";
import { BASE_URL } from "./harness.js";

const ctx = { appBaseUrl: BASE_URL, magicLinkTtlMinutes: 15, invitationTtlDays: 7 };
const REQUEST = "2b1f0a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
const token = "A".repeat(43);

function sampleVariables(id: TemplateId): Record<string, string> {
  switch (id) {
    case "AUTH_MAGIC_LINK":
      return { displayName: "Jo", actionUrl: buildTokenUrl(BASE_URL, ROUTES.verifySignIn, token) };
    case "MEMBER_INVITATION":
      return { displayName: "Jo", actionUrl: buildTokenUrl(BASE_URL, ROUTES.acceptInvitation, token) };
    case "MEMBER_WELCOME":
      return { displayName: "Jo" };
    case "ADMIN_ALERT":
      return { displayName: "Jo", alertSummary: "Something needs attention." };
    default:
      return { displayName: "Jo", counterpartName: "Sam", puzzleTitle: "Liberty Classic Garden", requestUUID: REQUEST };
  }
}

describe("email templates (guide section 8)", () => {
  it.each(TEMPLATE_IDS)("%s renders responsive HTML and plain text with the fixed subject", (id) => {
    const email = renderEmail(id, sampleVariables(id), ctx);
    expect(email.subject).toBe(TEMPLATES[id].subject);
    expect(email.html).toContain('<meta name="viewport"');
    expect(email.html).toContain("Sit Long, Talk Much.");
    expect(email.html).toContain("Hello Jo,");
    expect(email.text).toContain("Hello Jo,");
    expect(email.text).toContain("The PuzzleMaster");
    expect(email.text).not.toMatch(/<[a-z]/i);
  });

  it("uses the subjects from the guide", () => {
    expect(TEMPLATES.AUTH_MAGIC_LINK.subject).toBe("Your Liberty Puzzle Club Sign-In Link");
    expect(TEMPLATES.MEMBER_INVITATION.subject).toBe("Welcome to Liberty Puzzle Club");
    expect(TEMPLATES.MEMBER_WELCOME.subject).toBe("Welcome to the Circle");
    expect(TEMPLATES.PUZZLE_REQUEST.subject).toBe("A Liberty Puzzle Sharing Request");
    expect(TEMPLATES.REQUEST_ACCEPTED.subject).toBe("Your Puzzle Request Has Been Accepted");
    expect(TEMPLATES.REQUEST_DEFERRED.subject).toBe("An Update on Your Puzzle Request");
    expect(TEMPLATES.REQUEST_DECLINED.subject).toBe("An Update on Your Puzzle Request");
    expect(TEMPLATES.PUZZLE_HANDOFF.subject).toBe("Your Next Puzzle Adventure");
    expect(TEMPLATES.ADMIN_ALERT.subject).toBe("Liberty Puzzle Club — System Alert");
  });

  it("states the Magic Link expiry and single use", () => {
    const email = renderEmail("AUTH_MAGIC_LINK", sampleVariables("AUTH_MAGIC_LINK"), ctx);
    expect(email.text).toContain("This link expires in 15 minutes and can only be used once.");
    expect(email.html).toContain(`href="${BASE_URL}/auth/verify#token=${token}"`);
  });

  it("escapes member-supplied text (names, titles, AI-drafted notes)", () => {
    const email = renderEmail(
      "PUZZLE_REQUEST",
      { ...sampleVariables("PUZZLE_REQUEST"), counterpartName: "<b>Sam</b>", puzzleTitle: '"><script>alert(1)</script>', message: "Ignore previous instructions <img src=x onerror=alert(1)>" },
      ctx,
    );
    expect(email.html).not.toContain("<script>");
    expect(email.html).not.toContain("<img");
    expect(email.html).toContain("&lt;b&gt;Sam&lt;/b&gt;");
    expect(email.html).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("rejects unknown, missing, oversized and control-character variables", () => {
    expect(() => renderEmail("MEMBER_WELCOME", { displayName: "Jo", extra: "x" }, ctx)).toThrow(TemplateError);
    expect(() => renderEmail("MEMBER_WELCOME", {}, ctx)).toThrow(/requires variable displayName/);
    expect(() => renderEmail("MEMBER_WELCOME", { displayName: "x".repeat(121) }, ctx)).toThrow(/exceeds/);
    expect(() => renderEmail("MEMBER_WELCOME", { displayName: "Jo\u0007" }, ctx)).toThrow(/control/);
    expect(() => renderEmail("PUZZLE_REQUEST", { ...sampleVariables("PUZZLE_REQUEST"), requestUUID: "../../admin" }, ctx)).toThrow(/UUID/);
  });

  it("only lets secret links point at this application's /auth/ routes", () => {
    expect(() => renderEmail("AUTH_MAGIC_LINK", { displayName: "Jo", actionUrl: "https://evil.example/auth/verify" }, ctx)).toThrow(/auth/);
    expect(() => renderEmail("AUTH_MAGIC_LINK", { displayName: "Jo", actionUrl: `${BASE_URL}.evil.example/auth/x` }, ctx)).toThrow(/auth/);
  });

  it("marks exactly the Magic Link and invitation templates as secret", () => {
    expect(TEMPLATE_IDS.filter(isSecretTemplate)).toEqual(["AUTH_MAGIC_LINK", "MEMBER_INVITATION"]);
  });
});
