/**
 * The pages a real Stripe account links to: the hosted invoice (`hosted_invoice_url`, with its PDF), the receipt
 * (`receipt_url`) and Checkout (`checkout.session.url`). Each says plainly that it is Lookalyke's fake, never copies
 * Stripe's look, and takes a test card number instead of a real one.
 *
 * They carry no key: the address names the sandbox (`/i/<sandbox>/<token>`), and the token (or the session or charge id)
 * is what you need to know. See `open` in index.ts.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { cardFrom } from "./cards.js";
import { completeCheckout } from "./checkout.js";
import { insertPaymentMethod } from "./cards.js";
import { confirmIntent } from "./payments.js";
import { cardLabel, invNo, who } from "./render.js";
import { esc, htmlResponse, safeRedirect } from "../kit.js";
import type { Rec, StripeState } from "./state.js";
import { byId, money, StripeError } from "./util.js";
import { readBody } from "../../define-app.js";

const CSS = `
:root{color-scheme:light dark;--bg:#f4f1ea;--card:#fffdf8;--ink:#1f1d19;--mute:#6b665c;--line:#d9d3c5;--accent:#b4531a;--soft:#efe9db;--bad:#b3261e;--good:#1b7a43}
@media(prefers-color-scheme:dark){:root{--bg:#16150f;--card:#1f1d16;--ink:#f1ede2;--mute:#a49d8c;--line:#37342a;--accent:#e08a4b;--soft:#2a271e;--bad:#ff8a80;--good:#6fd39b}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:560px;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.bar{display:flex;align-items:center;gap:10px;padding:12px 18px;background:var(--soft);border-bottom:1px solid var(--line);font-size:13px;font-weight:600}
.bar b{color:var(--accent)}
.pill{margin-left:auto;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;border:1px solid var(--accent);color:var(--accent);border-radius:999px;padding:1px 8px}
.body{padding:20px 18px}
h1{font-size:20px;margin:0 0 4px}
p{margin:0 0 12px;color:var(--mute)}
table{width:100%;border-collapse:collapse;margin:12px 0}
td,th{padding:8px 0;border-bottom:1px solid var(--line);text-align:left;font-weight:400}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.total td{font-weight:700;border-bottom:0}
.tag{display:inline-block;font-size:12px;font-weight:700;border-radius:999px;padding:1px 10px;background:var(--soft)}
.tag.paid{color:var(--good)}.tag.void,.tag.uncollectible{color:var(--mute)}.tag.open{color:var(--accent)}
label{display:block;font-weight:600;margin:12px 0 4px}
input[type=text],input[type=email]{width:100%;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:700;cursor:pointer}
.err{margin:12px 0;padding:10px 12px;border:1px solid var(--bad);border-radius:8px;color:var(--bad)}
.ok{margin:12px 0;padding:10px 12px;border:1px solid var(--good);border-radius:8px;color:var(--good)}
.hint{font-size:13px;color:var(--mute)}
.hint code{font:12px ui-monospace,Menlo,monospace;color:var(--ink)}
.foot{padding:12px 18px;border-top:1px solid var(--line);font-size:12px;color:var(--mute)}
`;

function shell(title: string, inner: string, service = "invoice"): Response {
  return htmlResponse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Lookalyke \u00b7 fake Stripe ${esc(service)}</title><style>${CSS}</style></head>
<body><main aria-label="${esc(title)}">
<div class="bar"><span>Lookalyke \u00b7 <b>fake Stripe ${esc(service)}</b></span><span class="pill">Not the real thing</span></div>
${inner}
<div class="foot">This is Lookalyke's stand-in for Stripe, running on your computer. Use a test card number; nothing leaves this machine.</div>
</main></body></html>`);
}

const gone = (what: string) => {
  const res = shell(`${what} not found`, `<div class="body"><h1>${esc(what)} not found</h1><p>The address is wrong, or it was made in another sandbox.</p></div>`);
  return new Response(res.body, { status: 404, headers: res.headers });
};

const TEST_CARDS = `<p class="hint">Test cards: <code>4242 4242 4242 4242</code> works, <code>4000 0000 0000 0002</code> is declined, <code>4000 0000 0000 9995</code> has no money, <code>4000 0000 0000 0069</code> is expired.</p>`;

/** A test card typed into one of these pages. Expiry is not asked: it is three years out. */
function typedCard(lk: Lk<StripeState>, number: unknown): Rec {
  const year = new Date(lk.now()).getUTCFullYear() + 3;
  const card = cardFrom(lk, { number: String(number ?? "").trim() || "4242424242424242", exp_month: 12, exp_year: year });
  return insertPaymentMethod(lk, card);
}

