import { Check } from "@phosphor-icons/react";
import { useStore } from "../data/store";

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          <Check size={15} weight="bold" />
          {t.text}
        </div>
      ))}
    </div>
  );
}
