import { CaretDoubleLeft, CaretDown, CaretRight, Key, Lightning, Pulse, SlidersHorizontal, SquaresFour, Stack } from "@phosphor-icons/react";
import * as PO from "@radix-ui/react-popover";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useMatch } from "react-router";
import { AppGlyph, ServiceGlyph } from "../components/AppIcon";
import { LookalykeMark } from "../components/Logo";
import { Tip } from "../components/Tooltip";
import { APP_BY_ID } from "../data/catalog";
import { selectors, useStore } from "../data/store";
import type { AppDef, Mode } from "../data/types";
import { AccountMenu, Avatar } from "./AccountMenu";
import { useSidebar } from "./useSidebar";

const EXPANDED = 235;
const COLLAPSED = 69.5;
const ICON = 18;

const NAV = [
  { to: "/", label: "Activity", end: true, icon: Pulse },
  { to: "/apps", label: "Apps", end: false, icon: SquaresFour },
  { to: "/break", label: "Break things", end: false, icon: Lightning },
  { to: "/setup", label: "Setup", end: false, icon: SlidersHorizontal },
  // Not in the phone's bottom bar (four fit there); on a phone, Setup links to it.
  { to: "/keys", label: "API keys", end: false, icon: Key, desktopOnly: true },
];

const STATUS_WORD: Record<Mode, string> = { normal: "", slow: "Slow", errors: "Errors", down: "Down" };
/** Worst first, so a group shows the most serious thing going on inside it. */
const SEVERITY: Mode[] = ["down", "errors", "slow", "normal"];
const worst = (modes: Mode[]): Mode => SEVERITY.find((m) => modes.includes(m)) ?? "normal";

/**
 * A label that fades out first (about 120 ms) when the sidebar collapses and in last when it expands, so text
 * never squashes while the width moves. With reduced motion it just switches.
 */
function Label({ children, collapsed, className, reduce }: { children: ReactNode; collapsed: boolean; className?: string; reduce: boolean }) {
  return (
    <motion.span
      className={className}
      initial={false}
      animate={{ opacity: collapsed ? 0 : 1 }}
      transition={reduce ? { duration: 0 } : { duration: 0.12, delay: collapsed ? 0 : 0.16 }}
      aria-hidden={collapsed || undefined}
    >
      {children}
    </motion.span>
  );
}

function StatusBit({ mode }: { mode: Mode }) {
  if (mode === "normal") return null;
  const red = mode === "down" || mode === "errors";
  return (
    <span className={`service__status ${red ? "is-down" : "is-slow"}`}>
      <span className={`dot ${red ? "dot--red" : "dot--amber"}`} />
      {STATUS_WORD[mode]}
    </span>
  );
}

/**
 * Whether a route is the current one, the way NavLink decides. A link inside a tooltip trigger must get a plain
 * string for `className`: Radix's Slot joins class names as text, so NavLink's `({ isActive }) => ...` form would
 * be printed as source code and the link would lose its styles (the rail's icons slid left) while collapsed.
 */
function useActive(to: string, end: boolean) {
  return !!useMatch({ path: to, end });
}

function NavItem({ item, collapsed, reduce }: { item: (typeof NAV)[number]; collapsed: boolean; reduce: boolean }) {
  const { to, label, end, icon: I } = item;
  const active = useActive(to, !!end);
  return (
    <Tip label={label} disabled={!collapsed}>
      <NavLink to={to} end={end} aria-label={collapsed ? label : undefined} className={`nav-item${active ? " is-active" : ""}`}>
        <I size={ICON} weight="regular" aria-hidden="true" />
        <Label collapsed={collapsed} reduce={reduce}>
          {label}
        </Label>
      </NavLink>
    </Tip>
  );
}

