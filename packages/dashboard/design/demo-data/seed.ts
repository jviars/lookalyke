/**
 * REFERENCE ONLY. Not imported by the app, the tests or the pixel tools: the dashboard now reads everything from the
 * server (packages/server, `--demo` for this kind of data). Kept as the source of the mockups' sample content
 * (Maple Crew, invoice #1043, the 96 requests) and a record of how the screens were first filled. It no longer
 * type-checks (`ActivityEvent.detail` is required now) and is outside `tsconfig.json`'s `include` on purpose.
 *
 * Demo data. Until the server existed, the dashboard ran on this so every
 * screen has something real to show. The first rows of every list are the
 * ones from the handoff mockups; the rest is generated filler that keeps the
 * numbers (96 requests, 42 for Stripe, ...) honest.
 *
 * All times are offsets from `now`, so "2 min ago" is always 2 min ago.
 */
import { autoDetail } from "./bodies";
import { APP_BY_ID } from "../../src/data/catalog";
import { makeSandbox } from "./sandbox";
import type { ActivityEvent, Email, Person, Phone, RequestDetail, SavedCollection, Sandbox, SeedInfo, WebhookDelivery } from "../../src/data/types";

const s = 1000;
const m = 60 * s;

const WEBHOOK_TARGET = "localhost:8787/api/webhooks/stripe";

/* ---------- tiny deterministic PRNG so the filler never shifts between loads ---------- */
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

type Base = Omit<ActivityEvent, "id" | "at" | "kind" | "tag" | "httpStatus" | "status"> & {
  id?: string;
  status?: ActivityEvent["status"];
  httpStatus?: number | null;
  kind?: ActivityEvent["kind"];
  tag?: ActivityEvent["tag"];
};

function ok(code: number, extra = ""): ActivityEvent["status"] {
  return { text: `${code}${extra}`, tone: "ok" };
}

let seq = 0;
function ev(now: number, ageMs: number, b: Base): ActivityEvent {
  const status = b.status ?? ok(200);
  const tagFor = (): ActivityEvent["tag"] => {
    if (b.tag) return b.tag;
    if (b.kind === "webhook") return "webhook";
    if (b.appId === "google" && b.part === "gemini") return "ai";
    const cat = APP_BY_ID[b.appId]?.category;
    if (cat === "Texting and calls") return "texts";
    if (cat === "Email") return "email";
    if (cat === "AI") return "ai";
    if (cat === "Payments") return "payments";
    return "other";
  };
  return {
    ...b,
    id: b.id ?? `evt_${(++seq).toString(36).padStart(4, "0")}`,
    at: now - ageMs,
    kind: b.kind ?? "request",
    tag: tagFor(),
    status,
    httpStatus: b.httpStatus === undefined ? (parseInt(status.text, 10) || null) : b.httpStatus,
  };
}

function detail(over: Partial<RequestDetail> & Pick<RequestDetail, "sent" | "answered">): RequestDetail {
  return {
    tookMs: 24,
    from: "Your app · 127.0.0.1:8787",
    webhooks: [],
    ...over,
  };
}

const json = (o: unknown) => JSON.stringify(o, null, 2);

