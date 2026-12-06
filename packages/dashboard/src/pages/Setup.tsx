import { Eye, EyeSlash, X } from "@phosphor-icons/react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router";
import { AppTile } from "../components/AppIcon";
import { ConnectFields } from "../components/Connect";
import { Modal } from "../components/Modal";
import { APP_BY_ID } from "../data/catalog";
import { buildEnv } from "../data/connect";
import { actions, useStore } from "../data/store";
import type { Sandbox } from "../data/types";
import { useActiveSandbox, useConnectAll } from "../data/useConnect";
import { copy } from "../lib/clipboard";
import { isLoopbackHost, isPrivateHost } from "../lib/listen";
import { maskSecret } from "../lib/format";


/**
 * Which problem, if any, a typed webhook address has. The allowed list follows the server's own rule
 * (`hostMatches` in packages/server/src/webhooks.ts): "host:port" matches that port, a bare "host" matches every
 * port. A Lookalyke that only this machine can reach also lets your own machine's addresses through unlisted.
 */
function targetProblem(url: string, allowedHosts: string[], serverHost: string): null | "invalid" | "not-allowed" {
  if (!url.trim()) return null; // nothing set yet is not a mistake
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "invalid";
    const host = u.hostname.toLowerCase();
    const withPort = u.port ? `${host}:${u.port}` : host;
    const listed = allowedHosts.some((h) => {
      const e = h.trim().toLowerCase();
      return !!e && (e === withPort || e === host);
    });
    const serverName = serverHost.replace(/:\d+$/, "").toLowerCase();
    const here = isLoopbackHost(serverName) && isLoopbackHost(host);
    // A hosted copy hands webhooks for your own machine or network to `lookalyke listen`.
    const relayed = !isLoopbackHost(serverName) && isPrivateHost(host);
    return listed || here || relayed ? null : "not-allowed";
  } catch {
    return "invalid";
  }
}

/**
 * What your app needs to talk to this sandbox: its keys, every turned-on app's Connect fields on one page (with
 * one Copy all), where each app's webhooks go, which addresses may receive them, and who can get in. Not in the
 * handoff mockups; built from the same flat rows and hairlines as Break things, and from the same field rows as
 * the Connect panel so the two can never disagree.
 */
