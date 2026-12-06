import { Key } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Navigate } from "react-router";
import { CopyIconButton, useCopied } from "../components/Connect";
import { Modal } from "../components/Modal";
import { actions, selectors, useStore } from "../data/store";
import type { ApiKey } from "../data/types";

const when = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** "Used just now", "Used 5 min ago", "Used 3 hours ago", "Used yesterday", "Never used". */
export function usedAgo(t: number | null, now = Date.now()): string {
  if (!t) return "Never used";
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 1) return "Used just now";
  if (m < 60) return `Used ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `Used ${h} ${h === 1 ? "hour" : "hours"} ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "Used yesterday" : `Used ${d} days ago`;
}

/** What to paste into an agent: where Lookalyke is, the key, and where to start reading. */
export const agentPrompt = (address: string, key: string) =>
  `Lookalyke (fake APIs for testing) is at ${address}. Your key: ${key}\nStart by reading ${address}/_lookalyke/api/agent with the header "Authorization: Bearer ${key}".`;

/**
 * API keys: a script or an AI agent gets its own way into the control API, without a browser. A key is made here and
 * shown once (like an invite link), for one sandbox or for all of them, and revoked here.
 */
export function ApiKeys() {
  const mode = useStore((s) => s.session.mode);
  const keys = useStore((s) => s.apiKeys);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  // Re-draw now and then so "Used 5 min ago" stays true on a page left open.
  const [, tick] = useState(0);
  useEffect(() => {
    void actions.loadApiKeys();
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  if (mode === "apikey") return <Navigate to="/" replace />;
  const list = keys ?? [];

  return (
    <div className="page setup api-keys">
      <header>
        <h1 className="page__title">API keys</h1>
        <p className="page__lede">Let a script or an AI agent drive this Lookalyke without a browser. Give it the address and a key, and it can turn apps on, run triggers, text as a customer, break things and read Activity.</p>
      </header>

      <section className="block" aria-labelledby="keys-title">
        <div className="block__head">
          <div>
            <h2 className="block__title" id="keys-title">
              Keys {keys && <span className="count">{list.length}</span>}
            </h2>
            <p className="block__sub">A key for one sandbox can only see and change that sandbox. No key can manage people, accounts or other keys. Revoking one stops it at once.</p>
          </div>
          <div className="block__tools">
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              Create key
            </button>
          </div>
        </div>
        <ul className="rows-plain key-list">
          {list.map((k) => (
            <li key={k.id} className="key-row" data-key={k.id}>
              <Key size={20} aria-hidden="true" className="key-row__icon" />
              <div className="key-row__what">
                <div className="key-row__name">
                  {k.name}
                  <span className="badge">{k.sandbox === null ? "All sandboxes" : <span className="mono">{k.sandbox}</span>}</span>
                </div>
                <div className="key-row__sub">
                  <code className="mono">{k.hint}</code>
                  <span>
                    Made {when(k.createdAt)} by {k.createdBy}
                  </span>
                  <span className="key-row__used-inline">{usedAgo(k.lastUsedAt)}</span>
                </div>
              </div>
              <span className="key-row__used">{usedAgo(k.lastUsedAt)}</span>
              <button className="btn btn--sm" aria-label={`Revoke ${k.name}`} onClick={() => setRevoking(k)}>
                Revoke
              </button>
            </li>
          ))}
          {keys && list.length === 0 && <li className="host host--empty">No API keys yet. Create one, then paste the address and the key into your agent.</li>}
        </ul>
      </section>

      <section className="block" aria-labelledby="using">
        <h2 className="block__title" id="using">
          Using a key
        </h2>
        <p className="block__sub">
          Send it as <code className="mono">Authorization: Bearer lk_api_…</code>. An agent can start at <code className="mono">/_lookalyke/api/agent</code>, which explains the rest. The command line takes a key too, with <code className="mono">--token</code> or <code className="mono">LOOKALYKE_API_KEY</code>.
        </p>
      </section>

      {creating && <CreateKey onClose={() => setCreating(false)} />}
      {revoking && (
        <Modal
          title={`Revoke “${revoking.name}”?`}
          onClose={() => setRevoking(null)}
          actions={
            <>
              <button className="btn" onClick={() => setRevoking(null)}>
                Cancel
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  void actions.revokeApiKey(revoking.id);
                  setRevoking(null);
                }}
              >
                Revoke key
              </button>
            </>
          }
        >
          <p>Anything using it stops working right away. Make a new key if you need one again.</p>
        </Modal>
      )}
    </div>
  );
}