const errText = (e: unknown) => (e instanceof StripeError ? e.body.message : e instanceof Error ? e.message : "Something went wrong.");

/* ------------------------------------------------------------------ */
/* A tiny PDF so `invoice_pdf` leads somewhere real                    */
/* ------------------------------------------------------------------ */

export function tinyPdf(lines: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/[\\()]/g, "\\$&").replace(/[^\x20-\x7e]/g, "?");
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 16 : 11} Tf 56 ${780 - i * 20} Td (${esc(l)}) Tj ET`).join("\n");
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

const invoiceByToken = (lk: Lk<StripeState>, token: string | undefined) => lk.state.invoices.find((i) => i._hosted === token && i.status !== "draft");

function invoicePage(lk: Lk<StripeState>, inv: Rec, base: string, message?: { kind: "err" | "ok"; text: string }): Response {
  const st = lk.state;
  const lines = ((inv._allLines ?? []) as Rec[]).map((l) => `<tr><td>${esc(l.description ?? "Item")}${l.quantity > 1 ? ` <span class="hint">\u00d7 ${l.quantity}</span>` : ""}</td><td class="n">${esc(money(l.amount, inv.currency))}</td></tr>`).join("");
  const owing = inv.status === "open";
  const due = inv.due_date ? ` \u00b7 due ${esc(new Date(inv.due_date * 1000).toISOString().slice(0, 10))}` : "";
  const form = owing
    ? `<form method="post" action="${esc(base)}/pay"><label for="card">Pay with a test card</label><input id="card" name="card_number" type="text" inputmode="numeric" autocomplete="off" value="4242 4242 4242 4242"><button type="submit">Pay ${esc(money(inv.amount_remaining, inv.currency))}</button></form>${TEST_CARDS}`
    : "";
  const note = message ? `<div class="${message.kind}">${esc(message.text)}</div>` : "";
  return shell(
    `Invoice ${invNo(inv)}`,
    `<div class="body"><h1>Invoice ${esc(invNo(inv))}</h1>
