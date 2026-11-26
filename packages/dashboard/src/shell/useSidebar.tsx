import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { actions, getState } from "../data/store";

const KEY = "lookalyke-sidebar";
const NARROW = 1100;

interface Ctx {
  collapsed: boolean;
  toggle: () => void;
  setCollapsed: (v: boolean) => void;
}
const SidebarCtx = createContext<Ctx | null>(null);

/** This browser's remembered choice, else the one saved with the account, else collapsed on screens narrower than about 1100 px. */
function initial(): boolean {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "collapsed") return true;
    if (v === "expanded") return false;
  } catch {
    /* private mode */
  }
  const saved = getState().prefs.sidebarCollapsed;
  if (typeof saved === "boolean") return saved;
  return typeof window !== "undefined" && window.innerWidth < NARROW;
}

export function SidebarProvider({ children }: { children: ReactNode }) {
  const [collapsed, setState] = useState(initial);

  const setCollapsed = useCallback((v: boolean) => {
    setState(v);
    try {
      localStorage.setItem(KEY, v ? "collapsed" : "expanded");
    } catch {
      /* ignore */
    }
    actions.setSidebarCollapsed(v); // saved with the account
  }, []);

  const toggle = useCallback(() => setState((cur) => {
    const next = !cur;
    try {
      localStorage.setItem(KEY, next ? "collapsed" : "expanded");
    } catch {
      /* ignore */
    }
    actions.setSidebarCollapsed(next);
    return next;
  }), []);

  // Ctrl or Cmd + \
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [toggle]);

  const value = useMemo(() => ({ collapsed, toggle, setCollapsed }), [collapsed, toggle, setCollapsed]);
  return <SidebarCtx.Provider value={value}>{children}</SidebarCtx.Provider>;
}

export function useSidebar(): Ctx {
  const c = useContext(SidebarCtx);
  if (!c) throw new Error("useSidebar outside SidebarProvider");
  return c;
}
