import { CaretRight, Lightning, MagnifyingGlass } from "@phosphor-icons/react";
import { useCallback, useDeferredValue, useMemo, useState } from "react";
import { Link } from "react-router";
import { EventRow } from "../components/EventRow";
import { Modal } from "../components/Modal";
import { APP_BY_ID } from "../data/catalog";
import { actions, useStore } from "../data/store";
import { useConnectAll } from "../data/useConnect";
import type { ActivityEvent } from "../data/types";
import { copy } from "../lib/clipboard";
import { dayHeading } from "../lib/format";
import { useNow } from "../lib/useNow";
import { useMobileLayout } from "../lib/useMobileLayout";

type Filter = "all" | "attention" | "webhook" | "messages" | "ai";

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "attention", label: "Needs a look" },
  { id: "webhook", label: "Webhooks" },
  { id: "messages", label: "Texts and email" },
  { id: "ai", label: "AI" },
];

const matches = (e: ActivityEvent, f: Filter) =>
  f === "all" ||
  (f === "attention" && !!e.attention) ||
  (f === "webhook" && e.kind === "webhook") ||
  (f === "messages" && (e.tag === "texts" || e.tag === "email")) ||
  (f === "ai" && e.tag === "ai");

/** The triggers shown in "Make something happen", in the order the handoff designed. */
const RAIL: Array<[string, string]> = [
  ["quo", "text.inbound"],
  ["stripe", "payment.succeeded"],
  ["stripe", "payment.declined"],
  ["stripe", "payout.paid"],
  ["resend", "email.bounced"],
  ["twilio", "text.failed"],
];

const JUST_NOW_MS = 3 * 60 * 1000;

