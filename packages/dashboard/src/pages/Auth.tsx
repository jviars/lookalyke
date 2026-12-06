import { Key } from "@phosphor-icons/react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { AppTile } from "../components/AppIcon";
import { LookalykeMark } from "../components/Logo";
import { Modal } from "../components/Modal";
import { APP_BY_ID } from "../data/catalog";
import { actions, useStore } from "../data/store";
import { passkeysSupported } from "../data/webauthn";
import { GITHUB_URL } from "../lib/links";

export type AuthMode = "signin" | "first-run" | "invite";

const SAMPLE = [
  { app: "stripe", text: "Card ending 0341 was declined, invoice #1043", code: "402", tone: "red" },
  { app: "quo", text: "Texted (555) 010-4471: your crew is 15 minutes away", code: "202" },
  { app: "resend", text: "Emailed invoice #1043 to dana@example.com", code: "200" },
  { app: "anthropic", text: "Assistant answered in 1.2 s", code: "200" },
  { app: "cloudflare", text: "Set to Down, turned away 2 requests", code: "Down", tone: "red" },
] as const;

/**
 * Sign in, first run and invite share one layout: same frame and panel as the
 * app. Left half shows what Lookalyke does; the right half names the copy
 * you're signing in to (everyone hosts their own).
 */