export function buildEvents(now: number): ActivityEvent[] {
  seq = 0;
  const hook = (name: string, ageMs: number, answered: number | null, retryInMin?: number): WebhookDelivery => ({
    id: `wh_${name.replace(/\W/g, "_")}_${Math.round(ageMs / 1000)}`,
    name,
    at: now - ageMs,
    answered,
    retryInMin,
  });

  const payFailedHook = hook("invoice.payment_failed", 142 * s, 500, 1);
  const payIntentHook = hook("payment_intent.payment_failed", 142 * s, 200);

  const events: ActivityEvent[] = [
    /* ---------- Needs a look ---------- */
    ev(now, 143 * s, {
      id: "evt_pay_1043",
      appId: "stripe",
      sentence: "Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00",
      title: "Pay invoice #1043",
      method: "POST",
      path: "/v1/invoices/in_1043/pay",
      status: { text: "402 card_declined", tone: "error" },
      attention: true,
      detail: detail({
        tookMs: 38,
        idempotencyKey: "pay-in_1043-3",
        whyFailed: {
          text: "The next card payment was set to Declined.",
          linkLabel: "Change in Break things",
          to: "/break",
        },
        sent: "payment_method=pm_0341\noff_session=true",
        answered: json({
          error: {
            type: "card_error",
            code: "card_declined",
            decline_code: "generic_decline",
            message: "Your card was declined.",
            payment_intent: "pi_3Qd0341",
          },
        }),
        webhooks: [payFailedHook, payIntentHook],
      }),
    }),
    ev(now, 146 * s, {
      id: "evt_wh_payfailed",
      appId: "stripe",
      kind: "webhook",
      sentence: "Your app answered a webhook with an error. Tries again in 1 min.",
      title: "invoice.payment_failed",
      method: "POST",
      path: "/api/webhooks/stripe",
      lineOverride: `Stripe webhook · → ${WEBHOOK_TARGET} invoice.payment_failed`,
      status: { text: "500 from your app", tone: "error" },
      httpStatus: 500,
      attention: true,
      action: { kind: "resend", label: "Send again" },
      detail: detail({
        tookMs: 212,
        from: "Stripe fake · 127.0.0.1:4100",
        sent: json({ id: "evt_1Pf0341", type: "invoice.payment_failed", data: { object: { id: "in_1043", amount_due: 124000 } } }),
        answered: json({ error: "Internal Server Error" }),
        webhooks: [],
      }),
    }),
    ev(now, 360 * s, {
      id: "evt_cf_refused",
      appId: "cloudflare",
      sentence: "Cloudflare is set to Down, so 2 requests were turned away",
      title: "Add DNS record",
      method: "POST",
      path: "/client/v4/zones/z_51a/dns_records",
      status: { text: "Refused", tone: "error" },
      httpStatus: null,
      attention: true,
      action: { kind: "bringUp", label: "Bring back up" },
    }),

    /* ---------- Just now ---------- */
    ev(now, 3 * s, {
      id: "evt_quo_text",
      appId: "quo",
      sentence: "Texted (555) 010-4471: “Hi Dana, your crew is about 15 minutes away.”",
      title: "Text (555) 010-4471",
      method: "POST",
      path: "/v1/messages",
      status: ok(202),
    }),
    ev(now, 70 * s, {
      id: "evt_anth_1",
      appId: "anthropic",
      sentence: "Assistant answered in 1.2 s and asked to run find_client",
      title: "Message",
      method: "POST",
      path: "/v1/messages",
    }),
    ev(now, 80 * s, {
      id: "evt_resend_1",
      appId: "resend",
      sentence: "Emailed invoice #1043 to dana@example.com",
      title: "Send email",
      method: "POST",
      path: "/emails",
    }),
    ev(now, 151 * s, {
      id: "evt_draft_1043",
      appId: "stripe",
      sentence: "Made draft invoice #1043 for $1,240.00",
      title: "Make draft invoice #1043",
      method: "POST",
      path: "/v1/invoices",
      detail: detail({
        tookMs: 31,
        idempotencyKey: "inv-1043-1",
        sent: "customer=cus_8Kd2\ncollection_method=charge_automatically\nauto_advance=false",
        answered: json({ id: "in_1043", object: "invoice", status: "draft", amount_due: 124000, customer: "cus_8Kd2" }),
      }),
    }),

    /* ---------- Earlier today: the ones in the mockups ---------- */
    ev(now, 200 * s, {
      appId: "stripe",
      sentence: "Added a line to invoice #1043",
      title: "Add a line to invoice #1043",
      method: "POST",
      path: "/v1/invoiceitems",
      detail: detail({
        sent: "invoice=in_1043\ncustomer=cus_8Kd2\namount=124000\ndescription=Spring cleanup",
        answered: json({ id: "ii_6Tq", object: "invoiceitem", invoice: "in_1043", amount: 124000 }),
      }),
    }),
    ev(now, 205 * s, {
      appId: "stripe",
      sentence: "Looked up Maple Ridge HOA",
      title: "Look up Maple Ridge HOA",
      method: "GET",
      path: "/v1/customers/cus_8Kd2",
      detail: detail({
        tookMs: 12,
        sent: "(no body)",
        answered: json({ id: "cus_8Kd2", object: "customer", name: "Maple Ridge HOA", email: "board@mapleridge.example" }),
      }),
    }),
    ev(now, 1550 * s, {
      appId: "stripe",
      sentence: "Started saving a card",
      title: "Start saving a card",
      method: "POST",
      path: "/v1/setup_intents",
      detail: detail({
        sent: "customer=cus_8Kd2\nusage=off_session",
        answered: json({ id: "seti_2Ln", object: "setup_intent", status: "requires_payment_method", customer: "cus_8Kd2" }),
      }),
    }),
    ev(now, 1578 * s, {
      appId: "stripe",
      sentence: "Read saved card ending 0341",
      title: "Read saved card ending 0341",
      method: "GET",
      path: "/v1/payment_methods/pm_0341",
      detail: detail({
        tookMs: 9,
        sent: "(no body)",
        answered: json({ id: "pm_0341", object: "payment_method", card: { brand: "visa", last4: "0341", exp_month: 4, exp_year: 2027 } }),
      }),
    }),
    ev(now, 11640 * s, {
      appId: "stripe",
      sentence: "Refunded $80.00 on invoice #1037",
      title: "Refund $80.00 on invoice #1037",
      method: "POST",
      path: "/v1/refunds",
      detail: detail({
        sent: "charge=ch_3Pa1037\namount=8000",
        answered: json({ id: "re_1Rf", object: "refund", amount: 8000, charge: "ch_3Pa1037", status: "succeeded" }),
      }),
    }),
    ev(now, 12320 * s, {
      id: "evt_abc_prices",
      appId: "abc-supply",
      sentence: "Looked up prices for 3 shingle bundles",
      title: "Look up prices",
      method: "GET",
      path: "/api/product/v1/items/RF-30-CHAR",
      status: { text: "200 · 3.1 s", tone: "warn" },
      httpStatus: 200,
    }),
    ev(now, 14470 * s, {
      appId: "stripe",
      sentence: "Listed payouts",
      title: "List payouts",
      method: "GET",
      path: "/v1/payouts",
      detail: detail({ sent: "(no body)", answered: json({ object: "list", data: [{ id: "po_1Ax", amount: 312000, status: "paid" }], has_more: false }) }),
    }),
    ev(now, 14485 * s, {
      appId: "stripe",
      sentence: "Listed balance changes",
      title: "List balance changes",
      method: "GET",
      path: "/v1/balance_transactions",
      detail: detail({ sent: "(no body)", answered: json({ object: "list", data: [{ id: "txn_1Bc", amount: 312000, type: "payout" }], has_more: false }) }),
    }),
    ev(now, 15510 * s, {
      id: "evt_fal_1",
      appId: "fal",
      tag: "other", // the Activity "AI" filter is the chat assistants only
      sentence: "Traced the roof outline on 1 photo",
      title: "Trace roof outline",
      method: "POST",
      path: "/fal-ai/sam-3",
    }),
    ev(now, 16580 * s, {
      appId: "stripe",
      sentence: "Looked for invoice in_0999, which doesn't exist",
      title: "Read invoice in_0999 (no such invoice)",
      method: "GET",
      path: "/v1/invoices/in_0999",
      status: { text: "404", tone: "error" },
      detail: detail({
        tookMs: 8,
        sent: "(no body)",
        answered: json({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such invoice: 'in_0999'" } }),
        whyFailed: { text: "That invoice was never made in this sandbox.", linkLabel: "See saved data", to: "/services/stripe?tab=data" },
      }),
    }),
    ev(now, 17190 * s, {
      id: "evt_google_1",
      appId: "google",
      part: "calendar",
      sentence: "Read 14 events from the office calendar",
      title: "Read calendar events",
      method: "GET",
      path: "/calendar/v3/calendars/primary/events",
    }),
    ev(now, 18270 * s, {
      id: "evt_twilio_1",
      appId: "twilio",
      sentence: "Texted a visit reminder to (555) 010-2290",
      title: "Text (555) 010-2290",
      method: "POST",
      path: "/2010-04-01/Accounts/AC00…/Messages.json",
      status: ok(201),
    }),
  ];

  /* ---------- Filler. Keeps the totals at the numbers in the mockups. ---------- */
  const rand = rng(1043);
  const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)] as T;
  const ageBetween = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 60) * s; // minutes, jittered by the minute
  const EARLY = [330, 560]; // 5.5h to 9.3h ago, always before the mockup rows

  const names = ["Dana Whitfield", "Maple Ridge HOA", "Ortega Landscaping", "Pine Court Dental", "Harbor Street Bakery", "Redwood Plumbing", "Sun Valley Storage", "K. Nakamura"];
  const phones = ["(555) 010-4471", "(555) 010-2290", "(555) 010-8812", "(555) 010-3367", "(555) 010-5504"];
  const invoiceNos = [1031, 1032, 1033, 1034, 1035, 1036, 1038, 1039, 1040, 1041];

  const gen = (n: number, fn: (i: number) => Base) => {
    for (let i = 0; i < n; i++) {
      const base = fn(i);
      events.push(ev(now, ageBetween(EARLY[0] as number, EARLY[1] as number), base));
    }
  };

  // Stripe requests: 24 in total, 10 are above. 14 more.
  gen(14, (i) => {
    const inv = invoiceNos[i % invoiceNos.length] as number;
    const who = pick(names);
    const pool: Base[] = [
      { appId: "stripe", sentence: `Listed customers (${3 + (i % 5)} found)`, title: "List customers", method: "GET", path: "/v1/customers" },
      { appId: "stripe", sentence: `Read invoice #${inv}`, title: `Read invoice #${inv}`, method: "GET", path: `/v1/invoices/in_${inv}` },
      { appId: "stripe", sentence: `Made draft invoice #${inv} for $${(200 + i * 35).toLocaleString()}.00`, title: `Make draft invoice #${inv}`, method: "POST", path: "/v1/invoices" },
      { appId: "stripe", sentence: `Paid invoice #${inv}, ${who}`, title: `Pay invoice #${inv}`, method: "POST", path: `/v1/invoices/in_${inv}/pay` },
      { appId: "stripe", sentence: `Looked up ${who}`, title: `Look up ${who}`, method: "GET", path: `/v1/customers/cus_${(7000 + i * 13).toString(36)}` },
    ];
    return pick(pool);
  });

  // Stripe webhook rows: 17 more, 1 above, for 18.
  const hooks = ["invoice.paid", "invoice.finalized", "payment_intent.succeeded", "charge.succeeded", "customer.created", "invoice.created", "payout.paid", "setup_intent.succeeded"];
  gen(17, (i) => {
    const name = hooks[i % hooks.length] as string;
    return {
      appId: "stripe",
      kind: "webhook",
      sentence: `Sent ${name} to your app. It answered 200.`,
      title: name,
      method: "POST",
      path: "/api/webhooks/stripe",
      lineOverride: `Stripe webhook · → ${WEBHOOK_TARGET} ${name}`,
    };
  });

  gen(5, (i) => ({
    appId: "twilio",
    sentence: `Texted a visit reminder to ${phones[(i + 1) % phones.length]}`,
    title: `Text ${phones[(i + 1) % phones.length]}`,
    method: "POST",
    path: "/2010-04-01/Accounts/AC00…/Messages.json",
    status: ok(201),
  }));

  gen(2, () => ({
    appId: "quo",
    sentence: `Texted ${pick(phones)}: “Your estimate is ready to look at.”`,
    title: "Text customer",
    method: "POST",
    path: "/v1/messages",
    status: ok(202),
  }));

  gen(10, (i) => {
    const inv = invoiceNos[i % invoiceNos.length] as number;
    return {
      appId: "resend",
      sentence: i % 3 === 0 ? `Emailed the spring schedule to ${pick(names).split(" ")[0]?.toLowerCase()}@example.com` : `Emailed invoice #${inv} to ${pick(names).split(" ")[0]?.toLowerCase()}@example.com`,
      title: "Send email",
      method: "POST",
      path: "/emails",
    };
  });

  gen(8, (i) => ({
    appId: "openai",
    sentence: pick([
      `Answered in ${(0.7 + (i % 4) * 0.3).toFixed(1)} s with a short summary`,
      `Wrote a customer reply in ${(1 + (i % 3) * 0.4).toFixed(1)} s`,
      "Turned a voice note into an estimate",
    ]),
    title: "Chat completion",
    method: "POST",
    path: "/v1/chat/completions",
  }));

  gen(13, (i) => ({
    appId: "anthropic",
    sentence: pick([
      `Assistant answered in ${(0.9 + (i % 5) * 0.2).toFixed(1)} s`,
      `Assistant answered in ${(1.1 + (i % 4) * 0.3).toFixed(1)} s and asked to run find_client`,
      `Assistant streamed ${(120 + i * 17).toString()} words in ${(2 + (i % 3)).toString()} s`,
    ]),
    title: "Message",
    method: "POST",
    path: "/v1/messages",
  }));

  // Google: 5 in all (the calendar read above, then four more), spread over the parts so each has something to show.
  const googleFiller: Base[] = [
    { appId: "google", part: "signin", sentence: "Signed in dana@example.com with Google", title: "Sign in", method: "POST", path: "/oauth2/v4/token" },
    { appId: "google", part: "calendar", sentence: "Added “Estimate: Pine Court” to the office calendar", title: "Add calendar event", method: "POST", path: "/calendar/v3/calendars/primary/events" },
    { appId: "google", part: "gemini", sentence: "Gemini summarized an estimate in 1.4 s", title: "Generate content", method: "POST", path: "/v1beta/models/gemini-2.5-flash:generateContent" },
    { appId: "google", part: "maps", sentence: "Found 14 Orchard Lane, Maple Ridge", title: "Geocode an address", method: "GET", path: "/maps/api/geocode/json" },
  ];
  gen(4, (i) => googleFiller[i] as Base);

  gen(2, () => ({
    appId: "cloudflare",
    sentence: pick(["Found zone example.com", "Listed 4 DNS records for example.com"]),
    title: "Cloudflare request",
    method: "GET",
    path: pick(["/client/v4/zones", "/client/v4/zones/z_51a/dns_records"]),
  }));

  gen(2, () => ({
    appId: "abc-supply",
    sentence: pick(["Looked up prices for 2 ridge cap bundles", "Checked stock for 12 squares of underlayment"]),
    title: "Look up prices",
    method: "GET",
    path: "/api/product/v1/items/RF-RC-GRY",
  }));

  // Every request keeps what was sent, what the fake answered, and how long it took (handoff, first-build notes).
  return events.map((e) => (e.detail ? e : { ...e, detail: autoDetail(e) })).sort((a, b) => b.at - a.at);
}

