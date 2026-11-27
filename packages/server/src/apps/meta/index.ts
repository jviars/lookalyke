import { defineApp, lkOf, type Note } from "../../define-app.js";
import { mountGraph, setActor, VERSION } from "./graph.js";
import { mountHooks, signMeta } from "./hooks.js";
import { mountInstagram } from "./instagram.js";
import { isOpenPath, metaOpen, mountOauth } from "./oauth.js";
import { boot } from "./records.js";
import { metaData, seedBusySpringWeek } from "./seed.js";
import { freshState, LATEST_GRAPH_VERSION, type MetaState } from "./state.js";
import { metaTriggers } from "./triggers.js";
import { debugTokenNeedsToken, graphError, isDebugToken, paramsOf, pipelineError, say, tokenOf, unknownVersion, unsupported, unversioned, versionOf, whoAsks } from "./util.js";

/**
 * Meta: the Graph API for Facebook Pages and Instagram. A person (Dana Reyes) who manages pages; each page has its own
 * access token (GET /me/accounts), a feed with posts, photos and comments, and an optional linked Instagram account you can
 * publish to in two steps. Facebook Login (the dialog and the code exchange), debug_token, and page and Instagram webhooks
 * signed with X-Hub-Signature-256.
 *
 * The sandbox's secret key works as an access token (it acts as Dana, and as the page for page things). Tokens from the
 * sign-in flow and from /me/accounts are the sandbox's own and are checked against what it issued.
 */
