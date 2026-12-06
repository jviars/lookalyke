/**
 * Discord, checked against Discord's own OpenAPI description of the v10 HTTP API (github.com/discord/discord-api-spec,
 * MIT; "Preview" in its title), pinned to one commit. The fake answers under /api/v10, /api/v9 and /api; the
 * description's paths are relative to https://discord.com/api/v10. The OAuth2 token endpoints aren't in the description
 * and are checked by hand below; the authorization page and attachment downloads (a CDN host on Discord) aren't API
 * routes, and discord.test.ts covers them.
 */
import type { AppConformance, Issue, ResponseSeen } from "../types.js";

// "Nelly (automation bot)", 2026-11-24.
const DISCORD_SHA = "654230017d4f5ee3e6a59a769ffc40cf61001e3f";

export const discordSpec = {
  name: "discord",
  url: `https://raw.githubusercontent.com/discord/discord-api-spec/${DISCORD_SHA}/specs/openapi.json`,
  version: `10 (${DISCORD_SHA.slice(0, 12)})`,
  license: "MIT",
};

/**
 * The OAuth2 token and revocation endpoints aren't in the description; they are checked against topics/oauth2 and
 * RFC 6749: an access token response has access_token, token_type "Bearer", expires_in and scope (refresh_token for the
 * code and refresh grants), an error has a string `error`, and revocation answers 200.
 */
function checkOAuth(e: ResponseSeen): Issue[] | null {
  const m = /^\/api(?:\/v(?:9|10))?\/oauth2\/token(\/revoke)?$/.exec(e.path.split("?")[0]!);
  if (!m) return null;
  let v: any;
  try {
    v = JSON.parse(e.resBody ?? "");
  } catch {
    return [{ where: "", message: "must be JSON" }];
  }
  const issues: Issue[] = [];
  if (e.status >= 400) {
    if (typeof v?.error !== "string") issues.push({ where: "/error", message: "an OAuth2 error must have a string error" });
    return issues;
  }
  if (m[1]) return e.status === 200 ? [] : [{ where: "", message: `revocation answers 200 (got ${e.status})` }];
  if (typeof v.access_token !== "string" || !v.access_token) issues.push({ where: "/access_token", message: "missing" });
  if (v.token_type !== "Bearer") issues.push({ where: "/token_type", message: 'must be "Bearer"' });
  if (typeof v.expires_in !== "number") issues.push({ where: "/expires_in", message: "must be a number" });
  if (typeof v.scope !== "string") issues.push({ where: "/scope", message: "must be a string" });
  const grant = new URLSearchParams(e.reqBody ?? "").get("grant_type");
  if (grant !== "client_credentials" && typeof v.refresh_token !== "string") issues.push({ where: "/refresh_token", message: "the code and refresh grants answer a refresh_token" });
  if (grant === "client_credentials" && v.refresh_token !== undefined) issues.push({ where: "/refresh_token", message: "client credentials get no refresh token" });
  return issues;
}

const discord: AppConformance = {
  app: "discord",
  specs: [
    {
      source: discordSpec,
      mapPath: (p) => {
        const m = /^\/api(?:\/v(?:9|10))?(\/.*)$/.exec(p.replace(/%40/gi, "@"));
        if (!m) return null;
        if (/^\/oauth2\/(token|authorize)/.test(m[1]!)) return null;
        return m[1]!;
      },
    },
  ],
  check: checkOAuth,
  allowed: [
    {
      issue: /\/_errors\/\d+\/code: must be integer \(got "[A-Z0-9_]+"\)$/,
      why: "The description reuses its top-level Error schema (an integer code) for the entries of a field's `_errors`, but Discord's reference (\"Error Messages\": BASE_TYPE_CHOICES, BASE_TYPE_REQUIRED, APPLICATION_COMMAND_TOO_LARGE) and the live API give those entries string codes. The outer `code` (50035) is an integer, as described.",
    },
    {
      op: "GET /users/@me",
      issue: /^\/: missing required field "code"$/,
      why: "RatelimitedResponse takes `code` as required from Error, but topics/rate-limits lists it as optional (\"code?: An error code for some limits\") and none of its three example 429 bodies has one. Break things' 429 answers like the user rate-limit example.",
    },
    {
      op: /^(GET|POST) \/discord\/oauth2\/authorize$|^(GET|POST) \/oauth2\/authorize$/,
      issue: /^unmatched$/,
      why: "The authorization page is on discord.com/oauth2/authorize, a browser page outside the HTTP API the description covers; discord.test.ts drives it.",
    },
    {
      op: /^GET \/attachments\//,
      issue: /^unmatched$/,
      why: "Attachment downloads are on Discord's CDN (cdn.discordapp.com), not the API; the fake serves them under its own address with a signed `hm`, as Discord's CDN links are signed.",
    },
    {
      op: /^GET \/api\/(v8\/users\/@me|v10\/nothing\/here)$/,
      issue: /^unmatched$/,
      why: "The suite asks for a version the fake doesn't keep (v8) and a route Discord doesn't have, on purpose, to check the answers.",
    },
  ],
};

export default discord;
