/**
 * The Microsoft ids a sandbox shows in Connect. Entra's application (client) ids and tenant ids are GUIDs, and MSAL and
 * other libraries expect that shape, so both are GUIDs made from the sandbox's PUBLIC key (never the secret).
 *
 *   client id  = uuidFrom(`microsoft-client:${publicKey}`)   "Application (client) ID"
 *   tenant id  = uuidFrom(`microsoft-tenant:${publicKey}`)   "Directory (tenant) ID"
 *   client secret = the sandbox's secret key
 *
 * uuidFrom (../kit.ts) is SHA-256 of the seed laid out as a version-4 UUID.
 */
import { uuidFrom } from "../kit.js";

export const microsoftClientId = (publicKey: string) => uuidFrom(`microsoft-client:${publicKey}`);
export const microsoftTenantId = (publicKey: string) => uuidFrom(`microsoft-tenant:${publicKey}`);

/** The tenant every personal Microsoft account signs in from (Microsoft's own, documented id for `consumers`). */
export const CONSUMERS_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";
/** The fake work tenant's verified domain (a small contracting business). */
export const TENANT_DOMAIN = "maplecrew.example";
export const TENANT_NAME = "Maple Crew";
/** Microsoft Graph's application id: the `aud` of a Graph token, and the resource of `https://graph.microsoft.com/.default`. */
export const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";
