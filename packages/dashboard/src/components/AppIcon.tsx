import { useId } from "react";
import { BRAND_BODIES } from "../data/brandBodies";
import { BRAND_SVGS } from "../data/brandLogos";
import { LOGOS } from "../data/logos";
import type { Logo } from "../data/types";

interface Props {
  logo: Logo;
  /** Glyph size in px. */
  size?: number;
}

/** Wordmarks are wider than they are tall; give them a little more room than a square mark gets. */
const WIDE = 1.6;
const WIDE_ROOM = 1.3;

/** A real logo (Simple Icons, or the company's own vector), or a small letter badge where there is none. */
export function AppGlyph({ logo, size = 16 }: Props) {
  const uid = useId();
  if (logo.kind === "icon") {
    const icon = LOGOS[logo.icon];
    if (!icon) return null;
    const px = size * (logo.scale ?? 1);
    return (
      <svg width={px} height={px} viewBox="0 0 24 24" fill={logo.color ?? "currentColor"} aria-hidden="true" role="img" style={{ overflow: "visible" }}>
        <path d={icon.path} />
      </svg>
    );
  }

  if (logo.kind === "svg") {
    const brand = BRAND_SVGS[logo.id];
    if (!brand) return null;
    const [, , vw = 1, vh = 1] = brand.viewBox.split(" ").map(Number);
    const aspect = vw / vh;
    // Fit inside a size x size box; wide wordmarks may run a little past it.
    const w = aspect > WIDE && !brand.plate ? size * WIDE_ROOM : aspect > 1 ? size * (brand.plate ? 1.15 : 1) : size * aspect;
    const h = w / aspect;
    if (brand.body) {
      const inner = { __html: (BRAND_BODIES[logo.id] ?? "").split("LKID").join(uid) };
      return <svg width={w} height={h} viewBox={brand.viewBox} aria-hidden="true" role="img" style={{ overflow: "visible" }} dangerouslySetInnerHTML={inner} />;
    }
    return (
      <svg width={w} height={h} viewBox={brand.viewBox} aria-hidden="true" role="img" style={{ overflow: "visible" }}>
        {brand.paths?.map((p, i) => (
          <path key={i} d={p.d} fill={p.fill ?? "currentColor"} fillRule={p.evenodd ? "evenodd" : undefined} clipRule={p.evenodd ? "evenodd" : undefined} />
        ))}
      </svg>
    );
  }

  // Letter badge: monospace letters, sized to the box.
  const long = logo.text.length > 1;
  return (
    <span className="badge-letter" aria-hidden="true" style={{ fontSize: Math.round(size * (long ? 0.5 : 0.62)), fontWeight: 600 }}>
      {logo.text}
    </span>
  );
}

const needsPlate = (logo: Logo) => logo.kind === "svg" && !!BRAND_SVGS[logo.id]?.plate;

/** Rounded tile holding a logo. Used in rows, cards and headers. */
export function AppTile({ logo, size = "sm", glyph }: { logo: Logo; size?: "sm" | "md" | "lg"; glyph?: number }) {
  const px = size === "lg" ? 44 : size === "md" ? 36 : 32;
  const g = glyph ?? (size === "lg" ? 24 : size === "md" ? 20 : 18);
  return (
    <span className={`tile tile--${size}${needsPlate(logo) ? " tile--plate" : ""}`} style={{ width: px, height: px }}>
      <AppGlyph logo={logo} size={g} />
    </span>
  );
}

/** Small boxed logo used in the sidebar service list. */
export function ServiceGlyph({ logo }: { logo: Logo }) {
  if (logo.kind === "icon") {
    return (
      <span className="svc-glyph">
        <AppGlyph logo={logo} size={15.5} />
      </span>
    );
  }
  if (needsPlate(logo)) {
    return (
      <span className="svc-glyph svc-glyph--plate">
        <AppGlyph logo={logo} size={13} />
      </span>
    );
  }
  if (logo.kind === "svg") {
    return (
      <span className="svc-glyph">
        <AppGlyph logo={logo} size={15.5} />
      </span>
    );
  }
  return (
    <span className="svc-glyph svc-glyph--badge">
      <AppGlyph logo={logo} size={14} />
    </span>
  );
}