/** Asks for a name and a sandbox, then shows the key once, with the address and a line to paste into an agent. */
function CreateKey({ onClose }: { onClose: () => void }) {
  const sandboxes = useStore((s) => s.sandboxes);
  const activeId = useStore((s) => s.activeSandbox);
  const enabledCount = useStore((s) => s.enabled.length);
  const address = useStore(selectors.baseUrl);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<string | null>(activeId);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<ApiKey | null>(null);
  const prompt = useCopied();

  const make = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const k = await actions.createApiKey(name, scope);
    setBusy(false);
    if (k) setMade(k);
  };

  if (made?.key) {
    const text = agentPrompt(address, made.key);
    return (
      <Modal
        title={`Made “${made.name}”`}
        wide
        onClose={onClose}
        actions={
          <button className="btn btn--primary" onClick={onClose}>
            Done
          </button>
        }
      >
        <p>
          {made.sandbox === null ? "It works in every sandbox." : (
            <>
              It works in <span className="mono">{made.sandbox}</span> only.
            </>
          )}{" "}
          <strong className="key-warn">Copy the key now. It won&rsquo;t be shown again.</strong>
        </p>
        <dl className="keys-list">
          <div>
            <dt>Address</dt>
            <dd>
              <input className="cfield__input mono" readOnly value={address} aria-label="Address" onFocus={(e) => e.currentTarget.select()} />
              <CopyIconButton value={address} label="address" />
            </dd>
          </div>
          <div>
            <dt>Key</dt>
            <dd>
              <input className="cfield__input mono" readOnly value={made.key} aria-label="Key" onFocus={(e) => e.currentTarget.select()} />
              <CopyIconButton value={made.key} label="key" />
            </dd>
          </div>
          <div>
            <dt>Paste this into your agent</dt>
            <dd className="paste">
              <pre className="code paste__text" aria-label="Paste this into your agent">
                {text}
              </pre>
              <button type="button" className={`btn btn--sm paste__copy${prompt.copied ? " is-copied" : ""}`} onClick={() => prompt.run(text)}>
                {prompt.copied ? "Copied" : "Copy"}
              </button>
            </dd>
          </div>
        </dl>
      </Modal>
    );
  }

  return (
    <Modal
      title="Create an API key"
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn--primary" disabled={!name.trim() || busy} onClick={make}>
            Create key
          </button>
        </>
      }
    >
      <p>Name it after who will use it, so you know which to revoke later.</p>
      <label className="input input--lg">
        <input
          autoFocus
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void make();
          }}
          placeholder="Claude on my laptop"
          aria-label="Key name"
        />
      </label>
      <div className="key-scope" role="radiogroup" aria-label="Which sandbox">
        <div className="key-scope__label">Which sandbox</div>
        <div className="key-scope__list">
          {sandboxes.map((b) => {
            const apps = b.id === activeId ? enabledCount : b.appsOn;
            return (
              <button key={b.id} type="button" role="radio" aria-checked={scope === b.id} className={`radio${scope === b.id ? " is-active" : ""}`} onClick={() => setScope(b.id)}>
                <span className="radio__mark" />
                <span className="radio__text">
                  <span className="radio__title mono">{b.name}</span>
                  <span className="radio__sub">
                    {b.id === activeId ? "The one you’re in. " : ""}
                    {apps} {apps === 1 ? "app" : "apps"} on
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <button type="button" role="radio" aria-checked={scope === null} className={`radio${scope === null ? " is-active" : ""}`} onClick={() => setScope(null)}>
          <span className="radio__mark" />
          <span className="radio__text">
            <span className="radio__title">All sandboxes</span>
            <span className="radio__sub">It can also list sandboxes and make new ones.</span>
          </span>
        </button>
      </div>
    </Modal>
  );
}
