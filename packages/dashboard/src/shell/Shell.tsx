import { Outlet } from "react-router";
import { Toasts } from "../components/Toasts";
import { TipProvider } from "../components/Tooltip";
import { Sidebar } from "./Sidebar";
import { SidebarProvider } from "./useSidebar";

/** Frame > one rounded panel > sidebar (or its icon rail) + inset content panel. */
export function Shell() {
  return (
    <SidebarProvider>
      <TipProvider>
        <div className="frame">
          <div className="panel">
            <Sidebar />
            <main className="main" id="main">
              <Outlet />
            </main>
          </div>
          <Toasts />
        </div>
      </TipProvider>
    </SidebarProvider>
  );
}
