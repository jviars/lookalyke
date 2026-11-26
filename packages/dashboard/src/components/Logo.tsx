import { useId } from "react";

/**
 * The Lookalyke mark: an outlined rounded square with a solid one overlapping
 * it, with a thin gap cut into the outline where they meet. Geometry was
 * measured off the handoff mockups (24px grid). Drawn in currentColor, so it
 * flips with the theme; the gap is a mask, so it works on any background.
 */
export function LookalykeMark({ size = 24 }: { size?: number }) {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <rect width="24" height="24" fill="#fff" />
          <rect x="7.1" y="7.1" width="18.2" height="18.2" rx="5.6" fill="#000" />
        </mask>
      </defs>
      <rect x="0.9" y="0.9" width="14.6" height="14.6" rx="4.4" stroke="currentColor" strokeWidth="1.8" mask={`url(#${id})`} />
      <rect x="8.7" y="8.7" width="15" height="15" rx="4.2" fill="currentColor" />
    </svg>
  );
}
