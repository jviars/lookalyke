/**
 * What each demo request looked like: what the app sent, what the fake answered, how long it took. Ported from the
 * dashboard's `data/bodies.ts`, so the demo's Activity detail reads like the mockups. Only used by demo mode.
 */
import { deriveHex } from "./ids.js";

const j = (o: unknown) => JSON.stringify(o, null, 2);
const NONE = "(no body)";

export interface BodySource {
  id: string;
  appId: string;
  method: string;
  path: string;
  sentence: string;
  title: string;
  statusText: string;
  status: number | null;
}

/** A stable number in [lo, hi] for this id, so a request always shows the same duration. */
const within = (seed: string, lo: number, hi: number) => lo + (parseInt(deriveHex(seed, 6), 16) % (hi - lo + 1));

const TYPICAL_MS: Record<string, [number, number]> = {
  stripe: [14, 62],
  twilio: [82, 146],
  quo: [58, 118],
  resend: [64, 132],
  openai: [820, 1480],
  anthropic: [900, 1700],
  fal: [1900, 3400],
  google: [36, 112],
  cloudflare: [38, 96],
  "abc-supply": [110, 320],
};

const phoneIn = (s: string) => /\(\d{3}\) \d{3}-\d{4}/.exec(s)?.[0];
const quoted = (s: string) => /\u201c([^\u201d]+)\u201d/.exec(s)?.[1];
const emailIn = (s: string) => /[\w.+-]+@[\w-]+\.[\w.-]+/.exec(s)?.[0];
const e164 = (p: string) => `+1${p.replace(/\D/g, "")}`;
const money = (s: string) => {
  const m = /\$([\d,]+(?:\.\d{2})?)/.exec(s);
  return m ? Math.round(parseFloat(m[1]!.replace(/,/g, "")) * 100) : 0;
};
const lastSegment = (path: string) => path.split("/").filter(Boolean).pop() ?? "";

/** Seconds named in the row ("answered in 1.2 s", "200 \u00b7 3.1 s"), as milliseconds. */
function namedDuration(e: BodySource): number | null {
  const m = /(?:in |\u00b7 )(\d+(?:\.\d+)?) s\b/.exec(`${e.sentence} ${e.statusText}`);
  return m ? Math.round(parseFloat(m[1]!) * 1000) : null;
}

