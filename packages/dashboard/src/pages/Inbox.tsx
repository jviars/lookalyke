import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { AppActions } from "../components/Connect";
import { PaneBack } from "../components/PaneBack";
import { actions, useStore } from "../data/store";
import type { AppDef } from "../data/types";
import { clockTime, dayHeading } from "../lib/format";
import { useNow } from "../lib/useNow";
import { useMobileLayout } from "../lib/useMobileLayout";

type View = "html" | "text" | "source";

/**
 * Every email the app sent, rendered, in the spirit of Mailpit. Mail is shown
 * in a sandboxed frame: no scripts, no navigation, nothing leaves the page.
 */
export function Inbox({ app }: { app: AppDef }) {
  const mobile = useMobileLayout();
  const all = useStore((s) => s.emails);
  const loaded = useStore((s) => !!s.loaded[`inbox:${app.id}`]);
  const emails = useMemo(() => all.filter((m) => m.appId === app.id), [all, app.id]);
  useEffect(() => {
    void actions.loadInbox(app.id);
  }, [app.id]);
  const now = useNow(30000);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>("html");
  const [query, setQuery] = useState("");

  const list = emails.filter((m) => !query.trim() || `${m.subject} ${m.to} ${m.from}`.toLowerCase().includes(query.trim().toLowerCase()));
  const current = list.find((m) => m.id === selected) ?? list[0];
  const showMessage = !!selected && current?.id === selected;

  return (
    <div className="inbox" data-detail={showMessage}>
      <section className="inbox__list" aria-label="Messages">
        <header className="inbox__head">
          <div>
            <h1>{app.name} test inbox</h1>
            <p>
              {emails.length} {emails.length === 1 ? "email" : "emails"} · <Link to={`/services/${app.id}`}>See requests</Link>
            </p>
          </div>
          {mobile && !showMessage && <AppActions app={app} />}
        </header>
        <label className="input inbox__search">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find an email" aria-label="Find an email" />
        </label>
        <ul>
          {list.map((m) => (
            <li key={m.id}>
              <button className={`mail${current?.id === m.id && (!mobile || showMessage) ? " is-selected" : ""}`} onClick={() => setSelected(m.id)}>
                <span className="mail__top">
                  <span className="mail__to">{m.to}</span>
                  <span className="mail__time">{dayHeading(m.at, now) === "Today" ? clockTime(m.at) : dayHeading(m.at, now)}</span>
                </span>
                <span className="mail__subject">{m.subject}</span>
                {m.status === "bounced" && <span className="mail__bounce tone-red">Bounced</span>}
              </button>
            </li>
          ))}
          {list.length === 0 && loaded && <li className="svc-empty">{emails.length ? "No email matches." : `Nothing has been sent through ${app.name} yet.`}</li>}
        </ul>
      </section>

      <section className="inbox__view" aria-label="Message">
        {mobile && showMessage && <PaneBack label="Messages" active onBack={() => setSelected(null)} />}
        {current ? (
          <>
            <header className="inbox__meta">
              <div className="inbox__top">
                <h2>{current.subject}</h2>
                <AppActions app={app} />
              </div>
              <dl>
                <div>
                  <dt>From</dt>
                  <dd>{current.from}</dd>
                </div>
                <div>
                  <dt>To</dt>
                  <dd>{current.to}</dd>
                </div>
                <div>
                  <dt>Sent</dt>
                  <dd>
                    {dayHeading(current.at, now)} at {clockTime(current.at)}
                    {current.status === "bounced" && <span className="tone-red"> · Bounced</span>}
                  </dd>
                </div>
              </dl>
              <div className="tabs inbox__tabs" role="tablist">
                {(["html", "text", "source"] as const).map((v) => (
                  <button key={v} role="tab" aria-selected={view === v} className={`tab${view === v ? " is-active" : ""}`} onClick={() => setView(v)}>
                    {v === "html" ? "HTML" : v === "text" ? "Text" : "Source"}
                  </button>
                ))}
              </div>
            </header>
            <div className="inbox__body">
              {view === "html" && <iframe className="inbox__frame" title={`Email: ${current.subject}`} sandbox="" srcDoc={current.html} />}
              {view === "text" && <pre className="code">{current.text}</pre>}
              {view === "source" && <pre className="code">{current.html}</pre>}
            </div>
          </>
        ) : (
          <>
            <div className="inbox__top inbox__top--bare">
              <AppActions app={app} />
            </div>
            <p className="svc-empty" style={{ padding: 32 }}>
              {loaded && emails.length === 0 ? "Email your app sends shows up here, rendered the way a mail app would." : "Pick an email to see it."}
            </p>
          </>
        )}
      </section>
    </div>
  );
}