export function Sidebar() {
  const { collapsed, toggle } = useSidebar();
  const reduce = !!useReducedMotion();
  const session = useStore((s) => s.session);
  const active = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox) ?? s.sandboxes[0]);

  const local = session.mode !== "account";
  const me = session.person;
  const name = useStore(selectors.accountName);
  const spring = reduce ? { duration: 0 } : { type: "spring" as const, stiffness: 400, damping: 40 };

  return (
    <motion.aside
      className={`sidebar${collapsed ? " is-collapsed" : ""}`}
      aria-label="Lookalyke"
      initial={false}
      animate={{ width: collapsed ? COLLAPSED : EXPANDED }}
      transition={spring}
    >
      <Link to="/" className="brand" aria-label="Lookalyke">
        <LookalykeMark />
        <Label collapsed={collapsed} reduce={reduce}>
          Lookalyke
        </Label>
      </Link>

      <nav className="nav" aria-label="Main">
        {NAV.map((item) => (
          <NavItem key={item.to} item={item} collapsed={collapsed} reduce={reduce} />
        ))}
      </nav>

      <div className="nav-label">
        <Label collapsed={collapsed} reduce={reduce} className="nav-label__text">
          Services
        </Label>
        <span className="nav-label__rule" aria-hidden="true" style={{ opacity: collapsed ? 1 : 0 }} />
      </div>

      <ServiceLinks collapsed={collapsed} reduce={reduce} />

      <div className="sidebar__spacer" />

      <div className="account">
        <AccountMenu collapsed={collapsed}>
          <button className="account__row" aria-label={`${name}, ${active?.name ?? ""} sandbox. Account menu`}>
            <Avatar name={me?.name} computer={local} />
            <motion.span className="account__text" initial={false} animate={{ opacity: collapsed ? 0 : 1 }} transition={reduce ? { duration: 0 } : { duration: 0.12, delay: collapsed ? 0 : 0.16 }} aria-hidden={collapsed || undefined}>
              <span className="account__name">{name}</span>
              <span className="account__sandbox">
                <span className={`dot ${active?.active ? "dot--green" : "dot--idle"}`} />
                {/* While `lookalyke listen` runs, "listening" takes the place of the word "sandbox" so the line still fits. */}
                {active?.listening?.length ? (
                  <span className="account__listening" title={`${active.name} sandbox. lookalyke listen is running on ${active.listening.join(", ")}`}>
                    {active.name} {"\u00b7"} listening
                  </span>
                ) : (
                  <>{active?.name} sandbox</>
                )}
              </span>
            </motion.span>
          </button>
        </AccountMenu>
        <Tip label={collapsed ? "Expand sidebar" : "Collapse sidebar"} side="right" disabled={!collapsed}>
          <button className="collapse-btn" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} onClick={toggle}>
            <motion.span style={{ display: "grid" }} initial={false} animate={{ rotate: collapsed ? 180 : 0 }} transition={reduce ? { duration: 0 } : spring}>
              <CaretDoubleLeft size={ICON} weight="regular" aria-hidden="true" />
            </motion.span>
          </button>
        </Tip>
      </div>
    </motion.aside>
  );
}