/* ---------- Stripe: saved data ---------- */
export function buildStripeData(): SavedCollection[] {
  return [
    {
      id: "customers",
      label: "Customers",
      records: [
        { id: "cus_8Kd2", primary: "Maple Ridge HOA", secondary: "board@mapleridge.example", meta: "Card ending 0341" },
        { id: "cus_4Fh9", primary: "Dana Whitfield", secondary: "dana@example.com", meta: "Card ending 4242" },
        { id: "cus_2Lm7", primary: "Ortega Landscaping", secondary: "office@ortega.example", meta: "No saved card" },
        { id: "cus_9Qa1", primary: "Pine Court Dental", secondary: "billing@pinecourt.example", meta: "Card ending 1881", tone: "warn" },
        { id: "cus_5Wr3", primary: "Harbor Street Bakery", secondary: "hello@harborstreet.example", meta: "Card ending 0005" },
        { id: "cus_7Tn6", primary: "Redwood Plumbing", secondary: "accounts@redwood.example", meta: "Card expired", tone: "error" },
        { id: "cus_3Vb8", primary: "Sun Valley Storage", secondary: "pay@sunvalley.example", meta: "Card ending 9995" },
        { id: "cus_6Zx4", primary: "K. Nakamura", secondary: "k.nakamura@example.com", meta: "No saved card" },
      ],
    },
    {
      id: "invoices",
      label: "Invoices",
      records: [
        { id: "in_1043", primary: "Invoice #1043", secondary: "Maple Ridge HOA", meta: "$1,240.00 · Open", tone: "warn" },
        { id: "in_1042", primary: "Invoice #1042", secondary: "Dana Whitfield", meta: "$315.00 · Paid" },
        { id: "in_1041", primary: "Invoice #1041", secondary: "Pine Court Dental", meta: "$690.00 · Open", tone: "warn" },
        { id: "in_1040", primary: "Invoice #1040", secondary: "Harbor Street Bakery", meta: "$180.00 · Paid" },
        { id: "in_1039", primary: "Invoice #1039", secondary: "Redwood Plumbing", meta: "$2,050.00 · Past due", tone: "error" },
        { id: "in_1037", primary: "Invoice #1037", secondary: "Sun Valley Storage", meta: "$480.00 · Refunded $80.00" },
      ],
    },
    {
      id: "cards",
      label: "Saved cards",
      records: [
        { id: "pm_0341", primary: "Visa ending 0341", secondary: "Maple Ridge HOA", meta: "Expires 04/27" },
        { id: "pm_4242", primary: "Visa ending 4242", secondary: "Dana Whitfield", meta: "Expires 09/28" },
        { id: "pm_1881", primary: "Mastercard ending 1881", secondary: "Pine Court Dental", meta: "Expires 12/26", tone: "warn" },
        { id: "pm_0005", primary: "Amex ending 0005", secondary: "Harbor Street Bakery", meta: "Expires 02/29" },
        { id: "pm_9995", primary: "Visa ending 9995", secondary: "Redwood Plumbing", meta: "Expired 08/26", tone: "error" },
      ],
    },
    {
      id: "payouts",
      label: "Payouts",
      records: [
        { id: "po_1Ax", primary: "$3,120.00", secondary: "To the bank ending 6789", meta: "Paid" },
        { id: "po_0Zq", primary: "$2,480.50", secondary: "To the bank ending 6789", meta: "Paid" },
      ],
    },
  ];
}

