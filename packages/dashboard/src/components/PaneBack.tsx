import { ArrowLeft } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";

export function PaneBack({ label, active, onBack }: { label: string; active: boolean; onBack: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.focus({ preventScroll: true });
  }, [active]);

  return (
    <button ref={ref} className="pane-back" onClick={onBack}>
      <ArrowLeft size={18} aria-hidden="true" />
      {label}
    </button>
  );
}
