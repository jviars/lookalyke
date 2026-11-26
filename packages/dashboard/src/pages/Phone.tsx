import { ArrowUp, Image as ImageIcon, MagnifyingGlass, Plus } from "@phosphor-icons/react";
import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { Avatar } from "../components/Avatar";
import { AppActions } from "../components/Connect";
import { AppTile } from "../components/AppIcon";
import { PaneBack } from "../components/PaneBack";
import { actions, useStore } from "../data/store";
import type { AppDef, Phone as PhoneT, PhoneMessage, TextOutcome } from "../data/types";
import { copy } from "../lib/clipboard";
import { clockTime, dividerStamp, formatPhone, listStamp } from "../lib/format";
import { useNow } from "../lib/useNow";
import { useMobileLayout } from "../lib/useMobileLayout";
import { useStickToBottom } from "../lib/useStick";

type Filter = "all" | "unread" | "opted";

const QUICK = ["YES", "STOP", "Can you come Thursday instead?", "Running 10 minutes late"];

const lastAt = (p: PhoneT) => p.messages[p.messages.length - 1]?.at ?? 0;

/**
 * You hold the customer's phone. Your app's texts are on the left, your
 * replies on the right. Sending posts the same inbound-message webhook the
 * real service would.
 */
export function Phone({ app }: { app: AppDef }) {
  const mobile = useMobileLayout();
  const book = useStore((s) => s.phones[app.id]);
  const phones = useMemo(() => book?.phones ?? [], [book]);
  const now = useNow(20000);
  useEffect(() => {
    void actions.loadPhones(app.id);
  }, [app.id]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [drawer, setDrawer] = useState(false);

  const sorted = useMemo(() => [...phones].sort((a, b) => lastAt(b) - lastAt(a)), [phones]);
  const counts = useMemo(() => ({ all: phones.length, unread: phones.filter((p) => p.unread).length, opted: phones.filter((p) => p.optedOut).length }), [phones]);
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sorted
      .filter((p) => (filter === "unread" ? p.unread : filter === "opted" ? p.optedOut : true))
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.number.replace(/\D/g, "").includes(q.replace(/\D/g, "") || "\u0000") || p.number.includes(q));
  }, [sorted, filter, query]);

  const current = phones.find((p) => p.id === selectedId) ?? sorted[0];
  const showChat = !!selectedId && current?.id === selectedId;
  const backToPhones = () => {
    setDrawer(false);
    setSelectedId(null);
  };

  // Still asking the server: draw the frame, not an empty state that is about to be wrong.
  if (!book) return <div className="phone" aria-busy="true" />;

  return (
    <div className="phone" data-pane={showChat ? (drawer ? "details" : "chat") : "list"}>
      <section className="phone__list" aria-label="Customer phones">
        <header className="phone__list-head">
          <AppTile logo={app.logo} size="sm" glyph={13} />
          <h1>Customer phones</h1>
          <button className="icon-btn" aria-label="Add a phone" aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
            <Plus size={18} />
          </button>
        </header>
        {mobile && <Link className="link phone__requests" to={`/services/${app.id}?view=requests`}>See {app.name}’s requests</Link>}

        {adding && (
          <AddPhone
            app={app}
            onDone={(id) => {
              setAdding(false);
              if (id) {
                if (mobile) setDrawer(false);
                setSelectedId(id);
              }
            }}
          />
        )}

        <label className="input phone__search">
          <MagnifyingGlass size={16} aria-hidden="true" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a name or number" aria-label="Find a name or number" />
        </label>

        <div className="chips chips--phone" role="tablist">
          {(
            [
              ["all", "All", counts.all],
              ["unread", "Unread", counts.unread],
              ["opted", "Opted out", counts.opted],
            ] as const
          ).map(([id, label, n]) => (
            <button key={id} role="tab" aria-selected={filter === id} className={`chip${filter === id ? " is-active" : ""}`} onClick={() => setFilter(id)}>
              {label} <span className="count">{n}</span>
            </button>
          ))}
        </div>

        <ul className="contacts">
          {list.map((p) => {
            const last = p.messages[p.messages.length - 1];
            return (
              <li key={p.id}>
                <button
                  className={`contact${current?.id === p.id && (!mobile || showChat) ? " is-selected" : ""}${p.unread ? " is-unread" : ""}`}
                  onClick={() => {
                    setSelectedId(p.id);
                    if (mobile) setDrawer(false);
                    actions.markRead(app.id, p.id);
                  }}
                >
                  <Avatar name={p.name} tint={p.tint} size={40} />
                  <span className="contact__main">
                    <span className="contact__top">
                      <span className="contact__name">{p.name}</span>
                      <span className="contact__time">{last ? listStamp(last.at, now) : ""}</span>
                    </span>
                    <span className="contact__bottom">
                      <span className="contact__preview">{last ? `${last.from === "you" ? "You: " : ""}${last.text ?? "Photo"}` : "No texts yet"}</span>
                      {p.optedOut ? <span className="contact__tag">Opted out</span> : p.unread ? <span className="dot dot--green" role="img" aria-label="Unread" /> : null}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
          {list.length === 0 && <li className="contacts__empty">{phones.length === 0 ? "No phones yet." : "No phones match."}</li>}
        </ul>
      </section>

      {current && (!mobile || showChat) && (
        <Conversation
          key={current.id} phone={current} app={app} business={book.businessNumber} now={now}
          drawerOpen={drawer} onDrawer={() => setDrawer((v) => !v)} onBack={mobile ? backToPhones : undefined}
        />
      )}
      {!current && !mobile && <div className="chat chat--empty">Add a phone to start texting as a customer.</div>}
      {current && (!mobile || (showChat && drawer)) && (
        <Details key={`d-${current.id}`} phone={current} app={app} open={drawer} onBack={mobile ? () => setDrawer(false) : undefined} />
      )}
    </div>
  );
}

function AddPhone({ app, onDone }: { app: AppDef; onDone: (id?: string) => void }) {
  const [name, setName] = useState("");
  const [number, setNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!number.trim() || busy) return;
    setBusy(true);
    const id = await actions.addPhone(app.id, name.trim(), number.trim());
    setBusy(false);
    if (id) onDone(id);
  };
  return (
    <form className="add-phone" onSubmit={submit}>
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" aria-label="Name" />
      <input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="(555) 010-0000" aria-label="Phone number" className="mono" />
      <div className="add-phone__actions">
        <button type="button" className="btn btn--sm" onClick={() => onDone()}>
          Cancel
        </button>
        <button type="submit" className="btn btn--sm btn--primary" disabled={!number.trim() || busy}>
          Add phone
        </button>
      </div>
    </form>
  );
}

/* ---------------- Conversation ---------------- */

interface Cluster {
  key: string;
  from: "app" | "you";
  items: PhoneMessage[];
  divider?: string;
}

function cluster(messages: PhoneMessage[], now: number): Cluster[] {
  const out: Cluster[] = [];
  let lastAtMs = 0;
  for (const m of messages) {
    const prev = out[out.length - 1];
    const gap = m.at - lastAtMs;
    // A divider when the conversation starts, changes day, or resumes after an hour.
    const divider = !prev || new Date(m.at).toDateString() !== new Date(lastAtMs).toDateString() || gap > 60 * 60 * 1000 ? dividerStamp(m.at, now) : undefined;
    if (prev && prev.from === m.from && !divider) prev.items.push(m);
    else out.push({ key: m.id, from: m.from, items: [m], divider });
    lastAtMs = m.at;
  }
  return out;
}

/** The number your app texts from, as the server names it: "(555) 010-0100" as it is, "+15550100100" formatted. */
const businessDisplay = (n: string) => (/^\+\d+$/.test(n) ? formatPhone(n) : n);

function Conversation({ phone, app, business: businessNumber, now, drawerOpen, onDrawer, onBack }: { phone: PhoneT; app: AppDef; business: string; now: number; drawerOpen: boolean; onDrawer: () => void; onBack?: () => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const clusters = useMemo(() => cluster(phone.messages, now), [phone.messages, now]);
  const scroller = useStickToBottom<HTMLDivElement>(phone.messages.length);
  const business = businessDisplay(businessNumber);
  const first = phone.name.split(" ")[0] ?? phone.name;

  const send = async (value: string, attachment?: { name: string; size: string }) => {
    if (sending) return;
    setSending(true);
    const sent = await actions.sendAsPhone(app.id, phone.id, value, attachment);
    setSending(false);
    if (sent) setText("");
  };

  return (
    <section className="chat" aria-label={`Conversation with ${phone.name}`}>
      {onBack && <PaneBack label="Phones" active={!drawerOpen} onBack={onBack} />}
      <header className="chat__head">
        <Avatar name={phone.name} tint={phone.tint} size={33} />
        <div className="chat__who">
          <div className="chat__name">{phone.name}</div>
          <div className="chat__num mono">{phone.number}</div>
        </div>
        <div className="pill">
          <span className="pill__label">Your app texts from</span> <span className="mono">{business}</span>
        </div>
        <button className="chat__details-btn" aria-expanded={drawerOpen} aria-controls="phone-details" onClick={onDrawer}>
          Details
        </button>
        <AppActions app={app} />
      </header>

      <div className="chat__scroll" ref={scroller}>
        <div className="chat__intro">
          <Avatar name={phone.name} tint={phone.tint} size={64} />
          <div className="chat__intro-name">{phone.name}</div>
          <p>
            You’re holding {first}’s phone. What you send here reaches your app the way a real text would.
          </p>
        </div>

        {clusters.map((c) => (
          <Fragment key={c.key}>
            {c.divider && <div className="chat__divider">{c.divider}</div>}
            <div className={`cluster cluster--${c.from}`}>
              {c.items.map((m, i) => {
                const last = i === c.items.length - 1;
                return (
                  <Fragment key={m.id}>
                    {m.attachment && (
                      <div className="media" role="img" aria-label={`Photo ${m.attachment.name}`}>
                        <ImageIcon size={20} />
                        <span className="mono">
                          {m.attachment.name} · {m.attachment.size}
                        </span>
                      </div>
                    )}
                    {m.text && <div className={`bubble${last ? " has-tail" : ""}`}>{m.text}</div>}
                  </Fragment>
                );
              })}
              {(() => {
                const lastMsg = c.items[c.items.length - 1]!;
                const status = lastMsg.status;
                if (!status) return null;
                const isToday = new Date(lastMsg.at).toDateString() === new Date(now).toDateString();
                return (
                  <div className="cluster__status">
                    {status === "Delivered" && isToday ? `Delivered ${clockTime(lastMsg.at)}` : status.replace(" · ", "\u2009·\u2009")}
                  </div>
                );
              })()}
            </div>
          </Fragment>
        ))}
      </div>

      <div className="chat__foot">
        <div className="quick" role="group" aria-label="Quick replies">
          {QUICK.map((q) => (
            <button key={q} className="quick__chip" onClick={() => send(q)}>
              {q}
            </button>
          ))}
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
          }}
        >
          <button type="button" className="composer__plus" aria-label="Attach a photo" onClick={() => send("", { name: "photo.jpg", size: "0.8 MB" })}>
            <Plus size={18} />
          </button>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`Text as ${first}`} aria-label={`Text as ${first}`} />
          <button type="submit" className="composer__send" aria-label="Send" disabled={!text.trim() || sending}>
            <ArrowUp size={17} weight="bold" />
          </button>
        </form>
      </div>
    </section>
  );
}

