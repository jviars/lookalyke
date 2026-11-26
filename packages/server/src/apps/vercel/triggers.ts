/**
 * Things that happen on Vercel without your app asking: a deployment finishes, or fails. Each one adds a real
 * deployment to the fake (so lists and "latest deployment" show it) and sends the Vercel events for it.
 */
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural } from "../kit.js";

let router: FakeApp | null = null;

const projects = (lk: Lk<any>): string[] => ((lk.state as any).emulate?.snapshot?.collections?.["vercel.projects"]?.items ?? []).map((p: any) => p.name as string);

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook was created with POST /v1/webhooks and no address is set in Webhooks.");

async function deploy(lk: Lk<any>, params: Record<string, string | undefined>, state: "READY" | "ERROR") {
  const project = params.project || projects(lk)[0];
  if (!project) throw new Error("There is no project yet. Create one (or load the Busy spring week data) and try again.");
  const target = params.target === "preview" ? "preview" : "production";
  const r = await internalCall(router!, lk, "POST", "/__lookalyke/deployments", { json: { project, target, state, message: params.message } });
  if (r.status !== 200) throw new Error(r.json?.error?.message ?? `Vercel answered ${r.status}`);
  return { project, target, url: r.json.url as string, sent: r.sent };
}

export const vercelTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "deployment-ready",
      label: "A deployment finishes",
      hint: (lk) => `Vercel \u00b7 ${projects(lk)[0] ?? "no projects yet"}`,
      async run(lk, params) {
        const d = await deploy(lk, params, "READY");
        return { message: `${d.project} was deployed to ${d.target} (${d.url}).${sentTo(d.sent)}` };
      },
    },
    {
      id: "deployment-failed",
      label: "A deployment fails",
      hint: (lk) => `Vercel \u00b7 ${projects(lk)[0] ?? "no projects yet"}`,
      async run(lk, params) {
        const d = await deploy(lk, params, "ERROR");
        return { message: `A ${d.target} deployment of ${d.project} failed to build.${sentTo(d.sent)}` };
      },
    },
  ] satisfies Trigger<any>[],
};
