import { Navigate, Route, Routes, useLocation, useSearchParams } from "react-router";
import { useStore } from "./data/store";
import { useRouteTitle } from "./lib/useTitle";
import { Shell } from "./shell/Shell";
import { Activity } from "./pages/Activity";
import { Account } from "./pages/Account";
import { ApiKeys } from "./pages/ApiKeys";
import { Apps } from "./pages/Apps";
import { Auth, type AuthMode } from "./pages/Auth";
import { Break } from "./pages/Break";
import { People } from "./pages/People";
import { Service } from "./pages/Service";
import { Setup } from "./pages/Setup";
import { Unreachable } from "./pages/Unreachable";

/**
 * Before the dashboard there is the server's answer: still asking (a blank frame, so nothing flashes), nobody home
 * (a calm page with Try again), or nobody signed in (sign-in, first run or an invite). Only `ready` draws the app.
 */
export function App() {
  useRouteTitle();
  const phase = useStore((s) => s.phase);
  const { pathname } = useLocation();
  const [params] = useSearchParams();

  if (phase === "loading") return <div className="frame" aria-busy="true" />;
  if (phase === "unreachable") return <Unreachable />;

  if (phase !== "ready") {
    const invite = pathname === "/welcome" && params.has("invite");
    const mode: AuthMode = invite ? "invite" : phase === "first-run" ? "first-run" : "signin";
    return <Auth mode={mode} />;
  }

  return (
    <Routes>
      <Route path="sign-in" element={<Navigate to="/" replace />} />
      <Route path="welcome" element={<Navigate to="/" replace />} />
      <Route element={<Shell />}>
        <Route index element={<Activity />} />
        <Route path="apps" element={<Apps />} />
        <Route path="break" element={<Break />} />
        <Route path="setup" element={<Setup />} />
        <Route path="keys" element={<ApiKeys />} />
        <Route path="services/:id" element={<Service />} />
        <Route path="services/:id/:part" element={<Service />} />
        <Route path="account" element={<Account />} />
        <Route path="people" element={<People />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
