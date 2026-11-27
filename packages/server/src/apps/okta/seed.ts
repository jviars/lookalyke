/**
 * A fresh sandbox's Okta org: Maple Ridge Builders, a small contracting business. Five people (one suspended, one
 * still being provisioned), the groups Crew leads and Office beside Okta's built-in Everyone, the default custom
 * authorization server, and one OIDC app ("Maple Ridge Jobs") whose id is the sandbox's client id.
 */
import type { Store } from "@emulators/core";
import { getOktaStore } from "@emulators/okta";
import type { Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { ADMIN_LOGIN_KEY } from "./hooks.js";
import { clientIdFor } from "./shared.js";

const DOMAIN = "mapleridge.example";
const EVERYONE = "00g_everyone";

const PEOPLE = [
  { first: "Dana", last: "Whitfield", title: "office", status: "ACTIVE", groups: ["Office"] },
  { first: "Marcus", last: "Oyelaran", title: "crew", status: "ACTIVE", groups: ["Crew leads"] },
  { first: "Priya", last: "Nandakumar", title: "crew", status: "ACTIVE", groups: ["Crew leads"] },
  { first: "Sam", last: "Ortega", title: "apprentice", status: "PROVISIONED", groups: [] },
  { first: "Lee", last: "Tran", title: "crew", status: "SUSPENDED", groups: ["Crew leads"] },
] as const;

export const ADMIN_LOGIN = `dana.whitfield@${DOMAIN}`;

export function seedOkta(store: Store, lk: Lk<any>) {
  const os = getOktaStore(store);
  // The plugin's own placeholders: its test user, its two fixed OAuth clients and its sample app.
  for (const u of os.users.all()) {
    if (u.login !== "testuser@okta.local") continue;
    for (const m of os.groupMemberships.findBy("user_okta_id", u.okta_id)) os.groupMemberships.delete(m.id);
    os.users.delete(u.id);
  }
  for (const c of os.oauthClients.all()) os.oauthClients.delete(c.id);
  for (const a of os.apps.all()) os.apps.delete(a.id);

  const now = new Date(lk.now()).toISOString();
  const groupId: Record<string, string> = {};
  for (const [name, description] of [
    ["Office", "Scheduling, invoicing and the front desk"],
    ["Crew leads", "Lead carpenters who run a job site"],
  ] as const) {
    const g = os.groups.insert({ okta_id: `00g${randomBase62(17)}`, type: "OKTA_GROUP", name, description });
    groupId[name] = g.okta_id;
  }

  const clientId = clientIdFor(lk.sandbox.publicKey);
  os.apps.insert({
    okta_id: clientId,
    name: "oidc_client",
    label: "Maple Ridge Jobs",
    status: "ACTIVE",
    sign_on_mode: "OPENID_CONNECT",
    settings: {
      app: {},
      oauthClient: {
        client_uri: "http://localhost:3000",
        redirect_uris: ["http://localhost:3000/api/auth/callback/okta"],
        post_logout_redirect_uris: ["http://localhost:3000"],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token", "client_credentials"],
        application_type: "web",
        consent_method: "REQUIRED",
      },
    },
    credentials: { oauthClient: { client_id: clientId, autoKeyRotation: true, token_endpoint_auth_method: "client_secret_basic" } },
  });

  for (const p of PEOPLE) {
    const login = `${p.first}.${p.last}`.toLowerCase() + `@${DOMAIN}`;
    const u = os.users.insert({
      okta_id: `00u${randomBase62(17)}`,
      status: p.status,
      activated_at: p.status === "ACTIVE" || p.status === "SUSPENDED" ? now : null,
      status_changed_at: now,
      last_login_at: null,
      password_changed_at: p.status === "PROVISIONED" ? null : now,
      transitioning_to_status: null,
      login,
      email: login,
      first_name: p.first,
      last_name: p.last,
      display_name: `${p.first} ${p.last}`,
      locale: "en_US",
      time_zone: "America/Chicago",
    });
    os.groupMemberships.insert({ group_okta_id: EVERYONE, user_okta_id: u.okta_id });
    for (const g of p.groups) os.groupMemberships.insert({ group_okta_id: groupId[g]!, user_okta_id: u.okta_id });
    if (p.status !== "PROVISIONED") os.appAssignments.insert({ app_okta_id: clientId, user_okta_id: u.okta_id });
  }
  // The API token (the sandbox's secret key) is Dana's: she is who the System Log names as the actor of API calls.
  store.setData(ADMIN_LOGIN_KEY, ADMIN_LOGIN);
}
