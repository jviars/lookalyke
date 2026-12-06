import { ArrowCounterClockwise, ArrowSquareOut, Check, Copy, DotsThree, Link as LinkIcon, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link } from "react-router";
import { buildEnv, envValue, type ResolvedConnect, type ResolvedField } from "../data/connect";
import { actions, selectors, useStore } from "../data/store";
import { useConnect } from "../data/useConnect";
import type { AppDef } from "../data/types";
import { writeClipboard } from "../lib/clipboard";
import { maskSecret } from "../lib/format";
import { isHosted, listenCommand } from "../lib/listen";
import { Modal } from "./Modal";

/* ================================================================== */
/* Copy button: icon at rest, "Copied" for a moment. Always copies the */
/* real value, even while the screen shows it masked.                  */
/* ================================================================== */

export function useCopied(ms = 1600) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const run = useCallback(
    async (text: string) => {
      await writeClipboard(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), ms);
    },
    [ms],
  );
  return { copied, run };
}

export function CopyIconButton({ value, label }: { value: string; label: string }) {
  const { copied, run } = useCopied();
  return (
    <button type="button" className={`cfield__copy${copied ? " is-copied" : ""}`} aria-label={copied ? "Copied" : `Copy ${label}`} onClick={() => run(value)}>
      {copied ? <Check size={16} weight="bold" aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
      {copied && <span>Copied</span>}
    </button>
  );
}

/* ================================================================== */
/* The fields: one row per value the app needs. Used by the panel's    */
/* Keys tab and by Setup.                                              */
/* ================================================================== */

interface FieldsProps {
  connect: ResolvedConnect;
  /** Show every secret at once; the same switch for all rows. */
  reveal: boolean;
  onToggleReveal: () => void;
  /**
   * Setup lets the webhook address be edited; the panel shows it read-only. `check` says what is wrong with an
   * address (the server may refuse it outright, or accept one it will not send to), `onAllow` puts its host on the list.
   */
  editable?: { value: string; onCommit: (v: string) => void; check: (url: string) => null | "invalid" | "not-allowed"; onAllow: (url: string) => void };
}

export function ConnectFields({ connect, reveal, onToggleReveal, editable }: FieldsProps) {
  return (
    <div className="cfields">
      {connect.fields.map((f) => (
        <FieldRow key={f.id} field={f} appId={connect.appId} reveal={reveal} onToggleReveal={onToggleReveal} editable={f.changeInSetup ? editable : undefined} />
      ))}
    </div>
  );
}

function FieldRow({ field: f, appId, reveal, onToggleReveal, editable }: { field: ResolvedField; appId: string; reveal: boolean; onToggleReveal: () => void; editable?: FieldsProps["editable"] }) {
  const id = useId();
  const shown = f.secret && !reveal ? maskSecret(f.value) : f.value;
  const [draft, setDraft] = useState(editable?.value ?? "");
  // What was last handed in (on Enter or leaving the field). A refused address stays in the box with its reason under it.
  const [tried, setTried] = useState<string | null>(null);
  useEffect(() => {
    setDraft(editable?.value ?? "");
    setTried(null);
  }, [editable?.value]);
  const commit = () => {
    if (!editable || draft.trim() === editable.value) return;
    setTried(draft);
    editable.onCommit(draft);
  };
  const shownUrl = tried ?? editable?.value ?? "";
  const problem = editable ? editable.check(shownUrl) : null;

  return (
    <div className="cfield" data-field={f.id} data-app={appId}>
      <div className="cfield__head">
        <label className="cfield__label" htmlFor={id}>
          {f.label}
        </label>
        {(f.hint || (f.changeInSetup && !editable)) && (
          <span className="cfield__hint">
            {f.hint}
            {f.changeInSetup && !editable && (
              <>
                {f.hint ? ". " : ""}
                <Link to={`/setup#webhooks-${appId}`} className="cfield__setup">
                  Change in Setup
                </Link>
              </>
            )}
          </span>
        )}
      </div>
      <div className="cfield__row">
        {editable ? (
          <input id={id} className="cfield__input mono" value={draft} placeholder={"Not set. Paste your app\u2019s address"} spellCheck={false} onChange={(e) => {
            setDraft(e.target.value);
            setTried(null);
          }} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        ) : (
          <input id={id} className="cfield__input mono" readOnly value={shown} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
        )}
        {f.secret && (
          <button type="button" className="cfield__show" aria-pressed={reveal} onClick={onToggleReveal}>
            {reveal ? "Hide" : "Show"}
          </button>
        )}
        <CopyIconButton value={editable ? draft : f.value} label={f.label} />
      </div>
      {problem === "invalid" && <p className="cfield__warn">That doesn&rsquo;t look like a web address. Start it with http:// or https://.</p>}
      {problem === "not-allowed" && (
        <p className="cfield__warn">
          That address isn&rsquo;t on the allowed list, so Lookalyke won&rsquo;t send webhooks to it.{" "}
          <button type="button" className="link" onClick={() => editable?.onAllow(shownUrl)}>
            Allow it
          </button>
        </p>
      )}
      {f.id === "webhooks" && <ListenHint />}
    </div>
  );
}

/**
 * On a hosted copy, under "Webhooks go to": how webhooks reach an app on the developer's own computer
 * (`lookalyke listen`), or which machines are listening now. A copy on your own machine needs none of it.
 */
export function ListenHint() {
  const address = useStore((s) => s.address);
  const publicUrl = useStore((s) => s.publicUrl);
  const sb = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox));
  if (!isHosted(address) || !sb?.secretKey) return null;
  const machines = sb.listening ?? [];
  if (machines.length)
    return (
      <p className="cfield__note">
        <span className="dot dot--green" aria-hidden="true" /> Listening on {machines.join(", ")}: webhooks to that computer reach your app.
      </p>
    );
  return (
    <p className="cfield__note">
      App on your own computer? Run <code className="mono">npx lookalyke listen</code> there and webhooks to localhost reach it.
      <CopyIconButton value={listenCommand(publicUrl, sb.secretKey)} label="the lookalyke listen command" />
    </p>
  );
}

