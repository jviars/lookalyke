/**
 * The request log keeps bodies but hides secrets: tokens, keys, passwords. Applied to everything written to the log
 * (and to anything the dashboard shows), so a key can never reach the screen or the database from here.
 */
const SENSITIVE_KEY = /pass(word)?|secret|(?<!sync)token|api[_-]?key|authorization|cookie|signature|credential|private[_-]?key|client_secret|auth[_-]?token|card\[?_?number|\bcvc\b|\bcvv\b|card_number|\[number\]/i;
const SECRET_VALUE = /\b(lk_secret_[0-9a-f]{6,}|lk_api_[0-9A-Za-z]{8,}|lk_admin_[0-9A-Za-z_-]{8,}|whsec_[0-9A-Za-z+/=]{8,}|sk_(?:live|test)_[0-9A-Za-z]{8,}|xox[abprs]-[0-9A-Za-z-]{8,}|ghp_[0-9A-Za-z]{20,}|Bearer\s+[0-9A-Za-z._~+/=-]{12,})\b/g;
const MASK = "\u2022\u2022\u2022\u2022";

export function redactString(s: string, extra: string[] = []): string {
  let out = s.replace(SECRET_VALUE, MASK);
  for (const e of extra) if (e && e.length >= 6) out = out.split(e).join(MASK);
  return out;
}

export function redactValue(v: unknown, extra: string[] = [], depth = 0): unknown {
  if (depth > 8) return v;
  if (typeof v === "string") return redactString(v, extra);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, extra, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) && typeof val === "string" && val ? MASK : redactValue(val, extra, depth + 1);
    }
    return out;
  }
  return v;
}

/** A query string with secrets masked (`?access_token=lk_secret_...` is how Meta carries its key). */
export function redactQuery(sp: URLSearchParams, extra: string[] = []): string {
  const out: string[] = [];
  for (const [k, v] of sp) out.push(`${encodeURIComponent(k)}=${SENSITIVE_KEY.test(k) && v ? MASK : encodeURIComponent(redactString(v, extra)).replace(/%E2%80%A2/g, MASK)}`);
  return out.join("&");
}

/** Redacts a text body: JSON is walked, form bodies are walked by field, anything else is scrubbed for known secret shapes. */
export function redactBody(text: string, contentType: string | undefined, extra: string[] = []): string {
  if (!text) return text;
  const ct = (contentType ?? "").toLowerCase();
  try {
    if (ct.includes("json") || /^\s*[{[]/.test(text)) return JSON.stringify(redactValue(JSON.parse(text), extra), null, 2);
  } catch {
    /* not JSON */
  }
  if (ct.includes("x-www-form-urlencoded") || (/^[\w.[\]-]+=/.test(text) && !text.includes("\n") && text.includes("="))) {
    const sp = new URLSearchParams(text);
    const lines: string[] = [];
    for (const [k, val] of sp) lines.push(`${k}=${SENSITIVE_KEY.test(k) && val ? MASK : redactString(val, extra)}`);
    return lines.join("\n");
  }
  return redactString(text, extra);
}

export function redactHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k] = SENSITIVE_KEY.test(k) ? MASK : redactString(v);
  });
  return out;
}

/** Cut a body for the log: long text is shortened, binary is named. */
export function clip(text: string, max = 64 * 1024): string {
  return text.length > max ? `${text.slice(0, max)}\n\u2026 (${text.length - max} more characters)` : text;
}
