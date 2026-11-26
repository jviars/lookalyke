import { useEffect } from "react";
import { useLocation } from "react-router";
import { APP_BY_ID } from "../data/catalog";

const TITLES: Record<string, string> = {
  "/": "Activity",
  "/apps": "Apps",
  "/break": "Break things",
  "/setup": "Setup",
  "/sign-in": "Sign in",
  "/welcome": "Welcome",
};

/** "Activity · Lookalyke": the tab title follows the route. */
export function useRouteTitle() {
  const { pathname } = useLocation();
  useEffect(() => {
    const m = pathname.match(/^\/services\/([^/]+)/);
    const name = m ? APP_BY_ID[m[1] ?? ""]?.name : TITLES[pathname];
    document.title = name ? `${name} · Lookalyke` : "Lookalyke";
  }, [pathname]);
}