/* ================================================================== */
/* The panel                                                            */
/* ================================================================== */

type Tab = "keys" | "env" | "try";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "keys", label: "Keys" },
  { id: "env", label: ".env" },
  { id: "try", label: "Try it" },
];

export function ConnectPanel({ app, onClose }: { app: AppDef; onClose: () => void }) {
  const connect = useConnect(app);
  const baseUrl = useStore(selectors.baseUrl);
  const [tab, setTab] = useState<Tab>("keys");
  const [reveal, setReveal] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState<{ top: boolean; left: boolean }>({ top: false, left: false });
  const all = useCopied();
  const cmd = useCopied();
  const uid = useId();

  // Where it opens: under its button, right-aligned. Near the bottom of the screen it opens upward; near the
  // left edge it aligns left instead.
  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = el?.parentElement;
    if (!el || !anchor) return;
    const r = el.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const overflowBottom = r.bottom > window.innerHeight - 12;
    const roomAbove = a.top - r.height - 8 > 12;
    setFlip({ top: overflowBottom && roomAbove, left: r.left < 12 });
  }, []);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, []);

  // What gets copied is always the real text; what is drawn is masked until Show.
  const realEnv = buildEnv([connect], baseUrl);
  // A secret is found as itself, or in the quoted form the .env gives a value with line breaks.
  const hide = (t: string, v: string) => t.split(v).join(maskSecret(v)).split(envValue(v)).join(envValue(maskSecret(v)));
  const masked = (text: string) => (reveal ? text : connect.fields.filter((f) => f.secret && f.value).reduce((t, f) => hide(t, f.value), text));

  const onTabKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length : -1;
    if (next < 0) return;
    e.preventDefault();
    setTab(TABS[next]!.id);
    queueMicrotask(() => ref.current?.querySelector<HTMLElement>(`#${CSS.escape(`${uid}-tab-${TABS[next]!.id}`)}`)?.focus());
  };

  return (
    <div ref={ref} className={`pop cpanel${flip.top ? " is-top" : ""}${flip.left ? " is-left" : ""}`} role="dialog" aria-label={`Connect your app to ${app.name}`}>
      <header className="cpanel__head">
        <div>
          <h2 className="cpanel__title">Connect your app to {app.name}</h2>
          <p className="cpanel__sub">Paste these where your app keeps its {app.name} settings.</p>
        </div>
        <button type="button" className="cpanel__close" aria-label="Close" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div className="ctabs" role="tablist" aria-label="What to copy">
        {TABS.map((t) => (
          <button key={t.id} id={`${uid}-tab-${t.id}`} role="tab" type="button" aria-selected={tab === t.id} aria-controls={`${uid}-panel`} tabIndex={tab === t.id ? 0 : -1} className={`ctab${tab === t.id ? " is-active" : ""}`} onClick={() => setTab(t.id)} onKeyDown={onTabKey}>
            {t.label}
          </button>
        ))}
      </div>

      <div className="cpanel__body" role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${tab}`}>
        {tab === "keys" && <ConnectFields connect={connect} reveal={reveal} onToggleReveal={() => setReveal((v) => !v)} />}

        {tab === "env" && (
          <>
            <pre className="code cpanel__code" aria-label=".env lines">
              {masked(realEnv)}
            </pre>
            <p className="cpanel__note">Names follow {app.name}&#39;s usual ones. Rename them to match your app if it uses others.</p>
          </>
        )}

        {tab === "try" && (
          <>
            <div className="cpanel__codewrap">
              <pre className="code cpanel__code" aria-label="Test command">
                {masked(connect.tryIt)}
              </pre>
              <button type="button" className={`cpanel__codecopy${cmd.copied ? " is-copied" : ""}`} aria-label={cmd.copied ? "Copied" : "Copy the command"} onClick={() => cmd.run(connect.tryIt)}>
                {cmd.copied ? <Check size={15} weight="bold" aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              </button>
            </div>
            <p className="cpanel__note">{connect.tryNote}</p>
          </>
        )}
      </div>

      <footer className="cpanel__foot">
        <p>
          One key works for every app in this sandbox.
          <br />
          Change keys in{" "}
          <Link to="/setup" className="link" onClick={onClose}>
            Setup
          </Link>
          .
        </p>
        <button type="button" className="btn btn--primary" onClick={() => all.run(realEnv)}>
          {all.copied ? "Copied" : "Copy all as .env"}
        </button>
      </footer>
    </div>
  );
}

/* ================================================================== */
/* The Connect button                                                   */
/* ================================================================== */

interface ButtonProps {
  app: AppDef;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "solid" is the one solid button on an app's page; "soft" is the quieter one on an Apps card. */
  variant?: "solid" | "soft";
}

export function ConnectButton({ app, open, onOpenChange, variant = "solid" }: ButtonProps) {
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) onOpenChange(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onOpenChange(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, onOpenChange]);

  return (
    <span className="connect" ref={wrap}>
      <button ref={btn} type="button" className={variant === "solid" ? "btn btn--primary connect__btn" : "btn btn--sm connect__btn connect__btn--soft"} aria-haspopup="dialog" aria-expanded={open} onClick={() => onOpenChange(!open)}>
        <LinkIcon size={16} aria-hidden="true" />
        Connect
      </button>
      {open && (
        <ConnectPanel
          app={app}
          onClose={() => {
            onOpenChange(false);
            btn.current?.focus();
          }}
        />
      )}
    </span>
  );
}

/* ================================================================== */
/* App header actions: Connect, then the "⋯" menu                       */
/* ================================================================== */

type Open = "connect" | "menu" | null;

/**
 * Connect (the one solid button on an app's page) and the "⋯" menu: Copy address, Open the docs, and Reset,
 * which asks first. Opening one closes the other. These exist only on an app that is turned on.
 */
export function AppActions({ app }: { app: AppDef }) {
  const [open, setOpen] = useState<Open>(null);
  const [confirming, setConfirming] = useState(false);
  const baseUrl = useStore(selectors.baseUrl);
  const menuWrap = useRef<HTMLSpanElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open !== "menu") return;
    const down = (e: MouseEvent) => {
      if (menuWrap.current && !menuWrap.current.contains(e.target as Node)) setOpen(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(null);
        menuBtn.current?.focus();
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const setConnectOpen = useCallback((v: boolean) => setOpen((cur) => (v ? "connect" : cur === "connect" ? null : cur)), []);

  return (
    <div className="app-actions">
      <ConnectButton app={app} open={open === "connect"} onOpenChange={setConnectOpen} />

      <span className="menu-wrap" ref={menuWrap}>
        <button ref={menuBtn} type="button" className="icon-btn app-actions__more" aria-label={`More for ${app.name}`} aria-haspopup="menu" aria-expanded={open === "menu"} onClick={() => setOpen(open === "menu" ? null : "menu")}>
          <DotsThree size={22} weight="bold" aria-hidden="true" />
        </button>
        {open === "menu" && (
          <div className="pop more-menu" role="menu" aria-label={`${app.name} actions`}>
            <button
              type="button"
              role="menuitem"
              className="pop__item"
              onClick={() => {
                writeClipboard(`${baseUrl}${app.path}`);
                actions.toast("Copied the address");
                setOpen(null);
              }}
            >
              <Copy size={16} aria-hidden="true" />
              Copy address
            </button>
            {app.docs && (
              <a className="pop__item" role="menuitem" href={app.docs} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(null)}>
                <ArrowSquareOut size={16} aria-hidden="true" />
                Open {app.name}&rsquo;s docs
              </a>
            )}
            <div className="pop__sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="pop__item pop__item--danger"
              onClick={() => {
                setOpen(null);
                setConfirming(true);
              }}
            >
              <ArrowCounterClockwise size={16} aria-hidden="true" />
              Reset {app.name}
            </button>
          </div>
        )}
      </span>

      {confirming && <ResetConfirm app={app} onClose={() => setConfirming(false)} />}
    </div>
  );
}

/** Reset asks first, and names what it will wipe. */
function ResetConfirm({ app, onClose }: { app: AppDef; onClose: () => void }) {
  const requests = useStore((s) => s.events.filter((e) => e.appId === app.id && e.kind === "request").length);
  const hooks = useStore((s) => s.events.filter((e) => e.appId === app.id && e.kind === "webhook").length);
  const records = useStore((s) => (s.savedData[app.id] ?? []).reduce((n, c) => n + c.records.length, 0));
  const phones = useStore((s) => (app.panel === "phone" ? (s.phones[app.id]?.phones.length ?? 0) : 0));
  const emails = useStore((s) => (app.panel === "inbox" ? s.emails.filter((m) => m.appId === app.id).length : 0));
  // The counts name what is really there, so ask for what has not been opened yet.
  useEffect(() => {
    void actions.loadSavedData(app.id);
    if (app.panel === "phone") void actions.loadPhones(app.id);
    if (app.panel === "inbox") void actions.loadInbox(app.id);
  }, [app.id, app.panel]);

  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const wipes = [
    `${n(requests, "request")} and ${n(hooks, "webhook")} in its log`,
    records ? `${n(records, "saved record")}${app.id === "stripe" ? " (customers, invoices, cards and payouts)" : ""}, back to the starting data` : null,
    phones ? `${n(phones, "customer phone")} and their texts, back to the starting data` : null,
    emails ? `${n(emails, "email")} in its test inbox` : null,
    "its Break things settings, back to Normal",
  ].filter(Boolean) as string[];

  return (
    <Modal
      title={`Reset ${app.name}?`}
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn--danger"
            onClick={() => {
              actions.resetApp(app.id);
              onClose();
            }}
          >
            Reset {app.name}
          </button>
        </>
      }
    >
      <p>This wipes:</p>
      <ul className="modal__list">
        {wipes.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
      <p>Your other apps aren&rsquo;t touched.</p>
    </Modal>
  );
}
