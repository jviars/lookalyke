import * as PO from "@radix-ui/react-popover";
import { MagnifyingGlass, Plus, SlidersHorizontal } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { AppGlyph, AppTile } from "../components/AppIcon";
import { Tip } from "../components/Tooltip";
import { ConnectButton } from "../components/Connect";
import { Modal } from "../components/Modal";
import { CATALOG, CATEGORIES } from "../data/catalog";
import { actions, useStore } from "../data/store";
import type { AppDef, Category } from "../data/types";

type Tab = "discover" | "on" | "community";

/**
 * An app store of fake services, each with an on/off switch. Turning an app on
 * adds it to the sidebar and starts answering at its path; turning it off
 * removes both.
 */
export function Apps() {
  const enabled = useStore((s) => s.enabled);
  const address = useStore((s) => s.address);
  const [tab, setTab] = useState<Tab>("discover");
  const [category, setCategory] = useState<Category | "all">("all");
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<AppDef | null>(null);
  const [adding, setAdding] = useState(false);

  const community = useMemo(() => CATALOG.filter((a) => a.community), []);

  const categoryCounts = useMemo(() => {
    const c = new Map<Category, number>();
    for (const a of CATALOG) c.set(a.category, (c.get(a.category) ?? 0) + 1);
    return c;
  }, []);

  const pool = tab === "on" ? CATALOG.filter((a) => enabled.includes(a.id)) : tab === "community" ? community : CATALOG;
  const q = query.trim().toLowerCase();
  const visible = pool
    .filter((a) => category === "all" || a.category === category)
    .filter((a) => !q || `${a.name} ${a.summary} ${a.category}`.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  const popular = CATALOG.filter((a) => a.popular);
  const showPopular = tab === "discover" && category === "all" && !q;

  const toggle = (app: AppDef) => {
    if (app.community && !enabled.includes(app.id)) setConfirm(app);
    else actions.toggleApp(app.id);
  };

  return (
    <div className="page apps">
      <header className="apps__head">
        <div>
          <h1 className="page__title">Apps</h1>
          <p className="page__lede">Turn on the fake services your app talks to. Each one gets its own address on this Lookalyke and shows up in the sidebar.</p>
        </div>
        <div className="apps__tools">
          <label className="input apps__search">
            <MagnifyingGlass size={16} aria-hidden="true" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find an app" aria-label="Find an app" />
          </label>
          <button className="btn apps__add" onClick={() => setAdding(true)}>
            <Plus size={16} />
            Add from GitHub
          </button>
        </div>
      </header>

      <div className="tabs apps__tabs" role="tablist">
        {(
          [
            ["discover", "Discover", undefined],
            ["on", "Turned on", enabled.length],
            ["community", "Community", community.length],
          ] as const
        ).map(([id, label, n]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`tab${tab === id ? " is-active" : ""}`} onClick={() => setTab(id)}>
            {label} {n !== undefined && <span className="count">{n}</span>}
          </button>
        ))}
      </div>

      <div className="apps__body">
        <nav className="cats" aria-label="Categories">
          <CatItem label="All" count={CATALOG.length} active={category === "all"} onClick={() => setCategory("all")} />
          {CATEGORIES.map((c) => (
            <CatItem key={c} label={c} count={categoryCounts.get(c) ?? 0} active={category === c} onClick={() => setCategory(c)} />
          ))}
        </nav>

        <div className="apps__main">
          {showPopular && (
            <section aria-labelledby="popular">
              <h2 className="block__title" id="popular">
                Popular for testing
              </h2>
              <p className="block__sub">The ones most apps need first: payments, email and sign-in.</p>
              <div className="popular">
                {popular.map((a) => (
                  <PopularCard key={a.id} app={a} on={enabled.includes(a.id)} onToggle={() => toggle(a)} />
                ))}
              </div>
            </section>
          )}

          <section aria-labelledby="all-apps" className={showPopular ? "apps__all" : "apps__all apps__all--first"}>
            <div className="apps__all-head">
              <h2 className="block__title" id="all-apps">
                {tab === "on" ? "Turned on" : tab === "community" ? "Community apps" : "All apps"} <span className="count">{visible.length}</span>
              </h2>
              <span className="apps__sort">Sorted by name</span>
            </div>
            {visible.length === 0 ? (
              <div className="empty">
                <p className="empty__title">{tab === "on" ? "Nothing is turned on" : "No apps match"}</p>
                <p className="empty__body">{tab === "on" ? "Turn an app on from Discover and it shows up in the sidebar." : "Try a different word or category."}</p>
              </div>
            ) : (
              <ul className="app-grid">
                {visible.map((a) => (
                  <li key={a.id}>
                    <AppCard app={a} on={enabled.includes(a.id)} onToggle={() => toggle(a)} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="apps__note">Community apps are made by other people and run like the built-in ones. Read what one does before you turn it on.</p>
        </div>
      </div>

      {confirm && (
        <Modal
          title={`Turn on ${confirm.name}?`}
          onClose={() => setConfirm(null)}
          actions={
            <>
              <button className="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button
                className="btn btn--primary"
                onClick={() => {
                  actions.toggleApp(confirm.id);
                  setConfirm(null);
                }}
              >
                Turn on
              </button>
            </>
          }
        >
          <p>
            {confirm.name} is a community app. It was made by other people and runs inside Lookalyke’s own process, so it can see everything this copy holds. Read what it does first.
          </p>
        </Modal>
      )}

      {adding && <AddFromGitHub onClose={() => setAdding(false)} address={address} />}
    </div>
  );
}

function CatItem({ label, count, active, onClick }: { label: string; count: number; active: boolean; onClick: () => void }) {
  return (
    <button className={`cat${active ? " is-active" : ""}`} onClick={onClick} aria-pressed={active}>
      <span>{label}</span>
      <span className="cat__count">{count}</span>
    </button>
  );
}

/**
 * Google, and any app made of several services: choose which parts answer. A part that is off leaves the sidebar
 * and stops answering at its path; the rest of the app is untouched.
 */
function PartsPicker({ app }: { app: AppDef }) {
  const partsOff = useStore((s) => s.partsOff);
  const parts = app.parts ?? [];
  const onCount = parts.filter((p) => !partsOff.includes(`${app.id}:${p.id}`)).length;
  return (
    <PO.Root>
      <Tip label={`${onCount} of ${parts.length} services on`} side="top">
        <PO.Trigger asChild>
          <button className="icon-btn parts-btn" aria-label={`Choose ${app.name} services`}>
            <SlidersHorizontal size={18} aria-hidden="true" />
          </button>
        </PO.Trigger>
      </Tip>
      <PO.Portal>
        <PO.Content className="am am--picker" align="end" side="bottom" sideOffset={8} collisionPadding={12} aria-label={`${app.name} services`}>
          <div className="picker__head">
            <div className="picker__title">{app.name} services</div>
            <div className="picker__sub">Each one answers at its own path and shows under {app.name} in the sidebar.</div>
          </div>
          <ul>
            {parts.map((p) => {
              const on = !partsOff.includes(`${app.id}:${p.id}`);
              return (
                <li key={p.id} className="picker__row">
                  <span className="picker__logo">
                    <AppGlyph logo={p.logo} size={18} />
                  </span>
                  <div className="picker__text">
                    <div className="picker__name">{p.name}</div>
                    <div className="picker__summary">{p.summary}</div>
                  </div>
                  <button className="toggle" role="switch" aria-checked={on} aria-label={`${app.name} ${p.name} on or off`} onClick={() => actions.togglePart(app.id, p.id)} />
                </li>
              );
            })}
          </ul>
        </PO.Content>
      </PO.Portal>
    </PO.Root>
  );
}

/** Connect appears on a card the moment its app is on, and goes when it is turned off. */
function CardConnect({ app, on }: { app: AppDef; on: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!on) setOpen(false);
  }, [on]);
  if (!on) return null;
  return <ConnectButton app={app} variant="soft" open={open} onOpenChange={setOpen} />;
}

function PopularCard({ app, on, onToggle }: { app: AppDef; on: boolean; onToggle: () => void }) {
  return (
    <article className="pcard">
      <div className="pcard__top">
        <AppTile logo={app.logo} size="lg" glyph={22} />
        <div className="card-tools">
          {on && app.parts?.length ? <PartsPicker app={app} /> : null}
          <CardConnect app={app} on={on} />
          <button className="toggle" role="switch" aria-checked={on} aria-label={`${app.name} on or off`} onClick={onToggle} />
        </div>
      </div>
      <h3 className="pcard__name">{app.name}</h3>
      <p className="pcard__summary">{app.summary}</p>
      <div className="pcard__foot">
        <span className="mono">{app.path}</span>
        <span>{app.endpoints} endpoints</span>
      </div>
    </article>
  );
}

function AppCard({ app, on, onToggle }: { app: AppDef; on: boolean; onToggle: () => void }) {
  return (
    <article className="acard">
      <AppTile logo={app.logo} size="md" glyph={20} />
      <div className="acard__text">
        <div className="acard__name">
          {app.name}
          {app.community && <span className="badge">Community</span>}
        </div>
        <div className="acard__summary" title={app.summary}>
          {app.summary}
        </div>
      </div>
      <div className="card-tools">
        {on && app.parts?.length ? <PartsPicker app={app} /> : null}
        <CardConnect app={app} on={on} />
        <button className="toggle" role="switch" aria-checked={on} aria-label={`${app.name} on or off`} onClick={onToggle} />
      </div>
    </article>
  );
}

function AddFromGitHub({ onClose }: { onClose: () => void; address: string }) {
  const [repo, setRepo] = useState("");
  const valid = /^(https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+\/?$/.test(repo.trim());
  return (
    <Modal
      title="Add from GitHub"
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={!valid}
            onClick={() => {
              actions.toast("Adding apps from GitHub isn’t available in this version yet");
              onClose();
            }}
          >
            Install
          </button>
        </>
      }
    >
      <p>Paste a GitHub repository that follows Lookalyke’s app format. It runs inside Lookalyke, so only add ones you trust.</p>
      <label className="input input--lg">
        <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repository" aria-label="GitHub repository" className="mono" />
      </label>
    </Modal>
  );
}