export function Activity() {
  const mobile = useMobileLayout();
  const events = useStore((s) => s.events);
  const paused = useStore((s) => s.paused);
  const enabled = useStore((s) => s.enabled);
  const connected = useStore((s) => s.connected);
  const stream = useStore((s) => s.stream);
  const serverTriggers = useStore((s) => s.triggers);
  const seeds = useStore((s) => s.seeds);
  const activeSeed = useStore((s) => s.activeSeed);
  const now = useNow(5000);

  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [triggerOpen, setTriggerOpen] = useState(false);
  const closeTriggers = useCallback(() => setTriggerOpen(false), []);
  const deferred = useDeferredValue(query);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: events.length, attention: 0, webhook: 0, messages: 0, ai: 0 };
    for (const e of events) {
      if (e.attention) c.attention++;
      if (e.kind === "webhook") c.webhook++;
      if (e.tag === "texts" || e.tag === "email") c.messages++;
      if (e.tag === "ai") c.ai++;
    }
    return c;
  }, [events]);

  const groups = useMemo(() => {
    const q = deferred.trim().toLowerCase();
    const list = events.filter((e) => matches(e, filter)).filter((e) => {
      if (!q) return true;
      return `${e.id} ${e.path} ${e.sentence} ${e.lineOverride ?? ""} ${APP_BY_ID[e.appId]?.name ?? ""}`.toLowerCase().includes(q);
    });
    const attention: ActivityEvent[] = [];
    const recent: ActivityEvent[] = [];
    // Everything older is grouped by day: "Earlier today", then "Yesterday", "Mon, Nov 23", ...
    const earlier = new Map<string, ActivityEvent[]>();
    for (const e of list) {
      if (e.attention) attention.push(e);
      else if (now - e.at < JUST_NOW_MS) recent.push(e);
      else {
        const day = dayHeading(e.at, now);
        const label = day === "Today" ? "Earlier today" : day;
        earlier.set(label, [...(earlier.get(label) ?? []), e]);
      }
    }
    return [
      { id: "attention", label: "Needs a look", items: attention },
      { id: "recent", label: "Just now", items: recent },
      ...[...earlier.entries()].map(([label, items]) => ({ id: `earlier-${label}`, label, items })),
    ].filter((g) => g.items.length);
  }, [events, filter, deferred, now]);

  const connectAll = useConnectAll();

  const ago = connected ? Math.max(0, Math.round((now - connected.at) / 1000)) : 0;
  const agoText = ago < 90 ? `${ago} s` : `${Math.round(ago / 60)} min`;
  const seed = seeds.find((x) => x.id === activeSeed);
  // The server names what each app can really do, with a hint read from its own records.
  const triggers = RAIL.map(([a, t]) => ({ app: APP_BY_ID[a], trig: serverTriggers[a]?.find((x) => x.id === t) })).filter(
    (x) => x.app && x.trig && enabled.includes(x.app.id),
  );
  const triggerList = (
    <>
      <ul className="rail__list">
        {triggers.map(({ app, trig }) => (
          <li key={`${app!.id}:${trig!.id}`}>
            <button className="rail__item" onClick={() => {
              if (mobile) closeTriggers();
              void actions.trigger(app!.id, trig!.id);
            }}>
              <span className="rail__text">
                <span className="rail__name">{trig!.label}</span>
                <span className="rail__hint">{trig!.hint}</span>
              </span>
              <CaretRight size={20} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <div className="rail__seed">
        <div className="eyebrow">Starting data</div>
        <div className="rail__seed-name">{seed?.name ?? "Empty"}</div>
        <p className="rail__seed-blurb">{seed?.short}</p>
        <Link className="link" to="/break#starting-data" onClick={closeTriggers}>Change</Link>
      </div>
    </>
  );

  return (
    <div className="split">
      <section className="split__main page" aria-labelledby="activity-title">
        <header className="page__head activity__head">
          <h1 className="page__title" id="activity-title">
            Activity
          </h1>
          <span className={`live${paused || stream === "down" ? " is-paused" : ""}`}>
            <span className="dot dot--green" />
            {paused ? "Paused" : stream === "down" ? "Reconnecting" : "Live"}
          </span>
          {mobile && (
            <button className="btn activity__trigger" aria-label="Make something happen" onClick={() => setTriggerOpen(true)}>
              <Lightning size={17} aria-hidden="true" />
              Trigger
            </button>
          )}
          <div className="activity__tools">
            <label className="input activity__search">
              {mobile && <MagnifyingGlass size={17} aria-hidden="true" />}
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={mobile ? "Search activity" : "Find by ID, path or phone number"} aria-label="Find by ID, path or phone number" />
            </label>
            <button className="text-btn" onClick={() => actions.setPaused(!paused)}>
              {paused ? "Resume" : "Pause"}
            </button>
            <button className="text-btn" onClick={() => actions.clearActivity()} disabled={!events.length}>
              Clear
            </button>
          </div>
        </header>

        <p className="activity__connected">
          {!connected ? (
            <>Waiting for your app. Nothing has called Lookalyke yet. </>
          ) : (
            <>
              Your app is connected. Last request {agoText} ago from <span className="mono">{connected.from}</span>.{" "}
            </>
          )}
          <button className="link" onClick={() => copy(connectAll.envText(), "Copied the lines for .dev.vars")}>
            Copy the lines for .dev.vars
          </button>
        </p>

        <div className="chips activity__chips" role="tablist" aria-label="Filter">
          {FILTERS.map((f) => (
            <button key={f.id} role="tab" aria-selected={filter === f.id} className={`chip${filter === f.id ? " is-active" : ""}`} onClick={() => setFilter(f.id)}>
              {f.label} <span className="count">{counts[f.id]}</span>
            </button>
          ))}
        </div>

        {groups.length === 0 && (
          <div className="empty">
            <p className="empty__title">{events.length === 0 ? "Nothing yet" : "Nothing matches"}</p>
            <p className="empty__body">
              {events.length === 0
                ? "Requests from your app show up here as they happen."
                : "Try a different filter, or search for an ID, a path or a phone number."}
            </p>
          </div>
        )}

        {groups.map((g) => (
          <section key={g.id} className="group" aria-label={g.label}>
            <h2 className="group__title">
              {g.label} <span className="count">{g.items.length}</span>
            </h2>
            <ul className="rows">
              {g.items.map((e) => (
                <EventRow key={e.id} event={e} now={now} />
              ))}
            </ul>
          </section>
        ))}
      </section>

      {!mobile && <aside className="rail" aria-labelledby="rail-title">
        <h2 className="rail__title" id="rail-title">
          Make something happen
        </h2>
        <p className="rail__lede">Things that normally come from outside. Your app gets the same webhook the real service would send.</p>

        {triggerList}
      </aside>}
      {mobile && triggerOpen && (
        <Modal title="Make something happen" onClose={closeTriggers} actions={<button className="btn" onClick={closeTriggers}>Done</button>}>
          {triggerList}
        </Modal>
      )}
    </div>
  );
}
