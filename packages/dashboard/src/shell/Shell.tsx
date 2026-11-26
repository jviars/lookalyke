import { useEffect, useRef } from "react";
import { Outlet, useLocation } from "react-router";
import { Toasts } from "../components/Toasts";
import { TipProvider } from "../components/Tooltip";
import { useMobileLayout } from "../lib/useMobileLayout";
import { MobileNavigation, Sidebar } from "./Sidebar";
import { SidebarProvider } from "./useSidebar";

/** Frame > one rounded panel > sidebar (or its icon rail) + inset content panel. */
export function Shell() {
  const mobile = useMobileLayout();
  const { pathname, hash } = useLocation();
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    if (mobile && !hash) main.current?.scrollTo(0, 0);
  }, [mobile, pathname, hash]);

  return (
    <SidebarProvider>
      <TipProvider>
        <div className="frame">
          <div className="panel">
            {mobile ? <MobileNavigation /> : <Sidebar />}
            <main className="main" id="main" ref={main}>
              <Outlet />
            </main>
          </div>
          <Toasts />
        </div>
      </TipProvider>
    </SidebarProvider>
  );
}
