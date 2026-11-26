import * as DM from "@radix-ui/react-dropdown-menu";
import { CaretDown, CaretRight, Check } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { Link, NavLink, useParams, useSearchParams } from "react-router";
import { AppGlyph, AppTile } from "../components/AppIcon";
import { Empty } from "../components/Empty";
import { PaneBack } from "../components/PaneBack";
import { AppActions } from "../components/Connect";
import { CardControls, ModeControl, modeNote } from "../components/Behavior";
import { TriggerMenu } from "../components/Triggers";
import { APP_BY_ID, DOT } from "../data/catalog";
import { actions, selectors, useStore } from "../data/store";
import type { ActivityEvent, AppDef, AppPart, Mode, WebhookDelivery } from "../data/types";
import { copy } from "../lib/clipboard";
import { clockTime, clockTimeSec, dayHeading, formatDuration } from "../lib/format";
import { useNow } from "../lib/useNow";
import { useMobileLayout } from "../lib/useMobileLayout";
import { Phone } from "./Phone";
import { Inbox } from "./Inbox";

type Tab = "requests" | "webhooks" | "data" | "behaves";

export function Service() {
  const { id = "", part: partId } = useParams();
  const app = APP_BY_ID[id];
  const enabled = useStore((s) => s.enabled);
  const partsOff = useStore((s) => s.partsOff);
  const [params] = useSearchParams();

  if (!app) {
    return (
      <div className="page">
        <h1 className="page__title">Not found</h1>
        <p className="page__lede">There is no app called “{id}”. Browse the catalog in Apps.</p>
      </div>
    );
  }

  if (!enabled.includes(app.id)) {
    return (
      <div className="page">
        <header className="page__head">
          <AppTile logo={app.logo} size="md" />
          <h1 className="page__title">{app.name}</h1>
        </header>
        <p className="page__lede">{app.name} is turned off, so nothing answers at {app.path}. Turn it on and it starts answering right away.</p>
        <p style={{ marginTop: 16 }}>
          <button className="btn btn--primary" onClick={() => actions.toggleApp(app.id)}>
            Turn on {app.name}
          </button>
        </p>
      </div>
    );
  }

  const view = params.get("view");
  if (app.panel === "phone" && view !== "requests") return <Phone key={app.id} app={app} />;
  if (app.panel === "inbox" && view === "inbox") return <Inbox key={app.id} app={app} />;
  const part = partId ? app.parts?.find((p) => p.id === partId) : undefined;
  if (partId && !part) {
    return (
      <div className="page">
        <h1 className="page__title">Not found</h1>
        <p className="page__lede">{app.name} has no “{partId}” service. Pick one from the {app.name} menu in the sidebar.</p>
      </div>
    );
  }
  if (part && partsOff.includes(`${app.id}:${part.id}`)) {
    return (
      <div className="page">
        <header className="page__head">
          <AppTile logo={part.logo} size="md" />
          <h1 className="page__title">
            {app.name} {part.name}
          </h1>
        </header>
        <p className="page__lede">
          {app.name} {part.name} is turned off, so nothing answers at {app.path}
          {part.path}. Turn it on and it starts answering right away.
        </p>
        <p style={{ marginTop: 16 }}>
          <button className="btn btn--primary" onClick={() => actions.togglePart(app.id, part.id)}>
            Turn on {app.name} {part.name}
          </button>
        </p>
      </div>
    );
  }
  return <ServicePage key={`${app.id}/${part?.id ?? ""}`} app={app} part={part} />;
}

