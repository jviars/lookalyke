import { initials } from "../lib/format";
import type { Phone } from "../data/types";

export function Avatar({ name, tint, size = 32 }: { name: string; tint: Phone["tint"]; size?: number }) {
  return (
    <span
      className="avatar"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.375), background: `var(--av-${tint}-bg)`, color: `var(--av-${tint}-fg)` }}
    >
      {initials(name)}
    </span>
  );
}