/* ---------- Customer phones (Quo and Twilio) ---------- */
export function buildPhones(now: number): Phone[] {
  const at = (minsAgo: number) => now - minsAgo * m;
  // Monday 4:02 PM of this week, or three days back if that lands oddly.
  const d = new Date(now);
  const monday = new Date(d);
  monday.setHours(16, 2, 0, 0);
  const back = ((d.getDay() + 6) % 7) || 3; // days since Monday; if today is Monday use 3
  monday.setDate(d.getDate() - back);
  const mon = monday.getTime();

  return [
    {
      id: "ph_dana",
      name: "Dana Whitfield",
      number: "(555) 010-4471",
      unread: false,
      optedOut: false,
      nextOutcome: "delivered",
      tint: "teal",
      textsFromApp: 3,
      repliesSent: 2,
      messages: [
        { id: "m1", from: "app", text: "Hi Dana, thanks for booking with Maple Crew!", at: mon, status: "" },
        { id: "m2", from: "app", text: "Reply YES to confirm Tuesday at 9 AM.", at: mon + 20 * s, status: "Delivered" },
        { id: "m3", from: "you", text: "YES", at: mon + 4 * m, status: "Sent · your app answered 200" },
        { id: "m4", from: "app", text: "Great, you are confirmed for Tuesday at 9 AM. See you then!", at: mon + 4 * m + 12 * s, status: "Delivered" },
        { id: "m5", from: "you", attachment: { name: "gate.jpg", size: "1.2 MB" }, at: at(3), status: "" },
        { id: "m6", from: "you", text: "Gate code is 4512. The dog is friendly.", at: at(3) + 8 * s, status: "Sent · your app answered 200" },
        { id: "m7", from: "app", text: "Thanks! Your crew is about 15 minutes away.", at: at(1), status: "Delivered" },
      ],
    },
    {
      id: "ph_ortega",
      name: "Ortega Landscaping",
      number: "(555) 010-2290",
      unread: true,
      optedOut: false,
      nextOutcome: "delivered",
      tint: "amber",
      textsFromApp: 1,
      repliesSent: 0,
      messages: [{ id: "m1", from: "app", text: "Reminder: your visit is tomorrow between 9 and 11 AM.", at: at(309), status: "Delivered" }],
    },
    {
      id: "ph_unknown",
      name: "(555) 010-8812",
      number: "(555) 010-8812",
      unread: false,
      optedOut: true,
      nextOutcome: "delivered",
      tint: "slate",
      textsFromApp: 1,
      repliesSent: 1,
      messages: [
        { id: "m1", from: "app", text: "Maple Crew: your estimate is ready. Reply STOP to opt out.", at: at(26 * 60), status: "Delivered" },
        { id: "m2", from: "you", text: "STOP", at: at(26 * 60 - 3), status: "Sent · your app answered 200" },
      ],
    },
    {
      id: "ph_maple",
      name: "Maple Ridge HOA",
      number: "(555) 010-3367",
      unread: false,
      optedOut: false,
      nextOutcome: "delivered",
      tint: "violet",
      textsFromApp: 1,
      repliesSent: 0,
      messages: [{ id: "m1", from: "app", text: "Your estimate is ready to look at.", at: mon + 40 * m, status: "Delivered" }],
    },
  ];
}