export default defineApp<MetaState>({
  id: "meta",
  name: "Meta",
  path: "/meta",
  category: "Social",
  auth: [{ kind: "bearer" }, { kind: "query", name: "access_token" }],
  error: (status, message, c) => {
    const url = new URL(c.req.url);
    return pipelineError(status, message, url.pathname.replace(/^\/meta(?=\/|$)/, ""), url.searchParams.get("client_id"));
  },
  state: freshState,
  settings: () => ({ verifyToken: "lookalyke-verify" }),
  open: metaOpen,
  events: ["feed", "comments"],

  routes(app) {
    // Who is asking? Everything but the sign-in pages and the code exchange needs a good access token.
    app.use("*", async (c, next) => {
      const lk = lkOf<MetaState>(c);
      boot(lk);
      const path = new URL(c.req.url).pathname;
      // A version that doesn't exist is refused before anything else, token or not, as at graph.facebook.com.
      if (unknownVersion(path)) {
        say(lk, { sentence: `Your app asked for a Graph API version that doesn't exist (${path.split("/")[1]}); the newest is ${LATEST_GRAPH_VERSION}`, title: "Unknown Graph version", attention: true });
        return graphError(400, `Unknown path components: ${unversioned(path)}`, { code: 2500 }, versionOf(path));
      }
      if (isOpenPath(path)) return next();
      const p = await paramsOf(c);
      const token = tokenOf(c, p);
      // debug_token asks for an app token (or an app developer's) in its own words, not the usual "access token is required".
      if (!token && isDebugToken(unversioned(path))) return debugTokenNeedsToken(versionOf(path));
      const actor = whoAsks(lk, token, versionOf(path));
      if (actor instanceof Response) return actor;
      setActor(c, actor);
      await next();
    });

    // Versioned paths first (/v27.0/...), then the same routes with no version. Statics before the generic /{id} ones.
    for (const prefix of [VERSION, ""]) {
      mountOauth(app, prefix);
      mountHooks(app, prefix);
      mountInstagram(app, prefix);
      mountGraph(app, prefix);
    }

    app.all("*", (c) => {
      const lk = lkOf<MetaState>(c);
      const path = new URL(c.req.url).pathname;
      const segs = unversioned(path).split("/").filter(Boolean);
      say(lk, { sentence: `Your app asked Meta for something this fake doesn't have (${c.req.method} ${unversioned(path)})`, title: "Unknown Meta request", attention: true });
      // Graph reads the first part as the object's ID: a verb it doesn't do on it is "Unsupported put request", a longer path "Unknown path components"
      if (segs.length && (c.req.method === "PUT" || c.req.method === "PATCH")) return unsupported(c.req.method.toLowerCase(), segs[0]!, versionOf(path));
      return graphError(400, `Unknown path components: /${segs.slice(1).join("/")}`, { code: 2500 }, versionOf(path));
    });
  },

  /** X-Hub-Signature-256: sha256= and the hex HMAC-SHA256 of the raw body, key = the app secret (the sandbox's signing secret). */
  sign: ({ secret, body }) => signMeta({ secret, body }),

  triggers: metaTriggers,
  seeds: { "busy-spring-week": seedBusySpringWeek },
  data: metaData,

  describe({ method, path, status, response }): Note | void {
    const bare = unversioned(path);
    const about = /\/media_publish$/.test(bare)
      ? "Instagram publishing"
      : /\/media$/.test(bare)
        ? "Instagram posts"
        : /\/(feed|posts|published_posts|scheduled_posts)$/.test(bare)
          ? "a page's posts"
          : /\/comments$|\/replies$/.test(bare)
            ? "comments"
            : /\/photos$/.test(bare)
              ? "photos"
              : /\/accounts$/.test(bare)
                ? "the pages the person manages"
                : /\/subscriptions$|\/subscribed_apps$/.test(bare)
                  ? "webhooks"
                  : /^\/(dialog|oauth)/.test(bare)
                    ? "sign-in"
                    : /^\/debug_token/.test(bare)
                      ? "an access token"
                      : /^\/me$/.test(bare)
                        ? "who the access token belongs to"
                        : "Meta";
    const title = `${method === "GET" ? "Read" : method === "POST" ? "Post to" : method === "DELETE" ? "Delete" : "Change"} ${about}`.slice(0, 60);
    if (status < 400) return { sentence: `Your app asked Meta about ${about}`, title };

    let err: { message?: string; code?: number; error_subcode?: number } = {};
    try {
      err = JSON.parse(response ?? "{}").error ?? {};
    } catch {
      /* not JSON */
    }
    const message = (err.message ?? "").replace(/^\(#\d+\)\s*/, "").slice(0, 140);
    const why: Note["why"] =
      err.code === 190 || err.code === 104 || err.code === 2500
        ? { text: err.code === 190 ? "The access token wasn't accepted: it's expired, was never issued by this sandbox, or isn't a token." : "The request carried no access token. Send the sandbox's key as a Bearer token or ?access_token=.", linkLabel: "See Connect", to: "/services/meta" }
        : err.code === 200
          ? { text: "This is a page token, and it can only act on its own page. Use the token for the page you're posting to (from /me/accounts).", linkLabel: "See Saved data", to: "/services/meta" }
          : err.code === 100 && err.error_subcode === 33
            ? { text: "That ID isn't in this sandbox, or this token isn't allowed to see it. The pages and posts here are listed in Saved data.", linkLabel: "See Saved data", to: "/services/meta" }
            : err.code === 2200
              ? { text: "Meta called your webhook address and it didn't answer the handshake with the challenge.", linkLabel: "See Setup", to: "/setup" }
              : err.code === 4 || err.code === 2
                ? { text: "Break things is set to make Meta fail.", linkLabel: "Change in Break things", to: "/break" }
                : undefined;
    return { sentence: `Meta turned down a request about ${about}${message ? `: ${message}` : ` (${status})`}`, title, ...(why ? { why } : {}), ...(status >= 500 ? { attention: true } : {}) };
  },

  notes: [
    "content_publishing_limit answers { data: [{ quota_usage }] } as Meta does by default; add fields=config for config: { quota_total, quota_duration }, and since=<unix time> to count from then. DELETE /{user-id}/permissions disconnects the app ({ success: true }) and ends its user and page tokens: they then answer code 190, subcode 458, and the next GET /me/accounts hands out new page tokens.",
    "Point your app at <address>/meta instead of graph.facebook.com (versions /v21.0/ through /v27.0/ answer as themselves; no version, or an expired one like /v19.0/, is answered as v21.0, the oldest Graph still serves, and a version that doesn't exist is a 400, all as at graph.facebook.com). The access token is the sandbox's secret key, sent as a Bearer token, ?access_token=, or an access_token form field.",
    "GET /me/accounts lists the pages Dana Reyes manages, each with its own page access_token. A page token can only act on its own page (code 200 otherwise). The secret key acts as Dana, and as the owning page for posting and commenting.",
    "Facebook Login: /dialog/oauth shows a page marked \u201cLookalyke \u00b7 fake Meta sign-in\u201d. client_id is the sandbox's public key; client_secret is the secret key (or the signing secret). Any web redirect_uri is accepted. Tokens: 2 hours (short-lived), 60 days after fb_exchange_token. Sign-in codes work once.",
    "Errors are Graph's: { error: { message, type, code, error_subcode?, fbtrace_id } } with HTTP 400. A missing ID answers code 100, subcode 33 (\u201cUnsupported get request...\u201d, GraphMethodException) as the real Graph does; 190 is a bad or expired token (subcode 463 expired, 467 a session that is gone, 458 after the person removed the app), 104 no token, 200 a permissions error. Every answer carries x-fb-trace-id, x-app-usage and facebook-api-version.",
    "A page post's link and photo are read with fields=attachments{media_type,type,url,unshimmed_url,title,description}. The old post fields type, link, name, caption, description, source and object_id went away in Graph v3.3 and asking for one answers “(#12) type field is deprecated for versions v3.3 and higher” (code 12); that wording is as developers report it, Meta's pages don't print it. Links are not fetched, so a link attachment has no title or description.",
    "Instagram: GET /{page-id}?fields=instagram_business_account, then POST /{ig-user-id}/media (image_url, caption) and POST /{ig-user-id}/media_publish (creation_id). media_type=VIDEO or REELS needs video_url; STORIES takes image_url or video_url and is published as media_product_type STORY, listed under /{ig-user-id}/stories for 24 hours and not under /media; CAROUSEL needs children (2 to 20 ids of containers made with is_carousel_item=true) and is published as one CAROUSEL_ALBUM whose photos are under /{media-id}/children. Containers are FINISHED at once; 100 posts per 24 hours, as Instagram's publishing guide says (a carousel counts once). Image addresses are stored, not fetched or checked.",
    "Instagram's publishing errors use its table's codes: an unknown creation_id or carousel child is code 24, subcode 2207006; a caption over 2,200 characters 36004 / 2207010; an unknown media_type 100 / 2207023; a carousel of the wrong size 100 / 2207028; an address that isn't a web address 9004 / 2207052; publishing a container twice 9007 / 2207027; the daily limit 9 / 2207042. The error_user_title texts are this fake's own.",
    "Webhooks: register with POST /{app-id}/subscriptions (any app id is accepted; Connect shows none). If the callback is the sandbox's \u201cWebhooks go to\u201d address (or this machine's own), Meta's GET handshake (hub.mode=subscribe) is done and must be answered with the challenge, else error 2200. Bodies are signed with X-Hub-Signature-256 (sha256= HMAC of the raw body, key = the sandbox's signing secret) and the older SHA-1 X-Hub-Signature.",
    "Webhooks are sent when someone else comments (the \u201cSomeone comments on a post\u201d trigger), not for what your own app does. Photos are stored as an address you give, or a placeholder for an upload; no pictures are kept. Page and post privacy, insights, ads, messaging and scheduling lists beyond scheduled_posts are not built.",
    "Not copied: the app access token (client_credentials) is a sandbox token, not `app_id|secret`; picture fields are silhouettes; counts like fan_count are fixed seed numbers; paging.next repeats access_token only when you sent it in the query.",
  ],
});
