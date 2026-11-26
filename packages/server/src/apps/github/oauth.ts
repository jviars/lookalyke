/**
 * "Sign in with GitHub" against the sandbox's fake GitHub.
 *
 *   GET  /login/oauth/authorize     our own sign-in card (plainly labelled, not GitHub's look): pick which account to sign in as
 *   POST /login/oauth/callback      the plugin's: makes the code and sends the browser back to the app
 *   POST /login/oauth/access_token  the plugin's, behind a client check: client_id is `lookalyke-<hex>` (shown in Connect)
 *                                   and client_secret is the sandbox's secret key. Like GitHub, the answer is form-encoded
 *                                   unless the app asks for JSON.
 *
 * The browser has no key, so these three paths are `open`: the sandbox is found from the client id. The plugin's own
 * pages and client table are not used (it would need every app's redirect address registered up front), so any
 * http(s) or app-scheme redirect address is accepted, as GitHub does when an OAuth app has one callback.
 */
import { notFound, setLinkHeader } from "@emulators/core";
import { getGitHubStore } from "@emulators/github";
import { consentError, consentPage, currentLk, htmlResponse, lkClientId, oauthOpen, parseBodyText, safeRedirect, same, withBody, withResponseBody, type EmulatorParts } from "../kit.js";

export const githubOpen = oauthOpen([
  ["GET", "/login/oauth/authorize"],
  ["POST", "/login/oauth/callback"],
  ["POST", "/login/oauth/access_token"],
]);

const WRONG_CLIENT = { error: "incorrect_client_credentials", error_description: "The client_id and/or client_secret passed are incorrect." };

/** What the plugin leaves out that apps call all the time. */
export function extendOrgRepos({ app, store }: EmulatorParts) {
  const gh = getGitHubStore(store);
  // GET /orgs/:org/repos: each repository is read back through the plugin's own `GET /repos/:owner/:repo`, so what it
  // looks like, and what the caller may see, stays the plugin's.
  app.get("/orgs/:org/repos", async (c: any) => {
    const org = gh.orgs.findOneBy("login", c.req.param("org"));
    if (!org) throw notFound();
    const type = c.req.query("type") ?? "all";
    const sort = c.req.query("sort") ?? "created";
    const dir = (c.req.query("direction") ?? (sort === "full_name" ? "asc" : "desc")) === "asc" ? 1 : -1;
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(c.req.query("per_page") ?? "30", 10) || 30));
    const key = sort === "full_name" ? "full_name" : sort === "pushed" ? "pushed_at" : sort === "updated" ? "updated_at" : "created_at";
    const mine = gh.repos
      .all()
      .filter((r) => r.owner_type === "Organization" && r.owner_id === org.id)
      .filter((r) => (type === "public" ? !r.private : type === "private" ? r.private : type === "forks" ? r.fork : type === "sources" ? !r.fork : true))
      .sort((x, y) => String(x[key as "full_name"] ?? "").localeCompare(String(y[key as "full_name"] ?? "")) * dir);
    setLinkHeader(c, mine.length, page, perPage);
    const origin = new URL(c.req.url).origin;
    const out: unknown[] = [];
    for (const r of mine.slice((page - 1) * perPage, page * perPage)) {
      const res = await app.fetch(new Request(`${origin}/repos/${r.full_name}`, { headers: c.req.raw.headers }));
      if (res.status === 200) out.push(await res.json());
    }
    return c.json(out);
  });
}

export function extendOAuth(parts: EmulatorParts) {
  extendOrgRepos(parts);
  const { app, store } = parts;
  const gh = getGitHubStore(store);

  // Our sign-in card replaces the plugin's page: registered first, so it answers first.
  app.get("/login/oauth/authorize", (c: any) => {
    const lk = currentLk()!;
    const redirectUri = c.req.query("redirect_uri") ?? "";
    if (c.req.query("client_id") !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("GitHub", "Unknown client", "That client_id does not belong to this sandbox. Copy it from Connect."), 400);
    if (!redirectUri || !safeRedirect(redirectUri)) return htmlResponse(consentError("GitHub", "No place to send you back to", "The sign-in link needs a redirect_uri that is a web address."), 400);
    const scope = c.req.query("scope") ?? "";
    const users = gh.users
      .all()
      .filter((u) => u.login !== "ghost" && u.type === "User")
      .sort((x, y) => (x.login === "octocat" ? -1 : y.login === "octocat" ? 1 : x.login.localeCompare(y.login)));
    return htmlResponse(
      consentPage({
        service: "GitHub",
        action: `${lk.appUrl}/login/oauth/callback`,
        userField: "login",
        fields: { redirect_uri: redirectUri, scope, state: c.req.query("state") ?? "", client_id: c.req.query("client_id") ?? "" },
        users: users.map((u) => ({ value: u.login, name: u.name || u.login, detail: `@${u.login}${u.email ? ` \u00b7 ${u.email}` : ""}`, tag: u.login === "octocat" ? "default" : undefined })),
        scopes: scope.split(/[\s,]+/).filter(Boolean),
        note: "The accounts are this sandbox's fake GitHub users.",
      }),
    );
  });

  // The form posts back here: check it is ours, then let the plugin make the code.
  app.use("/login/oauth/callback", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    if (f.client_id !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("GitHub", "Unknown client", "That client_id does not belong to this sandbox."), 400);
    if (!safeRedirect(String(f.redirect_uri ?? ""))) return htmlResponse(consentError("GitHub", "No place to send you back to", "The redirect_uri is not a web address."), 400);
    if (!gh.users.findOneBy("login", String(f.login ?? ""))) return htmlResponse(consentError("GitHub", "Unknown account", "That account is not in this sandbox."), 400);
    return next();
  });

  // The app swaps its code for a token: the client id and secret are the sandbox's.
  app.use("/login/oauth/access_token", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    if (f.client_id !== lkClientId(lk.sandbox.publicKey) || typeof f.client_secret !== "string" || !same(f.client_secret, lk.sandbox.secretKey)) return c.json(WRONG_CLIENT, 200);
    return next();
  });
}

/** The token endpoint, shaped like GitHub's: form-encoded by default, JSON when the app asks (`Accept: application/json`). */
export async function aroundToken(req: Request, run: (req: Request) => Promise<Response>): Promise<Response> {
  const wantsJson = (req.headers.get("accept") ?? "").includes("application/json");
  const text = await req.text();
  const res = await run(withBody(req, text, { accept: "application/json" }));
  if (wantsJson) return res;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  return withResponseBody(res, new URLSearchParams(Object.entries(j).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString(), { "content-type": "application/x-www-form-urlencoded; charset=utf-8" });
}
