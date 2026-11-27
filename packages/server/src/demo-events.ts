/**
 * The day of sample Activity demo mode starts with: 96 rows, the same ones and the same counts as the dashboard's
 * mockups (All 96, Needs a look 3, Webhooks 18, Texts and email 20, AI 22). Ported from the dashboard's
 * `data/seed.ts` (`buildEvents`): the first rows are the mockup ones word for word, the rest is generated filler from
 * a fixed random sequence, so the same "now" always gives the same log.
 *
 * Rows are plain log rows, inserted with older times. Nothing here calls an app.
 */
import { detailFor } from "./demo-bodies.js";
import type { Tag, Tone } from "./define-app.js";
import type { DeliveryRow, RequestRow } from "./store.js";

const s = 1000;
/** Where "your app" is in the mockups: its dev server on 8787. */
export const DEMO_FROM = "127.0.0.1:8787";
export const DEMO_WEBHOOK_URL = "http://localhost:8787/api/webhooks/stripe";

/** A small deterministic random sequence, so the filler never shifts between runs. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Spec {
  id?: string;
  appId: string;
  part?: string;
  method: string;
  path: string;
  sentence: string;
  title: string;
  /** "200" by default. */
  statusText?: string;
  status?: number | null;
  tone?: Tone;
  attention?: boolean;
  refused?: boolean;
  action?: "bringUp";
  why?: RequestRow["why"];
  idem?: string;
  tookMs?: number;
  sent?: string;
  answered?: string;
  tag?: Tag;
}

const j = (o: unknown) => JSON.stringify(o, null, 2);
const TAGS: Record<string, Tag> = { stripe: "payments", twilio: "texts", quo: "texts", resend: "email", openai: "ai", anthropic: "ai" };

export interface DemoLog {
  requests: RequestRow[];
  deliveries: DeliveryRow[];
}

