/**
 * Route registration with Stripe's error handling: a handler throws `StripeError` and the caller gets Stripe's error
 * object with the right status. Anything else that is thrown is a bug in the fake, and is left to the server (which
 * answers 500 in Stripe's shape and asks for a look).
 */
import { lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { checkParams } from "./params.js";
import type { StripeState } from "./state.js";
import { errorBody, fail, missing, params, StripeError, str, type Handler } from "./util.js";
import type { Rec } from "./state.js";

/**
 * The answer for a StripeError. Stripe links an error to the request's log in its dashboard (`request_log_url`); here
 * that is Lookalyke's Activity, which keeps the request.
 */
export function errorResponse(lk: Lk<StripeState>, e: StripeError): Response {
  const body = errorBody(e);
  if (e.status !== 401 && lk.requestId) body.error = sortedError({ ...body.error, request_log_url: `${lk.publicUrl}/?request=${lk.requestId}` });
  return new Response(JSON.stringify(body), { status: e.status, headers: { "content-type": "application/json" } });
}

/** Stripe's error keys come in alphabetical order, `type` last. */
const sortedError = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a === "type" ? 1 : b === "type" ? -1 : a < b ? -1 : 1)));

export function route(app: FakeApp) {
  const wrap = (route: string, h: Handler) => async (c: FakeContext) => {
    const lk = lkOf<StripeState>(c);
    try {
      checkParams(lk, route, await params(c));
      return await h(c, lk);
    } catch (e) {
      if (e instanceof StripeError) return errorResponse(lk, e);
      throw e;
    }
  };
  return {
    get: (path: string, h: Handler) => app.get(path, wrap(`GET ${path}`, h)),
    post: (path: string, h: Handler) => app.post(path, wrap(`POST ${path}`, h)),
    delete: (path: string, h: Handler) => app.delete(path, wrap(`DELETE ${path}`, h)),
  };
}

/**
 * A publishable key may read or confirm a payment or setup intent only with that intent's `client_secret`, as Stripe.js
 * does in the browser. A secret key needs no such thing.
 */
export function needClientSecret(lk: Lk<StripeState>, rec: Rec, p: Rec, label: "PaymentIntent" | "SetupIntent"): void {
  if (lk.keyKind !== "public") return;
  const given = str(p.client_secret, "client_secret");
  if (!given) return missing("client_secret");
  if (given !== rec.client_secret) {
    fail(404, "invalid_request_error", `The client_secret provided does not match any associated ${label} on this account. Provide the client_secret string that was returned from the API when the ${label} was created.`, { code: "resource_missing", param: "client_secret" });
  }
}