export function Auth({ mode }: { mode: AuthMode }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const address = useStore((s) => (typeof location !== "undefined" ? location.host : s.address));
  const version = useStore((s) => s.version);
  const token = params.get("invite") ?? "";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // An invite link is good once; say so before someone fills in the form.
  const [invite, setInvite] = useState<{ createdBy: string } | "bad" | "checking" | "none">(mode === "invite" ? "checking" : "none");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [forgot, setForgot] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lit, setLit] = useState(0);

  // The sample list on the left picks out one request at a time, like Activity does.
  useEffect(() => {
    if (params.has("still") || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = setInterval(() => setLit((n) => (n + 1) % SAMPLE.length), 2800);
    return () => clearInterval(id);
  }, [params]);

  useEffect(() => {
    if (mode !== "invite") return;
    let live = true;
    actions.checkInvite(token).then((r) => live && setInvite(r ?? "bad"));
    return () => {
      live = false;
    };
  }, [mode, token]);

  const copy = {
    signin: { title: "Welcome back", cta: "Sign in", lead: "Signing in to" },
    "first-run": { title: "Set up this Lookalyke", cta: "Create the owner account", lead: "Setting up" },
    invite: { title: "You’re invited", cta: "Join this Lookalyke", lead: "Joining" },
  }[mode];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (!/^\S+@\S+\.\S+$/.test(email)) return setError("Enter the email you signed up with.");
    if (!password) return setError("Enter your password.");
    if (mode !== "signin" && password.length < 10) return setError("Use at least 10 characters.");
    setBusy(true);
    const r =
      mode === "signin"
        ? await actions.signIn(email.trim(), password)
        : mode === "first-run"
          ? await actions.firstRunSetup(email.trim(), password)
          : await actions.acceptInvite(token, email.trim(), password);
    if (r.ok) {
      // The app draws itself once the server has answered; leave the sign-in routes behind.
      if (/^\/(sign-in|welcome)\/?$/.test(location.pathname)) navigate("/", { replace: true });
      return;
    }
    setBusy(false);
    setError(r.error);
  };

  const passkey = async () => {
    setError("");
    setBusy(true);
    const r = await actions.signInWithPasskey(/^\S+@\S+\.\S+$/.test(email) ? email.trim() : undefined);
    if (r.ok) {
      if (/^\/(sign-in|welcome)\/?$/.test(location.pathname)) navigate("/", { replace: true });
      return;
    }
    setBusy(false);
    setError(r.error);
  };

  return (
    <div className="frame">
      <div className="panel auth">
        <section className="auth__left" aria-label="About Lookalyke">
          <div className="auth__dots" aria-hidden="true" />
          <Link to="/" className="brand" style={{ margin: 0, padding: 0 }}>
            <LookalykeMark />
            <span>Lookalyke</span>
          </Link>

          <div className="auth__pitch">
            <h2>Stand-ins for every service your app talks to.</h2>
            <p>Fake Stripe, Twilio, Quo, Resend and more, so you can test payments, texts and email without touching the real thing.</p>

            <ul className="sample" aria-hidden="true">
              {SAMPLE.map((r, i) => {
                const app = APP_BY_ID[r.app]!;
                return (
                  <li key={r.app} className={`sample__row${lit === i ? " is-lit" : ""}`}>
                    <AppTile logo={app.logo} size="sm" glyph={16} />
                    <span className="sample__text">{r.text}</span>
                    <span className={`sample__code mono${"tone" in r ? " is-red" : ""}`}>{r.code}</span>
                  </li>
                );
              })}
            </ul>
          </div>

          <footer className="auth__foot">
            {version && <span>v{version}</span>}
            <a className="link link--muted" href={GITHUB_URL} target="_blank" rel="noreferrer">
              GitHub
            </a>
          </footer>
        </section>

        <main className="main auth__right">
          <form className="auth__form" onSubmit={submit} noValidate>
            <h1>{copy.title}</h1>
            <p className="auth__where">
              <span className="dot dot--green" />
              {copy.lead} <span className="mono">{address}</span>
            </p>
            {mode === "first-run" && <p className="auth__hint">You’re the first one here, so you’re the owner. Everyone else joins from an invite link you send them.</p>}
            {mode === "invite" && typeof invite === "object" && <p className="auth__hint">{invite.createdBy} invited you to this Lookalyke. Set up your account to join.</p>}
            {mode === "invite" && invite === "bad" && <p className="auth__error" role="alert">This invite link doesn’t work any more. It may have been used already, or it expired. Ask for a new one.</p>}

            <div className="field">
              <div className="field__label">
                <label htmlFor="auth-email">Email</label>
              </div>
              <div className="input input--lg">
                <input id="auth-email" type="email" autoComplete="email" inputMode="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
              </div>
            </div>

            <div className="field">
              <div className="field__label">
                <label htmlFor="auth-password">Password</label>
                {mode === "signin" && (
                  <button type="button" className="link link--muted field__aside" onClick={() => setForgot(true)}>
                    Forgot it?
                  </button>
                )}
              </div>
              <div className="input input--lg">
                <input
                  id="auth-password"
                  type={show ? "text" : "password"}
                  autoComplete={mode === "signin" ? "current-password" : "new-password"}
                  placeholder={mode === "signin" ? "Your password" : "At least 10 characters"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button type="button" className="input__action" onClick={() => setShow((v) => !v)} aria-pressed={show}>
                  {show ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            {error && (
              <p className="auth__error" role="alert">
                {error}
              </p>
            )}

            <button type="submit" className="btn btn--primary btn--wide" disabled={busy || invite === "bad" || invite === "checking"}>
              {busy ? "One moment…" : copy.cta}
            </button>

            {mode === "signin" && (
              <>
                <div className="or">
                  <span>or</span>
                </div>
                <button type="button" className="btn btn--wide" disabled={busy || !passkeysSupported()} onClick={passkey}>
                  <Key size={16} />
                  Sign in with a passkey
                </button>
                <p className="auth__note">Got an invite? Open the link in it to set up your account.</p>
              </>
            )}
            {mode === "invite" && (
              <p className="auth__note">
                Already have an account? <Link className="link" to="/sign-in">Sign in</Link>
              </p>
            )}
          </form>
        </main>
      </div>

      {forgot && (
        <Modal
          title="Forgot your password?"
          onClose={() => setForgot(false)}
          actions={
            <button className="btn" onClick={() => setForgot(false)}>
              Got it
            </button>
          }
        >
          <p>This copy of Lookalyke may have no email set up, so it can’t send a reset link. On the machine that runs it, use:</p>
          <pre className="code" style={{ marginTop: 14 }}>
            lookalyke reset-password {email || "you@example.com"}
          </pre>
        </Modal>
      )}
    </div>
  );
}