export function buildDemoLog(now: number, sandboxId: string, webhookSecret: string): DemoLog {
  let seq = 0;
  const requests: RequestRow[] = [];
  const deliveries: DeliveryRow[] = [];

  const request = (ageS: number, spec: Spec) => {
    const id = spec.id ?? `req_demo_${(++seq).toString(36).padStart(4, "0")}`;
    const statusText = spec.statusText ?? "200";
    const status = spec.status === undefined ? parseInt(statusText, 10) || null : spec.status;
    const auto = detailFor({ id, appId: spec.appId, method: spec.method, path: spec.path, sentence: spec.sentence, title: spec.title, statusText, status });
    requests.push({
      id,
      sandboxId,
      appId: spec.appId,
      part: spec.part ?? null,
      at: now - ageS * s,
      method: spec.method,
      path: spec.path,
      query: null,
      status,
      tookMs: spec.tookMs ?? (spec.refused ? 2 : auto.tookMs),
      sentence: spec.sentence,
      title: spec.title,
      attention: !!spec.attention,
      action: spec.action ?? null,
      why: spec.why ?? null,
      idem: spec.idem ?? auto.idem ?? null,
      fromAddr: DEMO_FROM,
      reqBody: spec.refused ? null : (spec.sent ?? auto.sent),
      resBody: spec.refused ? null : (spec.answered ?? auto.answered),
      tag: spec.tag ?? TAGS[spec.appId] ?? "other",
      refused: !!spec.refused,
      statusText,
      tone: spec.tone ?? (status !== null && status >= 400 ? "error" : "ok"),
    });
    return id;
  };

  const hook = (ageS: number, d: { id: string; event: string; requestId?: string; state: DeliveryRow["state"]; status: number | null; nextInMs?: number; took: number; payload?: unknown; answered?: string }) => {
    const at = now - ageS * s;
    deliveries.push({
      id: d.id,
      sandboxId,
      appId: "stripe",
      part: null,
      requestId: d.requestId ?? null,
      event: d.event,
      url: DEMO_WEBHOOK_URL,
      payload: j(d.payload ?? { id: `evt_${d.id.slice(-10)}`, type: d.event, created: Math.floor(at / s), livemode: false, data: { object: { id: "in_1043", object: d.event.split(".")[0] } } }),
      headers: {},
      contentType: "application/json",
      state: d.state,
      attempts: 1,
      statusCode: d.status,
      responseBody: d.answered ?? (d.status === 200 ? j({ received: true }) : null),
      error: null,
      nextAt: d.nextInMs ? now + d.nextInMs : null,
      createdAt: at,
      updatedAt: at,
      tookMs: d.took,
      secret: webhookSecret,
      sentence: `Sent ${d.event} to your app`,
      via: null,
    });
  };

  /* ---------- Needs a look ---------- */
  const pay = request(143, {
    id: "evt_pay_1043",
    appId: "stripe",
    sentence: "Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00",
    title: "Pay invoice #1043",
    method: "POST",
    path: "/v1/invoices/in_1043/pay",
    statusText: "402 card_declined",
    status: 402,
    tone: "error",
    attention: true,
    tookMs: 38,
    idem: "pay-in_1043-3",
    why: { text: "The next card payment was set to Declined.", linkLabel: "Change in Break things", to: "/break" },
    sent: "payment_method=pm_0341\noff_session=true",
    answered: j({ error: { type: "card_error", code: "card_declined", decline_code: "generic_decline", message: "Your card was declined.", payment_intent: "pi_3Qd0341" } }),
  });
  // The webhook that failed (500, tries again in 1 min), and the one that went through, both caused by that payment.
  hook(146, {
    id: "whd_demo_payfailed",
    event: "invoice.payment_failed",
    requestId: pay,
    state: "retrying",
    status: 500,
    nextInMs: 60 * s,
    took: 212,
    payload: { id: "evt_1Pf0341", type: "invoice.payment_failed", data: { object: { id: "in_1043", amount_due: 124000 } } },
    answered: j({ error: "Internal Server Error" }),
  });
  hook(142, { id: "whd_demo_pifailed", event: "payment_intent.payment_failed", requestId: pay, state: "delivered", status: 200, took: 48, payload: { id: "evt_1Pf0342", type: "payment_intent.payment_failed", data: { object: { id: "pi_3Qd0341", object: "payment_intent" } } } });

  // Cloudflare is set to Down: two requests were turned away, and Activity folds them into one row.
  const refused = (ageS: number, id: string) =>
    request(ageS, {
      id,
      appId: "cloudflare",
      sentence: "Cloudflare is set to Down, so a request was turned away",
      title: "Add DNS record",
      method: "POST",
      path: "/client/v4/zones/z_51a/dns_records",
      statusText: "Refused",
      status: null,
      tone: "error",
      attention: true,
      refused: true,
      action: "bringUp",
      why: { text: "Cloudflare is set to Down.", linkLabel: "Change in Break things", to: "/break" },
    });
  refused(360, "evt_cf_refused");
  refused(372, "evt_cf_refused_2");

  /* ---------- Just now ---------- */
  request(3, { id: "evt_quo_text", appId: "quo", sentence: "Texted (555) 010-4471: \u201cHi Dana, your crew is about 15 minutes away.\u201d", title: "Text (555) 010-4471", method: "POST", path: "/v1/messages", statusText: "202" });
  request(70, { id: "evt_anth_1", appId: "anthropic", sentence: "Assistant answered in 1.2 s and asked to run find_client", title: "Message", method: "POST", path: "/v1/messages" });
  request(80, { id: "evt_resend_1", appId: "resend", sentence: "Emailed invoice #1043 to dana@example.com", title: "Send email", method: "POST", path: "/emails" });
  request(151, {
    id: "evt_draft_1043",
    appId: "stripe",
    sentence: "Made draft invoice #1043 for $1,240.00",
    title: "Make draft invoice #1043",
    method: "POST",
    path: "/v1/invoices",
    tookMs: 31,
    idem: "inv-1043-1",
    sent: "customer=cus_8Kd2\ncollection_method=charge_automatically\nauto_advance=false",
    answered: j({ id: "in_1043", object: "invoice", status: "draft", amount_due: 124000, customer: "cus_8Kd2" }),
  });

  /* ---------- Earlier today: the ones in the mockups ---------- */
  request(200, { appId: "stripe", sentence: "Added a line to invoice #1043", title: "Add a line to invoice #1043", method: "POST", path: "/v1/invoiceitems", sent: "invoice=in_1043\ncustomer=cus_8Kd2\namount=124000\ndescription=Spring cleanup", answered: j({ id: "ii_6Tq", object: "invoiceitem", invoice: "in_1043", amount: 124000 }) });
  request(205, { appId: "stripe", sentence: "Looked up Maple Ridge HOA", title: "Look up Maple Ridge HOA", method: "GET", path: "/v1/customers/cus_8Kd2", tookMs: 12, sent: "(no body)", answered: j({ id: "cus_8Kd2", object: "customer", name: "Maple Ridge HOA", email: "board@mapleridge.example" }) });
  request(1550, { appId: "stripe", sentence: "Started saving a card", title: "Start saving a card", method: "POST", path: "/v1/setup_intents", sent: "customer=cus_8Kd2\nusage=off_session", answered: j({ id: "seti_2Ln", object: "setup_intent", status: "requires_payment_method", customer: "cus_8Kd2" }) });
  request(1578, { appId: "stripe", sentence: "Read saved card ending 0341", title: "Read saved card ending 0341", method: "GET", path: "/v1/payment_methods/pm_0341", tookMs: 9, sent: "(no body)", answered: j({ id: "pm_0341", object: "payment_method", card: { brand: "visa", last4: "0341", exp_month: 4, exp_year: 2027 } }) });
  request(11640, { appId: "stripe", sentence: "Refunded $80.00 on invoice #1037", title: "Refund $80.00 on invoice #1037", method: "POST", path: "/v1/refunds", sent: "charge=ch_3Pa1037\namount=8000", answered: j({ id: "re_1Rf", object: "refund", amount: 8000, charge: "ch_3Pa1037", status: "succeeded" }) });
  request(12320, { id: "evt_abc_prices", appId: "abc-supply", sentence: "Looked up prices for 3 shingle bundles", title: "Look up prices", method: "GET", path: "/api/product/v1/items/RF-30-CHAR", statusText: "200 \u00b7 3.1 s", status: 200, tone: "warn", tookMs: 3100 });
  request(14470, { appId: "stripe", sentence: "Listed payouts", title: "List payouts", method: "GET", path: "/v1/payouts", sent: "(no body)", answered: j({ object: "list", data: [{ id: "po_1Ax", amount: 312000, status: "paid" }], has_more: false }) });
  request(14485, { appId: "stripe", sentence: "Listed balance changes", title: "List balance changes", method: "GET", path: "/v1/balance_transactions", sent: "(no body)", answered: j({ object: "list", data: [{ id: "txn_1Bc", amount: 312000, type: "payout" }], has_more: false }) });
  // The Activity "AI" filter is the chat assistants only.
  request(15510, { id: "evt_fal_1", appId: "fal", tag: "other", sentence: "Traced the roof outline on 1 photo", title: "Trace roof outline", method: "POST", path: "/fal-ai/sam-3" });
  request(16580, {
    appId: "stripe",
    sentence: "Looked for invoice in_0999, which doesn't exist",
    title: "Read invoice in_0999 (no such invoice)",
    method: "GET",
    path: "/v1/invoices/in_0999",
    statusText: "404",
    tone: "error",
    tookMs: 8,
    sent: "(no body)",
    answered: j({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such invoice: 'in_0999'" } }),
    why: { text: "That invoice was never made in this sandbox.", linkLabel: "See saved data", to: "/services/stripe?tab=data" },
  });
  request(17190, { id: "evt_google_1", appId: "google", part: "calendar", sentence: "Read 14 events from the office calendar", title: "Read calendar events", method: "GET", path: "/calendar/v3/calendars/primary/events" });
  request(18270, { id: "evt_twilio_1", appId: "twilio", sentence: "Texted a visit reminder to (555) 010-2290", title: "Text (555) 010-2290", method: "POST", path: "/2010-04-01/Accounts/AC00\u2026/Messages.json", statusText: "201" });

  /* ---------- Filler. Keeps the totals at the numbers in the mockups. ---------- */
  const rand = rng(1043);
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)] as T;
  const age = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 60); // seconds, jittered by the minute
  const EARLY: [number, number] = [330, 560]; // 5.5h to 9.3h ago, always before the mockup rows
  const gen = (n: number, fn: (i: number) => Spec) => {
    for (let i = 0; i < n; i++) {
      const spec = fn(i);
      request(age(EARLY[0], EARLY[1]), spec);
    }
  };

  const names = ["Dana Whitfield", "Maple Ridge HOA", "Ortega Landscaping", "Pine Court Dental", "Harbor Street Bakery", "Redwood Plumbing", "Sun Valley Storage", "K. Nakamura"];
  const phones = ["(555) 010-4471", "(555) 010-2290", "(555) 010-8812", "(555) 010-3367", "(555) 010-5504"];
  const invoiceNos = [1031, 1032, 1033, 1034, 1035, 1036, 1038, 1039, 1040, 1041];

  // Stripe requests: 24 in all, 10 are above. 14 more.
  gen(14, (i) => {
    const inv = invoiceNos[i % invoiceNos.length] as number;
    const who = pick(names);
    const pool: Spec[] = [
      { appId: "stripe", sentence: `Listed customers (${3 + (i % 5)} found)`, title: "List customers", method: "GET", path: "/v1/customers" },
      { appId: "stripe", sentence: `Read invoice #${inv}`, title: `Read invoice #${inv}`, method: "GET", path: `/v1/invoices/in_${inv}` },
      { appId: "stripe", sentence: `Made draft invoice #${inv} for $${(200 + i * 35).toLocaleString("en-US")}.00`, title: `Make draft invoice #${inv}`, method: "POST", path: "/v1/invoices" },
      { appId: "stripe", sentence: `Paid invoice #${inv}, ${who}`, title: `Pay invoice #${inv}`, method: "POST", path: `/v1/invoices/in_${inv}/pay` },
      { appId: "stripe", sentence: `Looked up ${who}`, title: `Look up ${who}`, method: "GET", path: `/v1/customers/cus_${(7000 + i * 13).toString(36)}` },
    ];
    return pick(pool);
  });

  // Stripe webhook rows: 18 in all. Two are above (the failed one and the one that went through), so 16 more.
  const events = ["invoice.paid", "invoice.finalized", "payment_intent.succeeded", "charge.succeeded", "customer.created", "invoice.created", "payout.paid", "setup_intent.succeeded"];
  for (let i = 0; i < 16; i++) hook(age(EARLY[0], EARLY[1]), { id: `whd_demo_${(i + 1).toString(36).padStart(3, "0")}`, event: events[i % events.length] as string, state: "delivered", status: 200, took: 40 + Math.round(rand() * 260) });

  gen(5, (i) => ({ appId: "twilio", sentence: `Texted a visit reminder to ${phones[(i + 1) % phones.length]}`, title: `Text ${phones[(i + 1) % phones.length]}`, method: "POST", path: "/2010-04-01/Accounts/AC00\u2026/Messages.json", statusText: "201" }));
  gen(2, () => ({ appId: "quo", sentence: `Texted ${pick(phones)}: \u201cYour estimate is ready to look at.\u201d`, title: "Text customer", method: "POST", path: "/v1/messages", statusText: "202" }));
  gen(10, (i) => {
    const inv = invoiceNos[i % invoiceNos.length] as number;
    const first = pick(names).split(" ")[0]?.toLowerCase();
    return { appId: "resend", sentence: i % 3 === 0 ? `Emailed the spring schedule to ${first}@example.com` : `Emailed invoice #${inv} to ${first}@example.com`, title: "Send email", method: "POST", path: "/emails" };
  });
  gen(8, (i) => ({
    appId: "openai",
    sentence: pick([`Answered in ${(0.7 + (i % 4) * 0.3).toFixed(1)} s with a short summary`, `Wrote a customer reply in ${(1 + (i % 3) * 0.4).toFixed(1)} s`, "Turned a voice note into an estimate"]),
    title: "Chat completion",
    method: "POST",
    path: "/v1/chat/completions",
  }));
  gen(13, (i) => ({
    appId: "anthropic",
    sentence: pick([`Assistant answered in ${(0.9 + (i % 5) * 0.2).toFixed(1)} s`, `Assistant answered in ${(1.1 + (i % 4) * 0.3).toFixed(1)} s and asked to run find_client`, `Assistant streamed ${(120 + i * 17).toString()} words in ${(2 + (i % 3)).toString()} s`]),
    title: "Message",
    method: "POST",
    path: "/v1/messages",
  }));

  // Google: 5 in all (the calendar read above, then four more), spread over the parts so each has something to show.
  // Gemini's row is tagged "other" here to keep the AI count at the mockups' 22 (the filter is the chat assistants).
  const google: Spec[] = [
    { appId: "google", part: "signin", sentence: "Signed in dana@example.com with Google", title: "Sign in", method: "POST", path: "/oauth2/v4/token" },
    { appId: "google", part: "calendar", sentence: "Added \u201cEstimate: Pine Court\u201d to the office calendar", title: "Add calendar event", method: "POST", path: "/calendar/v3/calendars/primary/events" },
    { appId: "google", part: "gemini", tag: "other", sentence: "Gemini summarized an estimate in 1.4 s", title: "Generate content", method: "POST", path: "/v1beta/models/gemini-2.5-flash:generateContent" },
    { appId: "google", part: "maps", sentence: "Found 14 Orchard Lane, Maple Ridge", title: "Geocode an address", method: "GET", path: "/maps/api/geocode/json" },
  ];
  gen(4, (i) => google[i] as Spec);

  gen(2, () => ({ appId: "cloudflare", sentence: pick(["Found zone example.com", "Listed 4 DNS records for example.com"]), title: "Cloudflare request", method: "GET", path: pick(["/client/v4/zones", "/client/v4/zones/z_51a/dns_records"]) }));
  gen(2, () => ({ appId: "abc-supply", sentence: pick(["Looked up prices for 2 ridge cap bundles", "Checked stock for 12 squares of underlayment"]), title: "Look up prices", method: "GET", path: "/api/product/v1/items/RF-RC-GRY" }));

  return { requests, deliveries };
}
