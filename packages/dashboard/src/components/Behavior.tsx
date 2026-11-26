import { APP_BY_ID } from "../data/catalog";
import { actions, useCard, useStore } from "../data/store";
import type { CardOutcome, CardScope, Mode, ServiceBehavior } from "../data/types";

export const MODES: Array<{ id: Mode; label: string }> = [
  { id: "normal", label: "Normal" },
  { id: "slow", label: "Slow" },
  { id: "errors", label: "Errors" },
  { id: "down", label: "Down" },
];

/** The plain line describing what a mode does. */
export function modeNote(b: ServiceBehavior): { text: string; tone: "muted" | "red" | "amber" } {
  switch (b.mode) {
    case "slow":
      return { text: `Waits ${b.delaySec} seconds before every answer`, tone: "amber" };
    case "errors":
      return {
        text: `Answers ${b.errorStatus}${b.errorStatus === 401 ? ", rejects the key" : b.errorStatus === 429 ? ", too many requests" : ", server error"} every time`,
        tone: "red",
      };
    case "down":
      return { text: "Turns every request away", tone: "red" };
    default:
      return { text: "Answers like the real one", tone: "muted" };
  }
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  tone,
}: {
  options: Array<{ id: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
  label: string;
  tone?: (v: T) => "red" | "amber" | undefined;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => {
        const t = tone?.(o.id);
        return (
          <button key={o.id} role="radio" aria-checked={value === o.id} className={`seg__opt${value === o.id ? " is-active" : ""}${t ? ` seg-${t}` : ""}`} onClick={() => onChange(o.id)}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

const modeTone = (m: Mode) => (m === "down" || m === "errors" ? "red" : m === "slow" ? "amber" : undefined);

/**
 * Normal / Slow / Errors / Down, plus the line describing the effect. `id` is an app ("stripe") or one of its
 * parts ("google:gemini"). For an app with parts it sets them all, and shows no choice when they differ.
 */
export function ModeControl({ id }: { id: string }) {
  const appId = id.split(":")[0]!;
  const app = APP_BY_ID[appId];
  const isAppWithParts = !id.includes(":") && !!app?.parts?.length;
  const partKeys = isAppWithParts ? (app!.parts ?? []).map((p) => `${appId}:${p.id}`) : [];
  const partsOff = useStore((s) => s.partsOff);
  const behaviors = useStore((s) => s.behavior);
  const live = partKeys.filter((k) => !partsOff.includes(k));
  const b = behaviors[isAppWithParts ? (live[0] ?? partKeys[0]!) : id];
  if (!b) return null;
  const modes = isAppWithParts ? live.map((k) => behaviors[k]?.mode) : [b.mode];
  const mixed = new Set(modes).size > 1;
  const note = mixed ? { text: "Some services are set differently below", tone: "muted" as const } : modeNote(b);
  return (
    <>
      <Segmented options={MODES} value={(mixed ? "" : b.mode) as Mode} onChange={(m) => actions.setMode(id, m)} label="How this service behaves" tone={modeTone} />
      <div className="behave__note">
        <span className={`behave__text tone-${note.tone}`}>{note.text}</span>
        {b.mode === "slow" && (
          <span className="behave__param" role="radiogroup" aria-label="Delay">
            {[1, 3, 10].map((n) => (
              <button key={n} role="radio" aria-checked={b.delaySec === n} className={b.delaySec === n ? "is-active" : ""} onClick={() => actions.setDelay(id, n)}>
                {n} s
              </button>
            ))}
          </span>
        )}
        {b.mode === "errors" && (
          <span className="behave__param" role="radiogroup" aria-label="Status">
            {([500, 429, 401] as const).map((n) => (
              <button key={n} role="radio" aria-checked={b.errorStatus === n} className={b.errorStatus === n ? "is-active" : ""} onClick={() => actions.setErrorStatus(id, n)}>
                {n}
              </button>
            ))}
          </span>
        )}
      </div>
    </>
  );
}

const OUTCOMES: Array<{ id: CardOutcome; label: string }> = [
  { id: "goes-through", label: "Goes through" },
  { id: "declined", label: "Declined" },
  { id: "insufficient", label: "Not enough money" },
  { id: "expired", label: "Card expired" },
];

const SCOPES: Array<{ id: CardScope; label: string }> = [
  { id: "next", label: "The next payment only" },
  { id: "every", label: "Every payment" },
];

/** Stripe card payments: how the next payment ends, for one payment or every one. */
export function CardControls() {
  const card = useCard();
  return (
    <div className="card-controls">
      <div className="setting">
        <div className="setting__label">Next card payment</div>
        <Segmented options={OUTCOMES} value={card.outcome} onChange={(o) => actions.setCard({ outcome: o })} label="Next card payment" tone={(o) => (o === "goes-through" ? undefined : "red")} />
      </div>
      <div className="setting">
        <div className="setting__label">For</div>
        <Segmented options={SCOPES} value={card.scope} onChange={(s) => actions.setCard({ scope: s })} label="For" />
        <span className="behave__text">{card.scope === "next" ? `Then back to ${OUTCOMES[0]!.label}` : "Until you change it"}</span>
      </div>
    </div>
  );
}