/** `Google > Gemini`: the app's name, then the part, with a menu to jump between the parts. */
function PartSwitcher({ app, part }: { app: AppDef; part?: AppPart }) {
  const partsOff = useStore((s) => s.partsOff);
  const parts = (app.parts ?? []).filter((p) => !partsOff.includes(`${app.id}:${p.id}`));
  return (
    <DM.Root modal={false}>
      <DM.Trigger asChild>
        <button className="part-switch" aria-label={`${app.name} services`}>
          {part ? part.name : "All services"}
          <CaretDown size={13} aria-hidden="true" />
        </button>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content className="am am--part" side="bottom" align="start" sideOffset={8} collisionPadding={8} aria-label={`${app.name} services`}>
          <DM.Label className="am__label">{app.name}</DM.Label>
          <DM.Item className="am-item am-item--plain" asChild>
            <Link to={`/services/${app.id}`}>
              <span className="am-item__label">All of {app.name}</span>
              {!part && <Check size={16} weight="bold" />}
            </Link>
          </DM.Item>
          {parts.map((p) => (
            <DM.Item key={p.id} className="am-item am-item--plain" asChild>
              <Link to={`/services/${app.id}/${p.id}`}>
                <span className="am-item__icon">
                  <AppGlyph logo={p.logo} size={16} />
                </span>
                <span className="am-item__label">{p.name}</span>
                {part?.id === p.id && <Check size={16} weight="bold" />}
              </Link>
            </DM.Item>
          ))}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}

function ServicePage({ app, part }: { app: AppDef; part?: AppPart }) {
  const [params] = useSearchParams();
  const tab = (params.get("tab") as Tab) || "requests";
  const events = useStore((s) => s.events);
  const behaviors = useStore((s) => s.behavior);
  const partsOff = useStore((s) => s.partsOff);
  const partsOn = useMemo(() => (app.parts ?? []).filter((p) => !partsOff.includes(`${app.id}:${p.id}`)), [app, partsOff]);
  // An app with parts shows the worst of them; a part shows its own.
  const behavior = useMemo(() => {
    const keys = part ? [`${app.id}:${part.id}`] : partsOn.length ? partsOn.map((p) => `${app.id}:${p.id}`) : [app.id];
    const modes = keys.map((k) => behaviors[k]?.mode ?? "normal") as Mode[];
    const worst = (["down", "errors", "slow", "normal"] as Mode[]).find((m) => modes.includes(m)) ?? "normal";
    return { ...(behaviors[keys[0]!] ?? { delaySec: 3, errorStatus: 500 as const }), mode: worst };
  }, [behaviors, app.id, part, partsOn]);
  const address = useStore((s) => s.address);
  const baseUrl = useStore(selectors.baseUrl);
  const sandboxKey = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox)?.secretKey || "lk_secret_…");

  const mine = useMemo(() => events.filter((e) => e.appId === app.id && (!part || e.part === part.id)), [events, app.id, part]);
  const requests = useMemo(() => mine.filter((e) => e.kind === "request"), [mine]);
  const hooks = useMemo(() => mine.filter((e) => e.kind === "webhook"), [mine]);
  const base = `${baseUrl}${app.path}`;
  const shown = `${address}${app.path}${part ? part.path : ""}`;

  const mode = behavior?.mode ?? "normal";
  const statusWord = mode === "down" ? "Down" : mode === "slow" ? "Slow" : mode === "errors" ? "Errors" : "Normal";
  const dot = mode === "down" || mode === "errors" ? "red" : mode === "slow" ? "amber" : "green";

  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: "requests", label: "Requests", count: requests.length },
    { id: "webhooks", label: "Webhooks", count: hooks.length },
    { id: "data", label: "Saved data" },
    { id: "behaves", label: "How it behaves" },
  ];

  return (
    <div className="page svc-page">
      <header className="svc-head">
        <span className="svc-tile"><AppTile logo={(part ?? app).logo} size="md" glyph={19} /></span>
        {part ? (
          <h1 className="page__title page__title--crumb">
            <Link to={`/services/${app.id}`} className="crumb">
              {app.name}
            </Link>
            <CaretRight size={18} aria-hidden="true" />
            <span>{part.name}</span>
          </h1>
        ) : (
          <h1 className="page__title">{app.name}</h1>
        )}
        {app.parts?.length ? <PartSwitcher app={app} part={part} /> : null}
        <span className="svc-status">
          <span className={`dot dot--${dot}`} />
          <span className={dot === "red" ? "tone-red" : dot === "amber" ? "tone-amber" : ""}>{statusWord}</span>
          <span className="svc-status__sep"> · </span>
          <span className="mono">{shown}</span>
        </span>
        <div className="svc-head__actions">
          {app.panel && (
            <Link className="text-btn" to={app.panel === "phone" ? `/services/${app.id}` : `/services/${app.id}?view=inbox`}>
              {app.panel === "phone" ? "Customer phones" : "Test inbox"}
            </Link>
          )}
          <TriggerMenu app={app} />
          <AppActions app={app} />
        </div>
      </header>

      <nav className="tabs svc-tabs" aria-label={`${app.name} sections`}>
        {tabs.map((t) => (
          <NavLink
            key={t.id}
            to={`?${app.panel === "phone" ? "view=requests&" : ""}tab=${t.id}`}
            className={() => `tab${tab === t.id ? " is-active" : ""}`}
            replace
          >
            {t.label} {t.count !== undefined && <span className="count">{t.count}</span>}
          </NavLink>
        ))}
      </nav>

      {tab === "requests" && <RequestsTab app={app} events={requests} base={base} sandboxKey={sandboxKey} />}
      {tab === "webhooks" && <WebhooksTab app={app} events={hooks} />}
      {tab === "data" && <DataTab app={app} />}
      {tab === "behaves" && <BehavesTab app={app} part={part} note={behavior ? modeNote(behavior).text : ""} />}
    </div>
  );
}