export function MobileNavigation() {
  const [servicesOpen, setServicesOpen] = useState(false);
  const { pathname } = useLocation();
  const name = useStore(selectors.accountName);
  const session = useStore((s) => s.session);
  const active = useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox) ?? s.sandboxes[0]);

  return (
    <>
      <header className="mobile-header">
        <Link to="/" className="brand" aria-label="Lookalyke">
          <LookalykeMark />
          Lookalyke
        </Link>
        <PO.Root open={servicesOpen} onOpenChange={setServicesOpen} modal>
          <PO.Trigger asChild>
            <button className="mobile-services-btn" aria-label="Open services">
              <Stack size={17} aria-hidden="true" />
              Services
            </button>
          </PO.Trigger>
          <PO.Portal>
            <PO.Content className="am mobile-services" align="end" sideOffset={8} collisionPadding={12} aria-label="Enabled services">
              <div className="mobile-services__head">
                <h2>Services</h2>
                <Link to="/apps" className="link" onClick={() => setServicesOpen(false)}>Browse apps</Link>
              </div>
              <ServiceLinks collapsed={false} reduce onNavigate={() => setServicesOpen(false)} />
            </PO.Content>
          </PO.Portal>
        </PO.Root>
        <AccountMenu collapsed={false} mobile>
          <button className="mobile-account" aria-label={`${name}, ${active?.name ?? ""} sandbox. Account menu`}>
            <span className="mobile-account__sandbox">{active?.name}</span>
            <Avatar name={session.person?.name} computer={session.mode !== "account"} size={28} />
          </button>
        </AccountMenu>
      </header>
      <nav className="mobile-nav" aria-label="Main">
        {NAV.filter((n) => !n.desktopOnly).map(({ to, label, end, icon: Icon }) => {
          const active = to === "/" ? pathname === "/" : pathname.startsWith(to) || (to === "/apps" && pathname.startsWith("/services/"));
          return (
            <Link key={to} to={to} className={active ? "is-active" : undefined} aria-current={active ? (end || pathname === to ? "page" : "location") : undefined}>
              <Icon size={21} weight={active ? "bold" : "regular"} aria-hidden="true" />
              <span>{label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}

function ServiceLinks({ collapsed, reduce, onNavigate }: { collapsed: boolean; reduce: boolean; onNavigate?: () => void }) {
  const enabled = useStore((s) => s.enabled);
  const counts = useStore((s) => s.counts);
  const behavior = useStore((s) => s.behavior);
  const partsOff = useStore((s) => s.partsOff);
  const { pathname } = useLocation();

  return (
    <nav className="services" aria-label="Services" onClick={(event) => {
      if (event.target instanceof Element && event.target.closest("a")) onNavigate?.();
    }}>
      {enabled.map((id) => {
        const app = APP_BY_ID[id];
        if (!app) return null;
        return app.parts?.length ? (
          <ServiceGroup key={id} app={app} collapsed={collapsed} reduce={reduce} counts={counts} behavior={behavior} partsOff={partsOff} pathname={pathname} />
        ) : (
          <ServiceRow key={id} app={app} collapsed={collapsed} reduce={reduce} count={counts[id] ?? 0} mode={behavior[id]?.mode ?? "normal"} />
        );
      })}
      {onNavigate && enabled.length === 0 && <p className="mobile-services__empty">No services enabled.</p>}
    </nav>
  );
}

function ServiceRow({ app, collapsed, reduce, count, mode }: { app: AppDef; collapsed: boolean; reduce: boolean; count: number; mode: Mode }) {
  const tip = mode === "normal" ? app.name : `${app.name}: ${STATUS_WORD[mode]}`;
  const active = useActive(`/services/${app.id}`, false);
  return (
    <Tip label={tip} disabled={!collapsed}>
      <NavLink to={`/services/${app.id}`} aria-label={collapsed ? tip : undefined} className={`service${active ? " is-active" : ""}`}>
        <ServiceGlyph logo={app.logo} />
        <Label collapsed={collapsed} reduce={reduce} className="service__name">
          {app.name}
        </Label>
        <Label collapsed={collapsed} reduce={reduce} className="service__tail">
          {mode === "normal" ? <span className="service__count">{count}</span> : <StatusBit mode={mode} />}
        </Label>
      </NavLink>
    </Tip>
  );
}

/**
 * Google, with its parts as a submenu: Google > Sign-in, Calendar, Drive, Gmail, Gemini, Maps. Clicking the row
 * opens Google's page (all parts); the chevron opens and closes the list. Only the parts that are on appear. The
 * row itself shows the worst status of its parts, so a Down Gemini is not hidden by a closed group.
 */
function ServiceGroup({ app, collapsed, reduce, counts, behavior, partsOff, pathname }: { app: AppDef; collapsed: boolean; reduce: boolean; counts: Record<string, number>; behavior: Record<string, { mode: Mode }>; partsOff: string[]; pathname: string }) {
  const parts = (app.parts ?? []).filter((p) => !partsOff.includes(`${app.id}:${p.id}`));
  const onThisApp = pathname.startsWith(`/services/${app.id}`);
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(`lookalyke-group-${app.id}`) !== "closed";
    } catch {
      return true;
    }
  });
  // Arriving on one of its pages opens the group.
  useEffect(() => {
    if (onThisApp && !collapsed) setOpen(true);
  }, [onThisApp, collapsed]);
  const set = (v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(`lookalyke-group-${app.id}`, v ? "open" : "closed");
    } catch {
      /* ignore */
    }
  };

  const modes = parts.map((p) => behavior[`${app.id}:${p.id}`]?.mode ?? behavior[app.id]?.mode ?? "normal");
  const groupMode = worst(modes);
  const total = counts[app.id] ?? 0;
  const tip = groupMode === "normal" ? app.name : `${app.name}: ${STATUS_WORD[groupMode]}`;
  const showList = open && !collapsed && parts.length > 0;
  const onRoot = pathname === `/services/${app.id}` || pathname === `/services/${app.id}/`;

  return (
    <div className="svc-group">
      <Tip label={tip} disabled={!collapsed}>
        <div className={`service service--group${onRoot ? " is-active" : ""}${onThisApp && !onRoot ? " is-within" : ""}`}>
          <NavLink to={`/services/${app.id}`} end aria-label={collapsed ? tip : undefined} className="service__link" tabIndex={0}>
            <ServiceGlyph logo={app.logo} />
            <Label collapsed={collapsed} reduce={reduce} className="service__name">
              {app.name}
            </Label>
            <Label collapsed={collapsed} reduce={reduce} className="service__tail">
              {groupMode === "normal" ? <span className="service__count">{total}</span> : <StatusBit mode={groupMode} />}
            </Label>
          </NavLink>
          {!collapsed && parts.length > 0 && (
            <button className="service__chev" aria-label={`${open ? "Hide" : "Show"} ${app.name} services`} aria-expanded={open} onClick={() => set(!open)}>
              {open ? <CaretDown size={13} aria-hidden="true" /> : <CaretRight size={13} aria-hidden="true" />}
            </button>
          )}
        </div>
      </Tip>
      {showList && (
        <motion.ul className="svc-parts" initial={reduce ? false : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} transition={reduce ? { duration: 0 } : { duration: 0.18 }}>
          {parts.map((p, i) => {
            const mode = modes[i] ?? "normal";
            return (
              <li key={p.id}>
                <NavLink to={`/services/${app.id}/${p.id}`} className={({ isActive }) => `service service--part${isActive ? " is-active" : ""}`}>
                  <span className="svc-glyph svc-glyph--part">
                    <AppGlyph logo={p.logo} size={14} />
                  </span>
                  <span className="service__name">{p.name}</span>
                  <span className="service__tail">{mode === "normal" ? <span className="service__count">{counts[`${app.id}:${p.id}`] ?? 0}</span> : <StatusBit mode={mode} />}</span>
                </NavLink>
              </li>
            );
          })}
        </motion.ul>
      )}
    </div>
  );
}

