/**
 * Passkeys (WebAuthn) with SimpleWebAuthn. The relying-party id is the host name the request came to (no port) and the
 * expected origin is the request's own Origin, which has already passed hostGuard and originGuard.
 *
 * A challenge lives in memory for 5 minutes, found again through a short-lived cookie, and works once.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomToken } from "./crypto.js";
import { HttpError } from "./errors.js";
import type { AccountRow, Store } from "./store.js";

const CHALLENGE_COOKIE = "lk_challenge";
const TTL_MS = 5 * 60_000;
const MAX_PENDING = 500;

interface Pending {
  challenge: string;
  kind: "register" | "login";
  accountId?: string;
  expires: number;
}

export interface RelyingParty {
  rpID: string;
  origin: string;
}

/** Where this request came to. */
export function relyingParty(c: Context, secure: boolean): RelyingParty {
  const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
  const rpID = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return { rpID, origin: c.req.header("origin") ?? `${secure ? "https" : "http"}://${host}` };
}

export class Passkeys {
  private pending = new Map<string, Pending>();

  constructor(
    private store: Store,
    private secure: boolean,
  ) {}

  private cookieOpts() {
    return { httpOnly: true, sameSite: "Lax" as const, secure: this.secure, path: "/_lookalyke", maxAge: TTL_MS / 1000 };
  }

  private remember(c: Context, p: Omit<Pending, "expires">) {
    const t = Date.now();
    for (const [k, v] of this.pending) if (v.expires < t) this.pending.delete(k);
    // Anyone can ask for options, so there is a ceiling: the oldest go first.
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    const id = randomToken(18);
    this.pending.set(id, { ...p, expires: t + TTL_MS });
    setCookie(c, CHALLENGE_COOKIE, id, this.cookieOpts());
  }

  private take(c: Context, kind: Pending["kind"]): Pending {
    const id = getCookie(c, CHALLENGE_COOKIE);
    const p = id ? this.pending.get(id) : undefined;
    if (id) this.pending.delete(id);
    deleteCookie(c, CHALLENGE_COOKIE, { path: "/_lookalyke" });
    if (!p || p.kind !== kind || p.expires < Date.now()) throw new HttpError(400, "That passkey request timed out. Start again.");
    return p;
  }

  /* ----- adding one to the signed-in person ----- */

  async registrationOptions(c: Context, account: AccountRow) {
    const rp = relyingParty(c, this.secure);
    const options = await generateRegistrationOptions({
      rpName: "Lookalyke",
      rpID: rp.rpID,
      userName: account.email,
      userDisplayName: account.name,
      userID: new TextEncoder().encode(account.id),
      attestationType: "none",
      excludeCredentials: this.store.passkeysForAccount(account.id).map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.remember(c, { challenge: options.challenge, kind: "register", accountId: account.id });
    return options;
  }

  async register(c: Context, account: AccountRow, response: RegistrationResponseJSON, label: string): Promise<{ id: string; label: string; addedAt: number }> {
    const p = this.take(c, "register");
    if (p.accountId !== account.id) throw new HttpError(400, "That passkey request was for someone else. Start again.");
    const rp = relyingParty(c, this.secure);
    let verified;
    try {
      verified = await verifyRegistrationResponse({ response, expectedChallenge: p.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true });
    } catch {
      throw new HttpError(400, "That passkey couldn't be checked. Try again.");
    }
    if (!verified.verified) throw new HttpError(400, "That passkey couldn't be checked. Try again.");
    const cred = verified.registrationInfo.credential;
    if (this.store.passkeyByCredential(cred.id)) throw new HttpError(409, "That passkey is already added.");
    return this.store.addPasskey({ accountId: account.id, credentialId: cred.id, publicKey: Buffer.from(cred.publicKey), counter: cred.counter, transports: cred.transports, label });
  }

  /* ----- signing in with one ----- */

  /** Always discoverable credentials: the browser offers the person's passkeys, and the answer never says which emails exist. */
  async loginOptions(c: Context) {
    const rp = relyingParty(c, this.secure);
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "required" });
    this.remember(c, { challenge: options.challenge, kind: "login" });
    return options;
  }

  /** The person whose passkey this is, or a refusal. */
  async login(c: Context, response: AuthenticationResponseJSON): Promise<string> {
    const p = this.take(c, "login");
    const refuse = () => new HttpError(401, "That passkey didn't work. Try again, or sign in with your password.");
    const key = typeof response?.id === "string" ? this.store.passkeyByCredential(response.id) : null;
    if (!key) throw refuse();
    const rp = relyingParty(c, this.secure);
    try {
      const out = await verifyAuthenticationResponse({
        response,
        expectedChallenge: p.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        credential: { id: response.id, publicKey: new Uint8Array(key.publicKey), counter: key.counter, transports: key.transports as any },
        requireUserVerification: true,
      });
      if (!out.verified) throw refuse();
      this.store.updatePasskeyCounter(key.id, out.authenticationInfo.newCounter);
    } catch (e) {
      throw e instanceof HttpError ? e : refuse();
    }
    return key.accountId;
  }
}
