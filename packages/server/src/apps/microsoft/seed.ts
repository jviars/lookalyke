/**
 * Who a fresh sandbox can sign in as: three work accounts in the fake Maple Crew tenant (maplecrew.example), and one
 * personal Microsoft account (the `consumers` tenant), a homeowner who books the crew. Ids are made from the tenant and
 * the address, so a sandbox always gets the same ones.
 */
import crypto from "node:crypto";
import { getMicrosoftStore } from "@emulators/microsoft";
import type { Store } from "@emulators/core";
import { uuidFrom } from "../kit.js";
import { CONSUMERS_TENANT, TENANT_DOMAIN } from "./ids.js";

export interface MsUserExtra {
  account: "work" | "personal";
  job_title: string | null;
  mobile_phone: string | null;
  business_phones: string[];
  office_location: string | null;
  preferred_language: string | null;
}

/** A personal account's object id: Microsoft accounts have `00000000-0000-0000-` and then 16 hex digits. */
const personalOid = (email: string) => {
  const h = crypto.createHash("sha256").update(`msa:${email}`).digest("hex");
  return `00000000-0000-0000-${h.slice(0, 4)}-${h.slice(4, 16)}`;
};

const WORK = [
  { first: "Dana", last: "Whitfield", local: "dana", job: "Owner", mobile: "+1 555 010 4471", office: "Maple Ridge yard" },
  { first: "Alex", last: "Morgan", local: "alex", job: "Crew lead", mobile: "+1 555 010 4472", office: "Maple Ridge yard" },
  { first: "Priya", last: "Nair", local: "priya", job: "Estimator", mobile: null, office: "Office, 12 Haney Place" },
];

export const DEFAULT_LOGIN = `dana@${TENANT_DOMAIN}`;

export function seedUsers(store: Store, tenantId: string) {
  const ms = getMicrosoftStore(store);
  // emulate's own "testuser@outlook.com" is replaced by the sandbox's people
  for (const u of ms.users.all()) ms.users.delete(u.id);
  for (const w of WORK) {
    const email = `${w.local}@${TENANT_DOMAIN}`;
    ms.users.insert({
      oid: uuidFrom(`microsoft-user:${tenantId}:${email}`),
      email,
      name: `${w.first} ${w.last}`,
      given_name: w.first,
      family_name: w.last,
      email_verified: true,
      tenant_id: tenantId,
      preferred_username: email,
      account: "work",
      job_title: w.job,
      mobile_phone: w.mobile,
      business_phones: ["+1 555 010 0100"],
      office_location: w.office,
      preferred_language: "en-US",
    } as any);
  }
  const email = "sam.okafor@example.com";
  ms.users.insert({
    oid: personalOid(email),
    email,
    name: "Sam Okafor",
    given_name: "Sam",
    family_name: "Okafor",
    email_verified: true,
    tenant_id: CONSUMERS_TENANT,
    preferred_username: email,
    account: "personal",
    job_title: null,
    mobile_phone: null,
    business_phones: [],
    office_location: null,
    preferred_language: null,
  } as any);
}
