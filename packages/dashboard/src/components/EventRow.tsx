import { AppTile } from "./AppIcon";
import { APP_BY_ID } from "../data/catalog";
import { actions, useStore } from "../data/store";
import { listenCommand } from "../lib/listen";
import { useCopied } from "./Connect";
import type { ActivityEvent } from "../data/types";
import { relativeTime } from "../lib/format";

interface Props {
  event: ActivityEvent;
  now: number;
  onOpen?: () => void;
}

/** "Stripe · POST /v1/invoices/in_1043/pay" */
export const technicalLine = (e: ActivityEvent) => {
  if (e.lineOverride) return e.lineOverride;
  const app = APP_BY_ID[e.appId];
  return `${app?.name ?? e.appId} · ${e.method} ${e.path}`;
};

export function StatusText({ status }: { status: ActivityEvent["status"] }) {
  const tone = status.tone;
  return (
    <span className={`row__code mono is-${tone}`}>
      {(tone === "error" || tone === "warn") && <span className={`dot dot--${tone === "error" ? "red" : "amber"}`} />}
      {status.text}
    </span>
  );
}

/**
 * One request: the app's logo, a plain-English sentence first, the technical
 * line under it, then the status code and time on the right. Failed webhooks
 * get Send again; a service set to Down gets Bring back up.
 */
/** A sentence with `code` in backticks, as the server writes commands: the backticked part in mono. */
export function Sentence({ text }: { text: string }) {
  const parts = text.split("`");
  if (parts.length < 3) return <>{text}</>;
  return <>{parts.map((p, i) => (i % 2 ? <code key={i} className="mono">{p}</code> : p))}</>;
}

/** A webhook waiting for `lookalyke listen`: copies the command to run where the app runs. */
function CopyListenButton() {
  const publicUrl = useStore((s) => s.publicUrl);
  const key = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox)?.secretKey ?? "");
  const { copied, run } = useCopied();
  return (
    <button className="btn row__action" onClick={() => run(listenCommand(publicUrl, key))}>
      {copied ? "Copied" : "Copy command"}
    </button>
  );
}

export function EventRow({ event: e, now, onOpen }: Props) {
  const app = APP_BY_ID[e.appId];
  const waiting = e.kind === "webhook" && e.status.text === "Waiting";
  return (
    <li className="row">
      {app && <AppTile logo={app.logo} />}
      <div className="row__body">
        <div className="row__title">
          <Sentence text={e.sentence} />
        </div>
        <div className="row__line mono" title={technicalLine(e)}>
          {onOpen ? (
            <button className="row__link" onClick={onOpen}>
              {technicalLine(e)}
            </button>
          ) : (
            technicalLine(e)
          )}
        </div>
      </div>
      {waiting && !e.action && <CopyListenButton />}
      {e.action && (
        <button
          className="btn row__action"
          onClick={() => (e.action?.kind === "resend" ? actions.resendWebhook(e.id) : e.action?.kind === "turnOn" ? actions.toggleApp(e.appId) : actions.bringUp(e.appId))}
        >
          {e.action.label}
        </button>
      )}
      <div className="row__end">
        <StatusText status={e.status} />
        <span className="row__time">{relativeTime(e.at, now)}</span>
      </div>
    </li>
  );
}
