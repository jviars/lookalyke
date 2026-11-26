import * as T from "@radix-ui/react-tooltip";
import type { ReactNode } from "react";

/** Tooltips come from Radix (MIT), as the handoff recommends. Off when `disabled`, so the expanded sidebar has none. */
export function Tip({ label, children, disabled, side = "right" }: { label: ReactNode; children: ReactNode; disabled?: boolean; side?: "right" | "top" | "bottom" | "left" }) {
  if (disabled || !label) return <>{children}</>;
  return (
    <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content className="tip" side={side} sideOffset={12} collisionPadding={8}>
          {label}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}

export const TipProvider = ({ children }: { children: ReactNode }) => (
  <T.Provider delayDuration={120} skipDelayDuration={400}>
    {children}
  </T.Provider>
);