/* ---------------- Right pane: this phone ---------------- */

const OUTCOMES: Array<{ id: TextOutcome; title: string; sub: string }> = [
  { id: "delivered", title: "Is delivered", sub: "Sent, then delivered" },
  { id: "fails", title: "Fails", sub: "Sent, then failed" },
  { id: "never", title: "Never arrives", sub: "Stays on sending" },
];

function Details({ phone, app, open, onBack }: { phone: PhoneT; app: AppDef; open: boolean; onBack?: () => void }) {
  const target = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox)?.webhookTargets[app.id] ?? "");
  const webhookPath = (() => {
    try {
      return new URL(target).pathname;
    } catch {
      return target;
    }
  })();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(phone.name);
  const [confirm, setConfirm] = useState(false);
  const first = phone.name.split(" ")[0] ?? phone.name;

  const saveName = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && name.trim() !== phone.name) void actions.updatePhone(app.id, phone.id, { name: name.trim() });
    setRenaming(false);
  };

  return (
    <aside className={`details${open ? " is-open" : ""}`} id="phone-details" aria-label="This phone">
      {onBack && <PaneBack label="Conversation" active onBack={onBack} />}
      <div className="details__who">
        <Avatar name={phone.name} tint={phone.tint} size={56} />
        {renaming ? (
          <form onSubmit={saveName}>
            <input className="details__rename" autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={saveName} aria-label="Name" />
          </form>
        ) : (
          <div className="details__name">{phone.name}</div>
        )}
        <div className="details__num mono">{phone.number}</div>
        <div className="details__btns">
          <button className="pill-btn" onClick={() => setRenaming(true)}>
            Rename
          </button>
          <button className="pill-btn" onClick={() => copy(phone.number, "Copied the number")}>
            Copy number
          </button>
        </div>
      </div>

      <h2 className="details__h">Your app’s next text to {first}</h2>
      <div className="details__radios" role="radiogroup" aria-label="How your app's next text ends">
        {OUTCOMES.map((o) => (
          <button key={o.id} role="radio" aria-checked={phone.nextOutcome === o.id} className={`radio${phone.nextOutcome === o.id ? " is-active" : ""}`} onClick={() => actions.setNextOutcome(app.id, phone.id, o.id)}>
            <span className="radio__mark" />
            <span className="radio__text">
              <span className="radio__title">{o.title}</span>
              <span className="radio__sub">{o.sub}</span>
            </span>
          </button>
        ))}
      </div>

      <dl className="details__facts">
        <div className="fact fact--toggle">
          <dt>Opted out</dt>
          <dd>
            <button className="toggle" role="switch" aria-checked={phone.optedOut} aria-label="Opted out" onClick={() => actions.updatePhone(app.id, phone.id, { optedOut: !phone.optedOut })} />
          </dd>
        </div>
        <div className="fact">
          <dt>Texts from your app</dt>
          <dd>{phone.textsFromApp}</dd>
        </div>
        <div className="fact">
          <dt>Replies sent</dt>
          <dd>{phone.repliesSent}</dd>
        </div>
        <div className="fact fact--stack">
          <dt>Webhook address</dt>
          <dd className="mono">{webhookPath || "Not set"}</dd>
        </div>
      </dl>

      <div className="details__foot">
        <Link className="details__link" to={`/services/${app.id}?view=requests`}>
          See {app.name}’s requests
        </Link>
        <button
          className="details__delete"
          onClick={() => {
            if (!confirm) {
              setConfirm(true);
              setTimeout(() => setConfirm(false), 2500);
            } else void actions.deletePhone(app.id, phone.id);
          }}
        >
          {confirm ? "Click again to delete" : "Delete this phone"}
        </button>
      </div>
    </aside>
  );
}
