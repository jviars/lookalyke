/**
 * Things that happen in Clerk without your app asking: someone signs up, someone updates their profile. Each is a real
 * Backend API call to the fake, so the records change and your webhooks arrive as they would.
 */
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural } from "../kit.js";

let router: FakeApp | null = null;

const users = (lk: Lk<any>): any[] => (lk.state as any).emulate?.snapshot?.collections?.["clerk.users"]?.items ?? [];

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no address is set in Webhooks.");

export const clerkTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "user-signs-up",
      label: "Someone signs up",
      hint: (lk) => `Clerk \u00b7 ${plural(users(lk).length, "user")} so far`,
      async run(lk, params) {
        const n = users(lk).length + 1;
        const email = params.email || `new.user${n}@example.com`;
        const r = await internalCall(router!, lk, "POST", "/v1/users", { json: { email_address: [email], first_name: params.first_name || "New", last_name: params.last_name || `User ${n}`, password: "correct-horse-battery" } });
        if (r.status !== 200) throw new Error(r.json?.errors?.[0]?.long_message ?? `Clerk answered ${r.status}`);
        return { message: `${email} signed up (${r.json.id}).${sentTo(r.sent)}` };
      },
    },
    {
      id: "user-updates-profile",
      label: "Someone updates their profile",
      hint: (lk) => `Clerk \u00b7 ${users(lk)[0]?.first_name ?? "a user"}`,
      async run(lk, params) {
        const all = users(lk);
        const user = (params.user && all.find((u) => u.clerk_id === params.user || u.username === params.user)) || all[all.length - 1];
        if (!user) throw new Error("There are no users yet.");
        // Two calls, as an app makes them since API version 2026-05-12: the profile, then the metadata through its own endpoint.
        const r = await internalCall(router!, lk, "PATCH", `/v1/users/${user.clerk_id}`, { json: { first_name: params.first_name || "Updated" } });
        if (r.status !== 200) throw new Error(r.json?.errors?.[0]?.long_message ?? `Clerk answered ${r.status}`);
        const m = await internalCall(router!, lk, "PATCH", `/v1/users/${user.clerk_id}/metadata`, { json: { public_metadata: { touched: lk.now() } } });
        if (m.status !== 200) throw new Error(m.json?.errors?.[0]?.long_message ?? `Clerk answered ${m.status}`);
        return { message: `${user.username ?? user.clerk_id} updated their profile.${sentTo(Math.max(r.sent, m.sent))}` };
      },
    },
  ] satisfies Trigger<any>[],
};