/* ================= Requests ================= */

function RequestsTab({ app, events, base, sandboxKey }: { app: AppDef; events: ActivityEvent[]; base: string; sandboxKey: string }) {
  const mobile = useMobileLayout();
  const now = useNow(15000);
  const [filter, setFilter] = useState<"all" | "errors">("all");
  const [selected, setSelected] = useState<string | null>(null);

  const errors = useMemo(() => events.filter((e) => (e.httpStatus ?? 0) >= 400 || e.status.tone === "error"), [events]);
  const list = filter === "errors" ? errors : events;
  const current = list.find((e) => e.id === selected) ?? list[0];

  useEffect(() => {
    if (selected && !list.some((e) => e.id === selected)) setSelected(null);
  }, [list, selected]);

  const groups = useMemo(() => {
    const g = new Map<string, ActivityEvent[]>();
    for (const e of list) {
      const k = dayHeading(e.at, now);
      g.set(k, [...(g.get(k) ?? []), e]);
    }
    return [...g.entries()];
  }, [list, now]);

  return (
    <div className="svc-split" data-detail={!!selected}>
      <div className="svc-list">
        <div className="chips chips--list">
          <button className={`chip${filter === "all" ? " is-active" : ""}`} onClick={() => setFilter("all")}>
            All <span className="count">{events.length}</span>
          </button>
          <button className={`chip${filter === "errors" ? " is-active" : ""}`} onClick={() => setFilter("errors")}>
            Errors <span className="count">{errors.length}</span>
          </button>
        </div>

        {list.length === 0 && <p className="svc-empty">{events.length ? "No errors. Nice." : `Nothing has called ${app.name} yet.`}</p>}

        {groups.map(([day, items]) => (
          <section key={day}>
            <h2 className="svc-day">{day}</h2>
            <ul>
              {items.map((e) => (
                <li key={e.id}>
                  <button className={`req${current?.id === e.id && (!mobile || selected) ? " is-selected" : ""}`} onClick={() => setSelected(e.id)} aria-current={current?.id === e.id && (!mobile || !!selected)}>
                    <span className={`req__code mono${(e.httpStatus ?? 0) >= 400 ? " is-error" : ""}`}>{e.httpStatus ?? <Empty />}</span>
                    <span className="req__main">
                      <span className="req__title">{e.title}</span>
                      <span className="req__line mono">
                        {e.method} {e.path}
                      </span>
                    </span>
                    <span className="req__time">{clockTime(e.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <div className="svc-detail">
        {mobile && selected && <PaneBack label="Requests" active onBack={() => setSelected(null)} />}
        {current ? (
          <RequestDetail e={current} app={app} base={base} sandboxKey={sandboxKey} />
        ) : events.length ? (
          <p className="svc-empty">Pick a request to see what happened.</p>
        ) : null}
      </div>
    </div>
  );
}

/** "Today", "Yesterday" or "Mon, Nov 23", then the time to the second: when a row happened. */
const whenText = (at: number) => `${dayHeading(at, Date.now())} at ${clockTimeSec(at)}`;

function curlFor(e: ActivityEvent, base: string, key: string) {
  const d = e.detail;
  const sent = d.sent && d.sent !== "(no body)" && d.sent !== "(form fields)" ? d.sent : "";
  const isJson = sent.trim().startsWith("{");
  const parts = [`curl -X ${e.method} ${base}${e.path}`, `  -H "Authorization: Bearer ${key}"`];
  if (d.idempotencyKey) parts.push(`  -H "Idempotency-Key: ${d.idempotencyKey}"`);
  if (sent) {
    if (isJson) parts.push(`  -H "Content-Type: application/json"`, `  -d '${sent.replace(/\s*\n\s*/g, " ")}'`);
    else for (const line of sent.split("\n")) parts.push(`  -d "${line}"`);
  }
  return parts.join(" \\\n");
}

function RequestDetail({ e, app, base, sandboxKey }: { e: ActivityEvent; app: AppDef; base: string; sandboxKey: string }) {
  // Every request keeps what was sent, what the fake answered and how long it took.
  const d = e.detail;
  const failed = (e.httpStatus ?? 0) >= 400;
  return (
    <article className="detail" aria-label={e.title}>
      <header className="detail__head">
        <div>
          <h2 className="detail__title">
            {e.title}
            {failed && (
              <span className="status status--red detail__code mono">
                <span className="dot dot--red" />
                {e.status.text}
              </span>
            )}
          </h2>
          <div className="detail__line mono">
            {e.method} {e.path}
          </div>
        </div>
        <button className="btn" onClick={() => copy(curlFor(e, base, sandboxKey), "Copied as curl")}>
          Copy as curl
        </button>
      </header>

      <dl className="meta">
        <div>
          <dt>When</dt>
          <dd>{whenText(e.at)}</dd>
        </div>
        <div>
          <dt>Took</dt>
          <dd>{formatDuration(d.tookMs)}</dd>
        </div>
        <div>
          <dt>From</dt>
          <dd>
            {d.from.split(" \u00b7 ")[0]}
            {DOT}
            <span className="mono">{d.from.split(" \u00b7 ")[1]}</span>
          </dd>
        </div>
        <div>
          <dt>Idempotency key</dt>
          <dd className="mono">{d.idempotencyKey ?? <Empty />}</dd>
        </div>
        {d.whyFailed && (
          <div className="meta__wide">
            <dt>Why it failed</dt>
            <dd>
              {d.whyFailed.text}{" "}
              <Link className="link" to={d.whyFailed.to}>
                {d.whyFailed.linkLabel}
              </Link>
            </dd>
          </div>
        )}
      </dl>

      <section className="detail__section">
        <h3>What your app sent</h3>
        <pre className="code">{d.sent}</pre>
      </section>

      <section className="detail__section">
        <h3>What the fake answered</h3>
        <pre className="code">{d.answered}</pre>
      </section>

      {d.webhooks.length > 0 && (
        <section className="detail__section">
          <h3>Webhooks this sent to your app</h3>
          <ul className="hooks">
            {d.webhooks.map((w) => (
              <HookRow key={w.id} w={w} onResend={() => actions.resendDelivery(e.id, w.id)} />
            ))}
          </ul>
        </section>
      )}
      <span hidden>{app.id}</span>
    </article>
  );
}

function HookRow({ w, onResend }: { w: WebhookDelivery; onResend: () => void }) {
  const bad = w.answered !== null && w.answered >= 400;
  return (
    <li className="hook">
      <div className="hook__main">
        <div className="hook__name mono">{w.name}</div>
        <div className={`hook__state${bad ? " tone-red" : ""}`}>
          {w.answered === null ? "Waiting for your app" : `Your app answered ${w.answered}`}
          {bad && w.retryInMin ? `${DOT}tries again in ${w.retryInMin} min` : ""}
        </div>
      </div>
      <span className="hook__time">{clockTime(w.at)}</span>
      <button className="btn" onClick={onResend}>
        Send again
      </button>
    </li>
  );
}

/* ================= Webhooks ================= */

function WebhooksTab({ app, events }: { app: AppDef; events: ActivityEvent[] }) {
  const mobile = useMobileLayout();
  const [selected, setSelected] = useState<string | null>(null);
  const current = events.find((e) => e.id === selected) ?? events[0];
  const now = useNow(15000);
  const groups = useMemo(() => {
    const g = new Map<string, ActivityEvent[]>();
    for (const e of events) g.set(dayHeading(e.at, now), [...(g.get(dayHeading(e.at, now)) ?? []), e]);
    return [...g.entries()];
  }, [events, now]);

  if (!events.length) {
    return (
      <div className="svc-empty-page">
        <p className="empty__title">No webhooks yet</p>
        <p className="empty__body">When {app.name} sends your app an event, each delivery shows up here with what your app answered.</p>
      </div>
    );
  }

  return (
    <div className="svc-split" data-detail={!!selected && current?.id === selected}>
      <div className="svc-list">
        {groups.map(([day, items]) => (
          <section key={day}>
            <h2 className="svc-day">{day}</h2>
            <ul>
              {items.map((e) => (
                <li key={e.id}>
                  <button className={`req${current?.id === e.id && (!mobile || selected === e.id) ? " is-selected" : ""}`} onClick={() => setSelected(e.id)}>
                    <span className={`req__code mono${(e.httpStatus ?? 0) >= 400 ? " is-error" : ""}`}>{e.httpStatus ?? <Empty />}</span>
                    <span className="req__main">
                      <span className="req__title mono-title">{e.title}</span>
                      <span className="req__line mono">{e.attention ? "Failed, tries again" : e.status.tone === "muted" ? "Sending" : "Delivered"}</span>
                    </span>
                    <span className="req__time">{clockTime(e.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <div className="svc-detail">
        {mobile && selected && current?.id === selected && <PaneBack label="Webhooks" active onBack={() => setSelected(null)} />}
        {current && (
          <article className="detail">
            <header className="detail__head">
              <div>
                <h2 className="detail__title mono-title">{current.title}</h2>
                <div className="detail__line mono">{current.lineOverride?.replace(/^.*→ /, "→ ") ?? "→ your app"}</div>
              </div>
              <button className="btn" onClick={() => actions.resendWebhook(current.id)}>
                Send again
              </button>
            </header>
            <dl className="meta">
              <div>
                <dt>When</dt>
                <dd>{whenText(current.at)}</dd>
              </div>
              <div>
                <dt>Your app answered</dt>
                <dd className={(current.httpStatus ?? 0) >= 400 ? "tone-red" : ""}>{current.httpStatus ?? "Nothing"}</dd>
              </div>
            </dl>
            <section className="detail__section">
              <h3>What was sent</h3>
              <pre className="code">{current.detail.sent}</pre>
            </section>
            <section className="detail__section">
              <h3>What your app answered</h3>
              <pre className="code">{current.detail.answered}</pre>
            </section>
          </article>
        )}
      </div>
    </div>
  );
}

/* ================= Saved data ================= */

function DataTab({ app }: { app: AppDef }) {
  const collections = useStore((s) => s.savedData[app.id]);
  const [active, setActive] = useState("");
  useEffect(() => {
    void actions.loadSavedData(app.id);
  }, [app.id]);

  if (!collections) return <div className="svc-empty-page" aria-busy="true" />;
  if (!collections.some((c) => c.records.length)) {
    return (
      <div className="svc-empty-page">
        <p className="empty__title">Nothing saved yet</p>
        <p className="empty__body">Records {app.name} keeps for your app show up here once your app creates some.</p>
      </div>
    );
  }
  const col = collections.find((c) => c.id === active) ?? collections[0]!;
  return (
    <div className="data">
      <div className="chips chips--list">
        {collections.map((c) => (
          <button key={c.id} className={`chip${col.id === c.id ? " is-active" : ""}`} onClick={() => setActive(c.id)}>
            {c.label} <span className="count">{c.records.length}</span>
          </button>
        ))}
      </div>
      <ul className="records">
        {col.records.map((r) => (
          <li key={r.id} className="record">
            <div className="record__main">
              <div className="record__primary">{r.primary}</div>
              <div className="record__secondary">{r.secondary}</div>
            </div>
            <span className={`record__meta${r.tone === "error" ? " tone-red" : r.tone === "warn" ? " tone-amber" : ""}`}>{r.meta}</span>
            <span className="record__id mono">{r.id}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ================= How it behaves ================= */

function BehavesTab({ app, part, note }: { app: AppDef; part?: AppPart; note: string }) {
  const label = part ? `${app.name} ${part.name}` : app.name;
  return (
    <div className="behaves">
      <p className="block__sub" style={{ maxWidth: 520 }}>
        These are {label}’s settings from Break things. {note && <>Right now: {note.charAt(0).toLowerCase() + note.slice(1)}.</>}
      </p>
      <div className="behaves__row">
        <ModeControl id={part ? `${app.id}:${part.id}` : app.id} />
      </div>
      {app.id === "stripe" && (
        <section style={{ marginTop: 40 }}>
          <h2 className="block__title">Card payments</h2>
          <p className="block__sub">Decide how the next card payment ends before you press Pay in your app.</p>
          <CardControls />
        </section>
      )}
      <p className="block__sub" style={{ marginTop: 32 }}>
        See every service at once in{" "}
        <Link className="link" to="/break">
          Break things
        </Link>
        .
      </p>
    </div>
  );
}
