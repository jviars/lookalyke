import { useEffect } from "react";
import { useLocation } from "react-router";
import { APP_BY_ID } from "../data/catalog";
import { useStore } from "../data/store";

const TITLES: Record<string, string> = {
  "/": "Activity",
  "/apps": "Apps",
  "/break": "Break things",
  "/setup": "Setup",
  "/keys": "API keys",
  "/sign-in": "Sign in",
  "/welcome": "Welcome",
};

/** "Activity · Lookalyke": the tab title follows the route. */
export function useRouteTitle() {
  const { pathname } = useLocation();
  // An app added in code is only known once the server has answered, so the name is read again when it has.
  useStore((s) => s.phase);
  const m = pathname.match(/^\/services\/([^/]+)/);
  const name = m ? APP_BY_ID[m[1] ?? ""]?.name : TITLES[pathname];
  useEffect(() => {
    document.title = name ? `${name} · Lookalyke` : "Lookalyke";
  }, [name]);
}