/* ---------- Starting data ---------- */
export const SEEDS: SeedInfo[] = [
  { id: "empty", name: "Empty", blurb: "No clients, cards or invoices. For trying first-run setup.", short: "No clients, cards or invoices.", builtin: true },
  { id: "busy-spring-week", name: "Busy spring week", blurb: "40 clients, 12 open invoices, 9 saved cards, 6 texts waiting for a reply.", short: "40 clients, 12 open invoices, 6 texts waiting.", builtin: true },
  { id: "card-trouble", name: "Card trouble", blurb: "5 clients whose saved cards are expired or will be declined.", short: "5 clients with expired or declining cards.", builtin: true },
];

/* ---------- Setup ---------- */
export const SANDBOXES: Sandbox[] = [
  // The values the Connect mockup shows: lk_secret_\u2022\u2022\u2022\u20224f2a, lk_public_7Hq2Xc9Lm4Rt, whsec_\u2022\u2022\u2022\u20229b1d.
  makeSandbox("main", { secretKey: "lk_secret_9c1e07b35d824f2a", publicKey: "lk_public_7Hq2Xc9Lm4Rt", webhookSecrets: { stripe: "whsec_a41f6c82e09b1d" }, stable: true, usedBy: "this computer", appsOn: 10, active: true }),
  makeSandbox("invoice-redesign", { stable: true, usedBy: "worktree", appsOn: 6, active: true }),
  makeSandbox("quo-fixes", { stable: true, usedBy: "worktree", appsOn: 4, active: true }),
  makeSandbox("ci", { stable: true, usedBy: "empties every run", empties: true, appsOn: 3, active: false }),
];