<p>${esc(st.account.name)} \u00b7 for ${esc(who(st, inv.customer))}${due} \u00b7 <span class="tag ${esc(inv.status)}">${esc(inv.status)}</span></p>
${note}<table><tbody>${lines || `<tr><td>No lines</td><td></td></tr>`}<tr class="total"><td>Amount due</td><td class="n">${esc(money(inv.amount_remaining, inv.currency))}</td></tr></tbody></table>
${form}<p><a href="${esc(base)}/pdf">Download PDF</a></p></div>`,
  );
}

export function mountHostedPages(app: FakeApp) {
  /* ----- the hosted invoice ----- */
  app.get("/i/:sbx/:token", (c) => {
    const lk = lkOf<StripeState>(c);
    const inv = invoiceByToken(lk, c.req.param("token"));
    if (!inv) return gone("Invoice");
    lk.note({ sentence: `Opened the page for invoice ${invNo(inv)}, ${who(lk.state, inv.customer)}`, title: `Open invoice ${invNo(inv)}`, tag: "payments" });
    return invoicePage(lk, inv, `${lk.appUrl}/i/${lk.sandbox.id}/${inv._hosted}`);
  });

  app.get("/i/:sbx/:token/pdf", (c) => {
    const lk = lkOf<StripeState>(c);
    const inv = invoiceByToken(lk, c.req.param("token"));
    if (!inv) return gone("Invoice");
    const st = lk.state;
    const body = tinyPdf([`Invoice ${inv.number}`, `${st.account.name} (Lookalyke fake Stripe)`, `For: ${who(st, inv.customer)}`, `Status: ${inv.status}`, ...((inv._allLines ?? []) as Rec[]).map((l) => `${l.description ?? "Item"}    ${money(l.amount, inv.currency)}`), `Amount due: ${money(inv.amount_remaining, inv.currency)}`]);
    return new Response(body as any, { headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="${inv.number}.pdf"`, "cache-control": "no-store" } });
  });

  app.post("/i/:sbx/:token/pay", async (c) => {
    const lk = lkOf<StripeState>(c);
    const inv = invoiceByToken(lk, c.req.param("token"));
    if (!inv) return gone("Invoice");
    const base = `${lk.appUrl}/i/${lk.sandbox.id}/${inv._hosted}`;
    if (inv.status !== "open") return invoicePage(lk, inv, base, { kind: "err", text: `This invoice is ${inv.status}, so it can't be paid.` });
    const form = await readBody(c);
    try {
      const pm = typedCard(lk, form.card_number);
      const pi = byId(lk.state.paymentIntents, inv._pi);
      if (!pi) return invoicePage(lk, inv, base, { kind: "err", text: "This invoice has nothing to pay." });
      pi.amount = inv.amount_remaining;
      confirmIntent(lk, pi, { payment_method: pm.id });
      return invoicePage(lk, inv, base, { kind: "ok", text: "Paid. Thank you." });
    } catch (e) {
      return invoicePage(lk, inv, base, { kind: "err", text: errText(e) });
    }
  });

  /* ----- the receipt ----- */
  app.get("/receipt/:sbx/:id", (c) => {
    const lk = lkOf<StripeState>(c);
    const ch = byId(lk.state.charges, c.req.param("id"));
    if (!ch || ch.status !== "succeeded") return gone("Receipt");
    const pm = byId(lk.state.paymentMethods, ch.payment_method);
    return shell(
      "Receipt",
      `<div class="body"><h1>Receipt for ${esc(money(ch.amount, ch.currency))}</h1><p>${esc(lk.state.account.name)} \u00b7 ${esc(new Date(ch.created * 1000).toISOString().slice(0, 10))}${ch.customer ? ` \u00b7 ${esc(who(lk.state, ch.customer))}` : ""}</p>
<table><tbody><tr><td>Paid with</td><td class="n">${esc(cardLabel(pm))}</td></tr><tr><td>Charge</td><td class="n">${esc(ch.id)}</td></tr>${ch.amount_refunded ? `<tr><td>Refunded</td><td class="n">${esc(money(ch.amount_refunded, ch.currency))}</td></tr>` : ""}</tbody></table></div>`,
      "receipt",
    );
  });

  /* ----- Checkout ----- */
  app.get("/c/pay/:sbx/:id", (c) => {
    const lk = lkOf<StripeState>(c);
    const s = byId(lk.state.checkoutSessions, c.req.param("id"));
    if (!s) return gone("Checkout page");
    return checkoutPage(lk, s);
  });

  app.post("/c/pay/:sbx/:id", async (c) => {
    const lk = lkOf<StripeState>(c);
    const s = byId(lk.state.checkoutSessions, c.req.param("id"));
    if (!s) return gone("Checkout page");
    const form = await readBody(c);
    const out = completeCheckout(lk, s, { number: form.card_number, email: typeof form.email === "string" ? form.email : undefined, name: typeof form.name === "string" ? form.name : undefined });
    if (out.error) return checkoutPage(lk, s, out.error);
    if (out.redirect && safeRedirect(out.redirect)) return new Response(null, { status: 303, headers: { location: out.redirect, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    return checkoutPage(lk, s);
  });
}

function checkoutPage(lk: Lk<StripeState>, s: Rec, error?: string): Response {
  const lines = ((s._lines ?? []) as Rec[]).map((l) => `<tr><td>${esc(l.description)}${l.quantity > 1 ? ` <span class="hint">\u00d7 ${l.quantity}</span>` : ""}</td><td class="n">${esc(money(l.amount_total, s.currency ?? "usd"))}</td></tr>`).join("");
  const total = money(s.amount_total ?? 0, s.currency ?? "usd");
  const head = `<h1>${s.mode === "subscription" ? "Subscribe" : s.mode === "setup" ? "Save a card" : "Pay"} ${s.mode === "setup" ? "" : esc(total)}</h1><p>${esc(lk.state.account.name)} \u00b7 <span class="tag ${s.status === "complete" ? "paid" : s.status === "expired" ? "void" : "open"}">${esc(s.status)}</span></p>`;
  if (s.status !== "open") return shell("Checkout", `<div class="body">${head}<p>${s.status === "complete" ? "This payment is done." : "This checkout expired."}</p></div>`, "checkout");
  const base = `${lk.appUrl}/c/pay/${lk.sandbox.id}/${s.id}`;
  return shell(
    "Checkout",
    `<div class="body">${head}${error ? `<div class="err">${esc(error)}</div>` : ""}<table><tbody>${lines || `<tr><td>No items</td><td></td></tr>`}<tr class="total"><td>Total</td><td class="n">${esc(total)}</td></tr></tbody></table>
<form method="post" action="${esc(base)}"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="off" value="${esc(s.customer_email ?? "")}"><label for="card">Test card</label><input id="card" name="card_number" type="text" inputmode="numeric" autocomplete="off" value="4242 4242 4242 4242"><button type="submit">${s.mode === "setup" ? "Save card" : `Pay ${esc(total)}`}</button></form>${TEST_CARDS}
${s.cancel_url && safeRedirect(String(s.cancel_url)) ? `<p><a href="${esc(String(s.cancel_url))}">Cancel</a></p>` : ""}</div>`,
    "checkout",
  );
}
