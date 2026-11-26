import { Fingerprint, Trash } from "@phosphor-icons/react";
import { useState, type FormEvent } from "react";
import { Navigate, useNavigate } from "react-router";
import { actions, useStore } from "../data/store";

const when = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Personal settings: name, email, password and passkeys. Work settings (keys, Connect, webhooks) stay in Setup. */
export function Account() {
  const session = useStore((s) => s.session);
  const navigate = useNavigate();
  const me = session.person;
  const [name, setName] = useState(me?.name ?? "");
  const [email, setEmail] = useState(me?.email ?? "");
  const [saved, setSaved] = useState(false);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [pwError, setPwError] = useState("");
  const [pwDone, setPwDone] = useState(false);
  const [keyLabel, setKeyLabel] = useState("");
  const [adding, setAdding] = useState(false);

  if (session.mode !== "account" || !me) return <Navigate to="/setup" replace />;

  const dirty = name.trim() !== me.name || email.trim() !== me.email;
  const emailOk = /^\S+@\S+\.\S+$/.test(email.trim());

  const saveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || !name.trim() || !emailOk) return;
    if (!(await actions.updateProfile({ name: name.trim(), email: email.trim() }))) return;
    setSaved(true);
    setTimeout(() => setSaved(false), 2200);
  };

  const savePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPwError("");
    setPwDone(false);
    if (session.hasPassword && !cur) return setPwError("Enter your current password.");
    if (next.length < 10) return setPwError("Use at least 10 characters.");
    if (next !== again) return setPwError("The two new passwords don\u2019t match.");
    const r = await actions.changePassword(cur, next);
    if (!r.ok) return setPwError(r.error);
    setCur("");
    setNext("");
    setAgain("");
    setPwDone(true);
  };

  return (
    <div className="page setup account-page">
      <header>
        <h1 className="page__title">Your account</h1>
        <p className="page__lede">Personal settings. Work settings (keys, what to paste for each app, webhook addresses) are in Setup.</p>
      </header>

      <section className="block" aria-labelledby="profile">
        <h2 className="block__title" id="profile">
          Profile
        </h2>
        <form className="form-rows" onSubmit={saveProfile}>
          <div className="form-row">
            <label htmlFor="acct-name">Name</label>
            <div className="input">
              <input id="acct-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            </div>
          </div>
          <div className="form-row">
            <label htmlFor="acct-email">Email</label>
            <div className="input">
              <input id="acct-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
            </div>
          </div>
          <div className="form-actions">
            <button className="btn btn--primary" type="submit" disabled={!dirty || !name.trim() || !emailOk}>
              Save
            </button>
            {saved && (
              <span className="form-note" role="status">
                Saved
              </span>
            )}
          </div>
        </form>
      </section>

      <section className="block" aria-labelledby="password">
        <h2 className="block__title" id="password">
          Password
        </h2>
        <p className="block__sub">At least 10 characters. Changing it signs you out everywhere else.</p>
        <form className="form-rows" onSubmit={savePassword}>
          {session.hasPassword && (
            <div className="form-row">
              <label htmlFor="pw-cur">Current password</label>
              <div className="input">
                <input id="pw-cur" type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" />
              </div>
            </div>
          )}
          <div className="form-row">
            <label htmlFor="pw-new">New password</label>
            <div className="input">
              <input id="pw-new" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
            </div>
          </div>
          <div className="form-row">
            <label htmlFor="pw-again">New password again</label>
            <div className="input">
              <input id="pw-again" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
            </div>
          </div>
          {pwError && (
            <p className="auth__error" role="alert">
              {pwError}
            </p>
          )}
          <div className="form-actions">
            <button className="btn" type="submit">
              Change password
            </button>
            {pwDone && (
              <span className="form-note" role="status">
                Password changed
              </span>
            )}
          </div>
        </form>
      </section>

      <section className="block" aria-labelledby="passkeys">
        <h2 className="block__title" id="passkeys">
          Passkeys <span className="count">{session.passkeys.length}</span>
        </h2>
        <p className="block__sub">Sign in with your fingerprint, face or a security key instead of typing a password.</p>
        <ul className="rows-plain">
          {session.passkeys.map((k) => (
            <li key={k.id} className="passkey-row">
              <Fingerprint size={20} aria-hidden="true" />
              <div className="passkey-row__what">
                <div className="passkey-row__name">{k.label}</div>
                <div className="passkey-row__when">Added {when(k.addedAt)}</div>
              </div>
              <button className="icon-btn" aria-label={`Remove ${k.label}`} onClick={() => actions.removePasskey(k.id)}>
                <Trash size={18} />
              </button>
            </li>
          ))}
          {session.passkeys.length === 0 && <li className="host host--empty">No passkeys yet.</li>}
        </ul>
        {adding ? (
          <form
            className="host-add"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!keyLabel.trim()) return;
              if (!(await actions.addPasskey(keyLabel.trim()))) return;
              setKeyLabel("");
              setAdding(false);
            }}
          >
            <label className="input">
              <input autoFocus value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} placeholder="What to call it, like “Work laptop”" aria-label="Passkey name" />
            </label>
            <button className="btn btn--primary" type="submit" disabled={!keyLabel.trim()}>
              Add
            </button>
            <button className="btn" type="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <div className="invite-actions">
            <button className="btn" onClick={() => setAdding(true)}>
              Add a passkey
            </button>
          </div>
        )}
      </section>

      <section className="block" aria-labelledby="signout">
        <h2 className="block__title" id="signout">
          Sign out
        </h2>
        <div className="invite-actions">
          <button
            className="btn"
            onClick={() => {
              actions.signOut();
              navigate("/sign-in");
            }}
          >
            Sign out of this browser
          </button>
        </div>
      </section>
    </div>
  );
}