export function Setup() {
  const { hash } = useLocation();
  const sandbox = useActiveSandbox();
  const hosts = useStore((s) => s.webhookHosts);
  const address = useStore((s) => s.address);
  const { connects, baseUrl } = useConnectAll();
  const [reveal, setReveal] = useState(false);
  const [open, setOpen] = useState<string | null>(connects[0]?.appId ?? null);
  const [host, setHost] = useState("");
  const sandboxes = useStore((s) => s.sandboxes);
  const activeId = useStore((s) => s.activeSandbox);
  const enabledCount = useStore((s) => s.enabled.length);
  const [renaming, setRenaming] = useState<Sandbox | null>(null);
  const [deleting, setDeleting] = useState<Sandbox | null>(null);

  // "Manage in Setup" in the sandbox menu lands on the sandboxes; "Change in Setup" in a Connect panel lands on that app, with it open.
  useEffect(() => {
    if (hash === "#sandboxes") requestAnimationFrame(() => document.getElementById("sandboxes")?.scrollIntoView({ block: "start" }));
    const m = /^#webhooks-(.+)$/.exec(hash);
    if (!m) return;
    setOpen(m[1]!);
    requestAnimationFrame(() => document.getElementById(`app-${m[1]}`)?.scrollIntoView({ block: "center" }));
  }, [hash]);

  const addHost = (e: FormEvent) => {
    e.preventDefault();
    actions.addWebhookHost(host);
    setHost("");
  };

  return (
    <div className="page setup">
      <header>
        <h1 className="page__title">Setup</h1>
        <p className="page__lede">Everything your app needs to talk to this sandbox: its keys, what to paste for each app, where webhooks go, and who can get in.</p>
      </header>

      {/* ---------- Keys ---------- */}
      <section className="block" aria-labelledby="keys">
        <div className="block__head">
          <div>
            <h2 className="block__title" id="keys">
              Keys for <span className="mono sandbox-chip">{sandbox.name}</span>
            </h2>
            <p className="block__sub">One secret key that every app accepts, and one public key for code that runs in a browser. No per-app keys.</p>
          </div>
        </div>
        <ul className="rows-plain">
          <li className="kv">
            <div className="kv__what">
              <div className="kv__name">Secret key</div>
              <div className="kv__sub">Goes wherever your app asks for a service key. Keep it out of browser code.</div>
            </div>
            <code className="kv__value mono">{reveal ? sandbox.secretKey : maskSecret(sandbox.secretKey)}</code>
            <div className="kv__actions">
              <button className="icon-btn" aria-label={reveal ? "Hide the secret key" : "Show the secret key"} onClick={() => setReveal((v) => !v)}>
                {reveal ? <EyeSlash size={18} /> : <Eye size={18} />}
              </button>
              <button className="btn btn--sm" onClick={() => copy(sandbox.secretKey, "Copied the secret key")}>
                Copy
              </button>
            </div>
          </li>
          <li className="kv">
            <div className="kv__what">
              <div className="kv__name">Public key</div>
              <div className="kv__sub">For browser code, like Stripe&rsquo;s publishable key. It can only do what a real public key can.</div>
            </div>
            <code className="kv__value mono">{sandbox.publicKey}</code>
            <div className="kv__actions">
              <button className="btn btn--sm" onClick={() => copy(sandbox.publicKey, "Copied the public key")}>
                Copy
              </button>
            </div>
          </li>
          <li className="kv kv--foot">
            <span className="kv__sub">Rotating makes new keys and the old ones stop working straight away. Every Connect panel updates at once.</span>
            <button className="btn btn--sm btn--danger" onClick={() => actions.rotateKeys()}>
              Rotate keys
            </button>
          </li>
        </ul>
      </section>

      {/* ---------- Sandboxes ---------- */}
      <section className="block" id="sandboxes" aria-labelledby="sandboxes-title">
        <h2 className="block__title" id="sandboxes-title">
          Sandboxes <span className="count">{sandboxes.length}</span>
        </h2>
        <p className="block__sub">Each one has its own data, keys and webhook addresses. One per app, branch, worktree or teammate.</p>
        <ul className="rows-plain">
          {sandboxes.map((b) => (
            <li key={b.id} className="person-row" data-sandbox={b.id}>
              <span className={`dot ${b.active ? "dot--green" : "dot--idle"}`} aria-hidden="true" />
              <div className="person-row__who">
                <div className="person-row__name">
                  <span className="mono">{b.name}</span>
                  {b.id === activeId && <span className="badge">In use</span>}
                </div>
                <div className="person-row__email">
                  {b.id === activeId ? enabledCount : b.appsOn} {(b.id === activeId ? enabledCount : b.appsOn) === 1 ? "app" : "apps"} on · {b.usedBy}
                </div>
              </div>
              {b.id !== activeId && (
                <button className="btn btn--sm" onClick={() => void actions.switchSandbox(b.id)}>
                  Switch to it
                </button>
              )}
              <button className="btn btn--sm" aria-label={`Rename ${b.name}`} onClick={() => setRenaming(b)}>
                Rename
              </button>
              <button className="btn btn--sm btn--danger" aria-label={`Delete ${b.name}`} disabled={sandboxes.length < 2} onClick={() => setDeleting(b)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      </section>

      {/* ---------- Connect, for every app that is on ---------- */}
      <section className="block" aria-labelledby="connect">
        <div className="block__head">
          <div>
            <h2 className="block__title" id="connect">
              Connect your apps
            </h2>
            <p className="block__sub">What each turned-on app needs, as in its Connect panel. One address, and each app lives under its own path.</p>
          </div>
          <div className="block__tools">
            <button className="btn btn--sm" aria-pressed={reveal} onClick={() => setReveal((v) => !v)}>
              {reveal ? "Hide secrets" : "Show secrets"}
            </button>
            <button className="btn btn--sm" onClick={() => copy(buildEnv(connects, baseUrl), "Copied the .env lines for every app")}>
              Copy all as .env
            </button>
          </div>
        </div>
        <ul className="rows-plain">
          {connects.map((c) => {
            const app = APP_BY_ID[c.appId]!;
            const isOpen = open === c.appId;
            const target = sandbox.webhookTargets[c.appId] ?? "";
            return (
              <li key={c.appId} id={`app-${c.appId}`} className={`line${isOpen ? " is-open" : ""}`}>
                <button className="line__head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : c.appId)}>
                  <AppTile logo={app.logo} size="sm" glyph={16} />
                  <span className="line__name">{app.name}</span>
                  <span className="line__addr mono">
                    {address}
                    {app.path}
                  </span>
                  <span className="line__chev" aria-hidden="true" />
                </button>
                {isOpen && (
                  <div className="line__body line__body--fields">
                    <ConnectFields
                      connect={c}
                      reveal={reveal}
                      onToggleReveal={() => setReveal((v) => !v)}
                      editable={{
                        value: target,
                        onCommit: (v) => actions.setWebhookTarget(c.appId, v),
                        check: (u) => targetProblem(u, hosts, address),
                        onAllow: (u) => {
                          try {
                            actions.addWebhookHost(new URL(u).host);
                          } catch {
                            /* not an address; the warning already says so */
                          }
                        },
                      }}
                    />
                    <div className="line__foot">
                      <span className="kv__sub">{c.fields.some((f) => f.env) ? `Names follow ${app.name}\u2019s usual ones.` : ""}</span>
                      <button className="btn btn--sm" onClick={() => copy(buildEnv([c], baseUrl), `Copied the ${app.name} .env lines`)}>
                        Copy as .env
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
          {connects.length === 0 && <li className="host host--empty">No apps are turned on. Turn one on in Apps and its fields show up here.</li>}
        </ul>
      </section>

      {/* ---------- Webhooks ---------- */}
      <section className="block" aria-labelledby="hooks">
        <h2 className="block__title" id="hooks">
          Allowed webhook addresses
        </h2>
        <p className="block__sub">Lookalyke only sends webhooks to these. On a public server this stops it being used to reach machines on a private network.</p>
        <ul className="hosts">
          {hosts.map((h) => (
            <li key={h} className="host">
              <span className="mono">{h}</span>
              <button className="icon-btn" aria-label={`Remove ${h}`} onClick={() => actions.removeWebhookHost(h)}>
                <X size={14} />
              </button>
            </li>
          ))}
          {hosts.length === 0 && <li className="host host--empty">Nothing allowed yet, so no webhooks will go out.</li>}
        </ul>
        <form className="host-add" onSubmit={addHost}>
          <label className="input">
            <input className="mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="localhost:8787" aria-label="Add an allowed address" />
          </label>
          <button className="btn" type="submit" disabled={!host.trim()}>
            Allow
          </button>
        </form>
      </section>

      {/* ---------- API keys: their own page ---------- */}
      <section className="block" aria-labelledby="api-keys">
        <h2 className="block__title" id="api-keys">
          API keys
        </h2>
        <p className="block__sub">Let a script or an AI agent drive this Lookalyke without a browser: turn apps on, run triggers, break things and read Activity.</p>
        <p className="block__sub" style={{ marginTop: 10 }}>
          <Link className="link" to="/keys">
            Manage API keys
          </Link>
        </p>
      </section>

      {/* ---------- Who has access: moved to People ---------- */}
      <section className="block" aria-labelledby="access">
        <h2 className="block__title" id="access">
          Who has access
        </h2>
        <p className="block__sub">Everyone has the same rights. Give each person their own sandbox if they shouldn&rsquo;t share data.</p>
        <p className="block__sub" style={{ marginTop: 10 }}>
          <Link className="link" to="/people">
            Manage people and invite links
          </Link>
        </p>
      </section>

      {renaming && <RenameSandbox sandbox={renaming} onClose={() => setRenaming(null)} />}
      {deleting && (
        <Modal
          title={`Delete ${deleting.name}?`}
          onClose={() => setDeleting(null)}
          actions={
            <>
              <button className="btn" onClick={() => setDeleting(null)}>
                Cancel
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  void actions.deleteSandbox(deleting.id);
                  setDeleting(null);
                }}
              >
                Delete {deleting.name}
              </button>
            </>
          }
        >
          <p>Its fake data, its keys and its webhook addresses go with it. Anything still using its keys stops working. Your other sandboxes aren&rsquo;t touched.</p>
        </Modal>
      )}
    </div>
  );
}

/** The name is the sandbox's id too, so a new name means anything that sends the old one stops finding it. */
function RenameSandbox({ sandbox, onClose }: { sandbox: Sandbox; onClose: () => void }) {
  const [name, setName] = useState(sandbox.name);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim() || name.trim() === sandbox.name || busy) return;
    setBusy(true);
    const done = await actions.renameSandbox(sandbox.id, name);
    setBusy(false);
    if (done) onClose();
  };
  return (
    <Modal
      title={`Rename ${sandbox.name}`}
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn--primary" disabled={!name.trim() || name.trim() === sandbox.name || busy} onClick={submit}>
            Rename
          </button>
        </>
      }
    >
      <p>The keys stay the same. The name is also what picks the sandbox, so a script that sends the old name needs the new one.</p>
      <label className="input input--lg">
        <input className="mono" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void submit()} aria-label="Sandbox name" />
      </label>
    </Modal>
  );
}
