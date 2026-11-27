/**
 * Things an Okta admin does without your app asking: suspend someone, put someone in a group. Each one goes through
 * the plugin like a real API call, so the records change and the event hooks fire the same way.
 */
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural } from "../kit.js";
import { ADMIN_LOGIN } from "./seed.js";

let router: FakeApp | null = null;
const items = (lk: Lk<any>, key: string): any[] => lk.state?.emulate?.snapshot?.collections?.[key]?.items ?? [];
const name = (u: any) => u.display_name || `${u.first_name} ${u.last_name}`.trim() || u.login;
const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no verified event hook asks for this event and no address is set in Webhooks.");

function pick(lk: Lk<any>, who: string | undefined, ok: (u: any) => boolean) {
  const users = items(lk, "okta.users");
  if (who) return users.find((u) => u.login === who || u.okta_id === who || u.email === who);
  return users.find((u) => ok(u) && u.login !== ADMIN_LOGIN) ?? users.find(ok);
}

export const oktaTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "user-suspended",
      label: "An admin suspends someone",
      hint: (lk) => `Okta · ${(() => {
        const u = pick(lk, undefined, (x) => x.status === "ACTIVE");
        return u ? name(u) : "no active person";
      })()}`,
      async run(lk, params) {
        const u = pick(lk, params.user, (x) => x.status === "ACTIVE");
        if (!u) throw new Error(params.user ? `There is no Okta user ${params.user} in this sandbox.` : "There is no active person to suspend.");
        const r = await internalCall(router!, lk, "POST", `/api/v1/users/${u.okta_id}/lifecycle/suspend`);
        if (r.status !== 200) throw new Error(r.json?.errorCauses?.[0]?.errorSummary ?? r.json?.errorSummary ?? `Okta answered ${r.status}`);
        return { message: `${name(u)} was suspended in Okta (user.lifecycle.suspend).${sentTo(r.sent)}` };
      },
    },
    {
      id: "group-member-added",
      label: "An admin adds someone to a group",
      hint: (lk) => `Okta · ${items(lk, "okta.groups").find((g) => g.type === "OKTA_GROUP")?.name ?? "no groups yet"}`,
      async run(lk, params) {
        const groups = items(lk, "okta.groups").filter((g) => g.type === "OKTA_GROUP");
        const g = params.group ? groups.find((x) => x.name === params.group || x.okta_id === params.group) : groups[0];
        if (!g) throw new Error(params.group ? `There is no Okta group ${params.group}.` : "There is no group to add anyone to.");
        const members = new Set(items(lk, "okta.group_memberships").filter((m) => m.group_okta_id === g.okta_id).map((m) => m.user_okta_id));
        const u = pick(lk, params.user, (x) => x.status === "ACTIVE" && !members.has(x.okta_id));
        if (!u) throw new Error(`Everyone active is already in ${g.name}.`);
        const r = await internalCall(router!, lk, "PUT", `/api/v1/groups/${g.okta_id}/users/${u.okta_id}`);
        if (r.status !== 204) throw new Error(r.json?.errorSummary ?? `Okta answered ${r.status}`);
        return { message: `${name(u)} was added to ${g.name} (group.user_membership.add).${sentTo(r.sent)}` };
      },
    },
  ] satisfies Trigger<any>[],
};