function bodies(e: BodySource): { sent: string; answered: string } {
  const failed = (e.status ?? 200) >= 400;
  const text = quoted(e.sentence);
  const phone = phoneIn(e.sentence);
  switch (e.appId) {
    case "stripe": {
      const cents = money(e.sentence);
      if (e.method === "GET" && /\/v1\/customers$/.test(e.path)) return { sent: NONE, answered: j({ object: "list", url: "/v1/customers", has_more: false, data: [{ id: "cus_8Kd2", object: "customer", name: "Maple Ridge HOA" }, { id: "cus_4Fh9", object: "customer", name: "Dana Whitfield" }] }) };
      if (e.method === "GET" && /\/v1\/customers\//.test(e.path)) return { sent: NONE, answered: j({ id: lastSegment(e.path), object: "customer", name: e.sentence.replace(/^Looked up /, ""), livemode: false }) };
      if (e.method === "GET" && /\/v1\/invoices\//.test(e.path)) return { sent: NONE, answered: j({ id: lastSegment(e.path), object: "invoice", status: "open", currency: "usd", amount_due: cents || 31500 }) };
      if (e.method === "POST" && /\/v1\/invoices$/.test(e.path)) return { sent: "customer=cus_8Kd2\ncollection_method=charge_automatically\nauto_advance=false", answered: j({ id: `in_${lastSegment(e.id).slice(-4)}`, object: "invoice", status: "draft", currency: "usd", amount_due: cents || 31500, customer: "cus_8Kd2" }) };
      if (e.method === "POST" && /\/pay$/.test(e.path)) return { sent: "payment_method=pm_4242\noff_session=true", answered: j({ id: e.path.split("/")[3], object: "invoice", status: "paid", paid: true, amount_paid: cents || 31500 }) };
      return { sent: e.method === "GET" ? NONE : "(form fields)", answered: j({ object: "list", data: [], has_more: false }) };
    }
    case "twilio": {
      const to = phone ? e164(phone) : "+15550102290";
      const body = text ?? "Reminder: your visit is tomorrow between 9 and 11 AM.";
      return { sent: `To=${to}\nFrom=+15550100199\nBody=${body}`, answered: j({ sid: `SM${deriveHex(e.id, 32)}`, account_sid: `AC${deriveHex("acct", 32)}`, status: "queued", direction: "outbound-api", to, from: "+15550100199", body, num_segments: "1" }) };
    }
    case "quo": {
      const to = phone ? e164(phone) : "+15550104471";
      const content = text ?? "Your estimate is ready to look at.";
      return { sent: j({ content, from: "+15550100100", to: [to] }), answered: j({ data: { id: `AC${deriveHex(e.id, 24)}`, to: [to], from: "+15550100100", text: content, direction: "outgoing", status: "queued" } }) };
    }
    case "resend": {
      const to = emailIn(e.sentence) ?? "dana@example.com";
      const inv = /invoice #(\d+)/i.exec(e.sentence);
      const subject = inv ? `Invoice #${inv[1]} from Maple Crew` : /schedule/i.test(e.sentence) ? "The spring schedule" : "A note from Maple Crew";
      return { sent: j({ from: "Maple Crew <hello@maplecrew.example>", to: [to], subject, html: `<p>${subject}</p>` }), answered: j({ id: `${deriveHex(e.id, 8)}-${deriveHex(`${e.id}b`, 4)}-${deriveHex(`${e.id}c`, 4)}-${deriveHex(`${e.id}d`, 12)}` }) };
    }
    case "anthropic": {
      const tool = /find_client/.test(e.sentence);
      return {
        sent: j({ model: "claude-sonnet-5-5", max_tokens: 1024, messages: [{ role: "user", content: "Is Dana Whitfield one of our clients, and what does she owe?" }], ...(tool ? { tools: [{ name: "find_client", description: "Look up a client by name" }] } : {}) }),
        answered: j({
          id: `msg_${deriveHex(e.id, 20)}`,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: tool ? [{ type: "tool_use", id: `toolu_${deriveHex(e.id, 12)}`, name: "find_client", input: { name: "Dana Whitfield" } }] : [{ type: "text", text: "Dana Whitfield has one open invoice, #1043, for $1,240.00." }],
          stop_reason: tool ? "tool_use" : "end_turn",
          usage: { input_tokens: 412, output_tokens: tool ? 58 : 36 },
        }),
      };
    }
    case "openai":
      return {
        sent: j({ model: "gpt-6.1-terra", messages: [{ role: "system", content: "You help a small service business." }, { role: "user", content: "Summarize this week's open invoices." }] }),
        answered: j({ id: `chatcmpl-${deriveHex(e.id, 16)}`, object: "chat.completion", model: "gpt-6.1-terra", choices: [{ index: 0, message: { role: "assistant", content: "Twelve invoices are open, $9,420.00 in total." }, finish_reason: "stop" }], usage: { prompt_tokens: 61, completion_tokens: 14, total_tokens: 75 } }),
      };
    case "google":
      if (/token/.test(e.path)) return { sent: "grant_type=authorization_code\ncode=4/0AX4XfWh\nredirect_uri=http://127.0.0.1:8787/api/auth/google/callback", answered: j({ access_token: `ya29.${deriveHex(e.id, 24)}`, expires_in: 3599, token_type: "Bearer", scope: "openid email calendar.readonly" }) };
      if (/gemini|v1beta/.test(e.path)) return { sent: j({ contents: [{ parts: [{ text: "Summarize this estimate." }] }] }), answered: j({ candidates: [{ content: { role: "model", parts: [{ text: "A spring cleanup for Pine Court, about $690.00." }] }, finishReason: "STOP" }] }) };
      if (/maps/.test(e.path)) return { sent: "address=14 Orchard Lane, Maple Ridge", answered: j({ status: "OK", results: [{ formatted_address: "14 Orchard Lane, Maple Ridge, BC", geometry: { location: { lat: 49.219, lng: -122.598 } } }] }) };
      return { sent: NONE, answered: j({ kind: "calendar#events", summary: "Office", items: [{ id: "evt1", summary: "Crew meeting" }, { id: "evt2", summary: "Estimate: Pine Court" }] }) };
    case "cloudflare":
      if (e.method === "POST") return { sent: j({ type: "CNAME", name: "app", content: "maplecrew.example", ttl: 1, proxied: true }), answered: failed ? j({ success: false, errors: [{ code: e.status ?? 500, message: "Unavailable" }], result: null }) : j({ success: true, result: { id: "r_88c", type: "CNAME", name: "app.example.com" } }) };
      return { sent: NONE, answered: j({ success: true, result: [{ id: "z_51a", name: "example.com", status: "active" }], result_info: { page: 1, count: 1 } }) };
    case "abc-supply":
      return {
        sent: j({ shipToNumber: "7654321-001", branchNumber: "1124", purpose: "estimating", lines: [{ id: "1", itemNumber: "RF-30-CHAR", quantity: 3, uom: "BD" }] }),
        answered: j({ shipToNumber: "7654321-001", branchNumber: "1124", purpose: "estimating", lines: [{ id: "1", itemNumber: "RF-30-CHAR", quantity: 3, uom: "BD", unitPrice: 38.5, currency: { code: "USD", symbol: "$" }, status: { code: "OK", message: "Priced Successfully" } }] }),
      };
    case "fal":
      return { sent: j({ image_url: "https://files.example/roof-1.jpg", prompt: "roof outline" }), answered: j({ image: { url: "https://files.example/roof-1-mask.png", width: 1280, height: 960 }, masks: [{ score: 0.93 }], timings: { inference: 2.1 } }) };
    default:
      return { sent: e.method === "GET" ? NONE : j({}), answered: j({ ok: true }) };
  }
}

/** The request and answer bodies, how long it took, and the idempotency key a Stripe write would carry. */
export function detailFor(e: BodySource): { sent: string; answered: string; tookMs: number; idem?: string } {
  const [lo, hi] = TYPICAL_MS[e.appId] ?? [30, 120];
  const b = bodies(e);
  return {
    ...b,
    tookMs: namedDuration(e) ?? within(e.id, lo, hi),
    idem: e.appId === "stripe" && e.method === "POST" ? `${lastSegment(e.path.replace(/\/pay$/, ""))}-${within(e.id, 1, 4)}` : undefined,
  };
}