export const PEOPLE: Person[] = [
  { id: "p1", name: "Alex Morgan", email: "alex@example.com", owner: true, lastSeen: "Active now" },
  { id: "p2", name: "Sam Rivera", email: "sam@example.com", lastSeen: "Yesterday" },
  { id: "p3", name: "Jo Park", email: "jo@example.com", lastSeen: "3 days ago" },
];

export const DEFAULT_WEBHOOK_HOSTS = ["localhost:8787", "127.0.0.1:8787"];

/* ---------- Test inbox ---------- */
const mail = (body: string, cta?: string) => `<!doctype html><html><body style="margin:0;padding:32px 28px;background:#ffffff;color:#1a1a17;font:15px/1.55 -apple-system,'Helvetica Neue',Arial,sans-serif"><div style="max-width:520px;margin:0 auto"><div style="font-weight:700;font-size:15px;margin-bottom:22px">Maple Crew</div>${body}${cta ? `<p style="margin:26px 0 8px"><a href="#" style="display:inline-block;background:#1a1a17;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">${cta}</a></p>` : ""}<p style="margin:30px 0 0;color:#8a867d;font-size:12.5px">Maple Crew · 14 Orchard Lane</p></div></body></html>`;
const plain = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+\n/g, "\n").trim();

export function buildEmails(now: number): Email[] {
  const mk = (id: string, to: string, subject: string, ageS: number, bodyHtml: string, cta?: string, status: Email["status"] = "delivered"): Email => {
    const html = mail(bodyHtml, cta);
    return { id, appId: "resend", from: "Maple Crew <hello@maplecrew.example>", to, subject, at: now - ageS * s, html, text: plain(bodyHtml) + (cta ? `\n\n${cta}: https://maplecrew.example/pay` : ""), status };
  };
  return [
    mk("em_1043", "dana@example.com", "Invoice #1043 from Maple Crew", 80, `<p>Hi Dana,</p><p>Here is invoice <b>#1043</b> for <b>$1,240.00</b>. It covers the spring cleanup at Maple Ridge HOA, due Friday.</p>`, "View and pay invoice"),
    mk("em_confirm", "ortega@example.com", "Your visit is confirmed for Tuesday", 1900, `<p>Hi Ortega Landscaping,</p><p>Your visit is booked for <b>Tuesday between 9 and 11 AM</b>. Reply to this email if anything changes.</p>`),
    mk("em_sched", "board@mapleridge.example", "The spring schedule", 5400, `<p>Hello,</p><p>The spring schedule is attached below. Crews start at the north gate and work south.</p><ul><li>Mon: front entrance</li><li>Tue: pool area</li><li>Wed: north gate</li></ul>`),
    mk("em_reset", "k.nakamura@example.com", "Reset your password", 9000, `<p>Someone asked to reset the password on your Maple Crew account. If that was you, use the button below. It works for 30 minutes.</p>`, "Choose a new password"),
    mk("em_1041", "billing@pinecourt.example", "Invoice #1041 is due", 13200, `<p>Hi Pine Court Dental,</p><p>Invoice <b>#1041</b> for <b>$690.00</b> is due today.</p>`, "Pay now", "bounced"),
  ];
}
