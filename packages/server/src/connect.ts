/**
 * Connect: what to paste into an app to use a fake. The dashboard's Connect panel, Setup, and `lookalyke env` all
 * read these, so they cannot disagree. Names, labels, hints and order are the ones in the dashboard's
 * `src/data/catalog.ts` + `connect.ts`; test/connect.test.ts checks the two against each other for every app.
 *
 * Values are always the real ones. Masking is only ever done when drawing them.
 */
import { deriveHex } from "./ids.js";
import { accountId as awsAccountId, appClientId as cognitoClientId, identityPoolId as cognitoIdentityPoolId, userPoolId as cognitoPoolId } from "./apps/aws/util.js";
import { slackClientId, slackWebhookUrl } from "./apps/slack/ids.js";
import { microsoftClientId, microsoftTenantId } from "./apps/microsoft/ids.js";
import { appleKeyId, appleP8, appleServicesId, appleTeamId } from "./apps/apple/keys.js";
import { discordApplicationId, discordPublicKey, discordWebhookUrl, GUILD_ID as DISCORD_GUILD_ID } from "./apps/discord/ids.js";

export interface ConnectSandbox {
  secretKey: string;
  publicKey: string;
  /** whsec_... per app. */
  webhookSecrets: Record<string, string>;
  /** Where each app's webhooks (or sign-in redirect) go. */
  webhookTargets: Record<string, string>;
}

export interface ConnectScope {
  /** http://127.0.0.1:4100 (no path) */
  baseUrl: string;
  /** http://127.0.0.1:4100/stripe */
  appUrl: string;
  sandbox: ConnectSandbox;
}

interface FieldDef {
  id: string;
  label: string;
  hint?: string;
  env?: string;
  secret?: boolean;
  changeInSetup?: boolean;
  part?: string;
  value: (s: ConnectScope) => string;
}

interface ConnectDef {
  fields: FieldDef[];
  tryIt: (s: ConnectScope) => string;
  tryNote?: string;
}

/* ----- field builders ----- */

const F = {
  address: (hint: string, o: { env?: string; suffix?: string } = {}): FieldDef => ({ id: "address", label: "Address", hint, env: o.env, value: (s) => s.appUrl + (o.suffix ?? "") }),
  secretKey: (label: string, env: string, hint = "Server only", part?: string): FieldDef => ({ id: part ? `secret-${part}` : "secret", part, label, hint, env, secret: true, value: (s) => s.sandbox.secretKey }),
  publicKey: (label: string, env: string, hint = "Safe in the browser"): FieldDef => ({ id: "public", label, hint, env, value: (s) => s.sandbox.publicKey }),
  signing: (appId: string, env: string, label = "Webhook signing secret"): FieldDef => ({ id: "whsec", label, hint: "Proves a webhook came from here", env, secret: true, value: (s) => s.sandbox.webhookSecrets[appId] ?? "" }),
  webhooks: (appId: string, label = "Webhooks go to", hint?: string, part?: string): FieldDef => ({ id: "webhooks", part, label, hint, changeInSetup: true, value: (s) => s.sandbox.webhookTargets[appId] ?? "" }),
  text: (id: string, label: string, o: { env?: string; hint?: string; value: (s: ConnectScope) => string; secret?: boolean; part?: string }): FieldDef => ({ id, part: o.part, label, hint: o.hint, env: o.env, secret: o.secret, value: o.value }),
};

/** Twilio's code library checks that the account ID starts with AC. Derived from the public key, so it never leaks the secret. */
const twilioSid = (s: ConnectScope) => `AC${deriveHex(s.sandbox.publicKey, 32)}`;
const googleClientId = (s: ConnectScope) => `lookalyke-${deriveHex(s.sandbox.publicKey, 12)}.apps.googleusercontent.com`;
const oktaClientId = (s: ConnectScope) => `0oa${deriveHex(`okta-client:${s.sandbox.publicKey}`, 17)}`;
const atlasClientId = (s: ConnectScope) => `mdb_sa_id_${deriveHex(`atlas-sa:${s.sandbox.publicKey}`, 24)}`;
const quickbooksRealm = (s: ConnectScope) => String(parseInt(deriveHex(s.sandbox.publicKey, 8), 16)).padEnd(16, "0").slice(0, 16);

const A = "Run this from where your app runs. A good answer back means the address and key work.";
const bearer = (path: string) => (s: ConnectScope) => `curl ${s.appUrl}${path} \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`;
const listNote = (what: string, noun = "key") => `Run this from where your app runs. ${what} back means the address and ${noun} work.`;

/** Every built-in app, by id. */
const CONNECT: Record<string, ConnectDef> = {
  stripe: {
    fields: [F.address("Your app sends Stripe calls here"), F.secretKey("Secret key", "STRIPE_SECRET_KEY"), F.publicKey("Publishable key", "STRIPE_PUBLISHABLE_KEY"), F.signing("stripe", "STRIPE_WEBHOOK_SECRET"), F.webhooks("stripe")],
    tryIt: (s) => `curl ${s.appUrl}/v1/customers \\\n  -u ${s.sandbox.secretKey}:`,
    tryNote: listNote("A list of customers"),
  },
  square: {
    fields: [F.address("Your app sends Square calls here"), F.secretKey("Access token", "SQUARE_ACCESS_TOKEN"), F.signing("square", "SQUARE_WEBHOOK_SIGNATURE_KEY", "Webhook signature key"), F.webhooks("square")],
    tryIt: bearer("/v2/locations"),
  },
  paypal: {
    fields: [F.address("Your app sends PayPal calls here"), F.publicKey("Client ID", "PAYPAL_CLIENT_ID", "Safe in the browser"), F.secretKey("Client secret", "PAYPAL_CLIENT_SECRET"), F.webhooks("paypal")],
    tryIt: (s) => `curl ${s.appUrl}/v1/oauth2/token \\\n  -u ${s.sandbox.publicKey}:${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials`,
  },
  twilio: {
    fields: [
      F.address("Your app sends Twilio calls here"),
      F.text("sid", "Account SID", { env: "TWILIO_ACCOUNT_SID", hint: "Starts with AC, as Twilio's code expects", value: twilioSid }),
      F.secretKey("Auth token", "TWILIO_AUTH_TOKEN"),
      F.text("from", "From number", { env: "TWILIO_PHONE_NUMBER", hint: "Your app texts from this number", value: () => "+15550100199" }),
      F.webhooks("twilio", "Status callback", "Delivery updates go here"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/2010-04-01/Accounts/${twilioSid(s)}/Messages.json \\\n  -u ${twilioSid(s)}:${s.sandbox.secretKey}`,
    tryNote: listNote("A list of messages", "token"),
  },
  quo: {
    fields: [
      F.address("Your app sends Quo calls here"),
      F.secretKey("API key", "QUO_API_KEY", "Sent as the raw Authorization header"),
      F.text("number", "Business number", { env: "QUO_PHONE_NUMBER", hint: "Your app texts from this number", value: () => "+15550100100" }),
      F.signing("quo", "QUO_WEBHOOK_SIGNING_KEY", "Webhook signing key"),
      F.webhooks("quo", "Webhooks go to", "Customer texts arrive here"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/phone-numbers \\\n  -H "Authorization: ${s.sandbox.secretKey}" \\\n  -H "Quo-Api-Version: 2026-03-30"`,
    tryNote: "Run this from where your app runs. Your business number back means the address and key work.",
  },
  resend: {
    fields: [
      F.address("Your app sends Resend calls here"),
      F.secretKey("API key", "RESEND_API_KEY"),
      F.text("from", "Sending address", { env: "RESEND_FROM_EMAIL", hint: "Any address works here", value: () => "hello@maplecrew.example" }),
      F.signing("resend", "RESEND_WEBHOOK_SECRET"),
      F.webhooks("resend"),
    ],
    tryIt: bearer("/domains"),
  },
  mailgun: {
    fields: [F.address("Your app sends Mailgun calls here"), F.secretKey("API key", "MAILGUN_API_KEY"), F.signing("mailgun", "MAILGUN_WEBHOOK_SIGNING_KEY", "Webhook signing key"), F.webhooks("mailgun")],
    tryIt: (s) => `curl ${s.appUrl}/v3/domains \\\n  -u api:${s.sandbox.secretKey}`,
  },
  openai: {
    fields: [F.address("Your app's OpenAI base address", { env: "OPENAI_BASE_URL", suffix: "/v1" }), F.secretKey("API key", "OPENAI_API_KEY")],
    tryIt: bearer("/v1/models"),
    tryNote: listNote("A list of models"),
  },
  anthropic: {
    fields: [F.address("Your app's Anthropic base address", { env: "ANTHROPIC_BASE_URL" }), F.secretKey("API key", "ANTHROPIC_API_KEY", "Sent as: Authorization: Bearer \u2026 (the older x-api-key header works too)")],
    tryIt: (s) => `curl ${s.appUrl}/v1/models \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}" \\\n  -H "anthropic-version: 2026-10-21"`,
    tryNote: listNote("A list of models"),
  },
  fal: {
    fields: [F.address("Your app sends fal calls here"), F.secretKey("API key", "FAL_KEY", "Sent as: Authorization: Key \u2026")],
    tryIt: (s) => `curl ${s.appUrl}/v1/models \\\n  -H "Authorization: Key ${s.sandbox.secretKey}"`,
  },
  google: {
    fields: [
      F.address("Sign-in, Calendar, Drive, Gmail, Gemini and Maps calls go here", { env: "GOOGLE_API_BASE" }),
      F.text("client-id", "Client ID", { env: "GOOGLE_CLIENT_ID", hint: "Safe in the browser", value: googleClientId, part: "signin" }),
      F.secretKey("Client secret", "GOOGLE_CLIENT_SECRET", "Server only", "signin"),
      F.webhooks("google", "Sign-in redirect", "Register this address", "signin"),
      F.secretKey("Gemini API key", "GEMINI_API_KEY", "Sent as the x-goog-api-key header", "gemini"),
      F.secretKey("Maps API key", "GOOGLE_MAPS_API_KEY", "Sent as ?key=", "maps"),
    ],
    tryIt: bearer("/calendar/v3/users/me/calendarList"),
    tryNote: listNote("A list of calendars"),
  },
  github: {
    fields: [F.address("Your app sends GitHub calls here", { env: "GITHUB_API_URL" }), F.secretKey("Access token", "GITHUB_TOKEN"), F.signing("github", "GITHUB_WEBHOOK_SECRET"), F.webhooks("github")],
    tryIt: bearer("/user"),
  },
  clerk: {
    fields: [F.address("Your app sends Clerk calls here", { env: "CLERK_API_URL" }), F.secretKey("Secret key", "CLERK_SECRET_KEY"), F.signing("clerk", "CLERK_WEBHOOK_SIGNING_SECRET"), F.webhooks("clerk")],
    tryIt: (s) => `curl "${s.appUrl}/v1/users?limit=1" \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
  },
  cloudflare: {
    fields: [F.address("Your app sends Cloudflare calls here"), F.secretKey("API token", "CLOUDFLARE_API_TOKEN")],
    tryIt: bearer("/client/v4/zones"),
    tryNote: listNote("A list of zones", "token"),
  },
  vercel: {
    fields: [F.address("Your app sends Vercel calls here", { env: "VERCEL_API_URL" }), F.secretKey("Access token", "VERCEL_TOKEN"), F.signing("vercel", "VERCEL_WEBHOOK_SECRET"), F.webhooks("vercel")],
    tryIt: bearer("/v10/projects"),
  },
  quickbooks: {
    fields: [
      F.address("Your app sends QuickBooks calls here"),
      F.text("client-id", "Client ID", { env: "QUICKBOOKS_CLIENT_ID", hint: "Safe in the browser", value: (s) => s.sandbox.publicKey }),
      F.secretKey("Client secret", "QUICKBOOKS_CLIENT_SECRET"),
      F.text("realm", "Company ID", { env: "QUICKBOOKS_REALM_ID", hint: "The fake company", value: quickbooksRealm }),
    ],
    tryIt: (s) => `curl ${s.appUrl}/v3/company/${quickbooksRealm(s)}/companyinfo/${quickbooksRealm(s)} \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
  },
  zoho: {
    fields: [F.address("Your app's Zoho accounts address", { env: "ZOHO_ACCOUNTS_URL" }), F.secretKey("Client secret", "ZOHO_CLIENT_SECRET")],
    tryIt: (s) => `curl ${s.appUrl}/books/v3/organizations \\\n  -H "Authorization: Zoho-oauthtoken ${s.sandbox.secretKey}"`,
  },
  meta: {
    fields: [F.address("Your app's Graph API address", { env: "META_GRAPH_URL" }), F.secretKey("Access token", "META_ACCESS_TOKEN"), F.webhooks("meta")],
    tryIt: bearer("/v27.0/me"),
  },
  lob: {
    fields: [F.address("Your app sends Lob calls here"), F.secretKey("API key", "LOB_API_KEY"), F.webhooks("lob")],
    tryIt: (s) => `curl ${s.appUrl}/v1/addresses \\\n  -u ${s.sandbox.secretKey}:`,
  },
  "abc-supply": {
    fields: [F.address("Your app sends ABC Supply calls here"), F.text("client-id", "Client ID", { env: "ABC_SUPPLY_CLIENT_ID", hint: "Any value works for client credentials; the sign-in page needs this one", value: (s) => s.sandbox.publicKey }), F.secretKey("Client secret", "ABC_SUPPLY_CLIENT_SECRET"), F.signing("abc-supply", "ABC_SUPPLY_WEBHOOK_SECRET", "Webhook Authorization header"), F.webhooks("abc-supply")],
    tryIt: bearer("/api/product/v1/items/RF-30-CHAR"),
  },
  linear: {
    fields: [F.address("Your app sends Linear calls here", { env: "LINEAR_API_URL" }), F.secretKey("API key", "LINEAR_API_KEY"), F.signing("linear", "LINEAR_WEBHOOK_SECRET"), F.webhooks("linear")],
    tryIt: (s) => `curl ${s.appUrl}/graphql \\\n  -H "Authorization: ${s.sandbox.secretKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"query":"{ viewer { id } }"}'`,
  },
  aws: {
    fields: [
      F.address("One address for every AWS SDK client; S3 also needs forcePathStyle: true", { env: "AWS_ENDPOINT_URL" }),
      F.text("access-key-id", "Access key ID", { env: "AWS_ACCESS_KEY_ID", hint: "The sandbox's public key; it travels with every request", value: (s) => s.sandbox.publicKey }),
      F.secretKey("Secret access key", "AWS_SECRET_ACCESS_KEY", "Signs requests; it is never sent"),
      F.text("region", "Region", { env: "AWS_REGION", hint: "Any region is accepted; ARNs say us-east-1", value: () => "us-east-1" }),
      F.text("account", "Account ID", { env: "AWS_ACCOUNT_ID", value: (s) => awsAccountId(s.sandbox.publicKey) }),
      F.text("user-pool", "Cognito user pool ID", { env: "COGNITO_USER_POOL_ID", value: (s) => cognitoPoolId(s.sandbox.publicKey) }),
      F.text("app-client", "Cognito app client ID", { env: "COGNITO_CLIENT_ID", hint: "Safe in the browser", value: (s) => cognitoClientId(s.sandbox.publicKey) }),
      F.text("identity-pool", "Cognito identity pool ID", { env: "COGNITO_IDENTITY_POOL_ID", value: (s) => cognitoIdentityPoolId(s.sandbox.publicKey) }),
      F.text("issuer", "Cognito issuer", { env: "COGNITO_ISSUER", hint: "Verify Cognito tokens against this, not cognito-idp.<region>.amazonaws.com", value: (s) => `${s.appUrl}/cognito-idp/${cognitoPoolId(s.sandbox.publicKey)}` }),
    ],
    tryIt: (s) => `curl --aws-sigv4 "aws:amz:us-east-1:s3" \\\n  --user "${s.sandbox.publicKey}:${s.sandbox.secretKey}" \\\n  ${s.appUrl}/`,
    tryNote: "Run this from where your app runs. curl signs the request itself with --aws-sigv4, so the secret key never leaves your machine. A list of buckets back means the address and keys work.",
  },
  microsoft: {
    fields: [
      F.address("Authority host: add /<tenant id>, or /common", { env: "AZURE_AUTHORITY_HOST" }),
      F.text("client-id", "Client ID", { env: "AZURE_CLIENT_ID", hint: "Application (client) ID; safe in the browser", value: (s) => microsoftClientId(s.sandbox.publicKey) }),
      F.text("client-secret", "Client secret", { env: "AZURE_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
      F.text("tenant", "Tenant ID", { env: "AZURE_TENANT_ID", hint: "Directory (tenant) ID; or common, organizations, consumers", value: (s) => microsoftTenantId(s.sandbox.publicKey) }),
      F.text("issuer", "Issuer", { env: "AUTH_MICROSOFT_ENTRA_ID_ISSUER", hint: "For OpenID Connect libraries", value: (s) => `${s.appUrl}/${microsoftTenantId(s.sandbox.publicKey)}/v2.0` }),
      F.text("graph", "Graph address", { env: "MICROSOFT_GRAPH_URL", hint: "A Graph client's base: <this>/me", value: (s) => `${s.appUrl}/v1.0` }),
    ],
    tryIt: (s) => `curl ${s.appUrl}/${microsoftTenantId(s.sandbox.publicKey)}/oauth2/v2.0/token \\\n  -d client_id=${microsoftClientId(s.sandbox.publicKey)} \\\n  -d client_secret=${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials \\\n  -d scope=https://graph.microsoft.com/.default`,
    tryNote: listNote("An access token", "client secret"),
  },
  apple: {
    fields: [
      F.address("Issuer; /auth/authorize, /auth/token and /auth/keys are under it", { env: "APPLE_ISSUER" }),
      F.text("services-id", "Services ID", { env: "APPLE_CLIENT_ID", hint: "Your client_id; safe in the browser", value: (s) => appleServicesId(s.sandbox.publicKey) }),
      F.text("team-id", "Team ID", { env: "APPLE_TEAM_ID", value: (s) => appleTeamId(s.sandbox.publicKey) }),
      F.text("key-id", "Key ID", { env: "APPLE_KEY_ID", value: (s) => appleKeyId(s.sandbox.publicKey) }),
      F.text("p8", "Private key (.p8)", { env: "APPLE_PRIVATE_KEY", hint: "Sign your client_secret with this (ES256); server only", secret: true, value: (s) => appleP8(s.sandbox.secretKey) }),
      F.webhooks("apple", "Notifications go to", "Server-to-server notifications"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/.well-known/openid-configuration`,
    tryNote: "Run this from where your app runs. The discovery document back means the address works. The .p8 key is checked the first time your app exchanges a code, with a client_secret it signs.",
  },
  okta: {
    fields: [
      F.address("Your app's Okta org URL (the Okta SDK's orgUrl)", { env: "OKTA_ORG_URL" }),
      F.secretKey("API token", "OKTA_API_TOKEN", "Sent as Authorization: SSWS <token>; server only"),
      F.text("issuer", "Issuer", { env: "OKTA_ISSUER", hint: "Sign in with Okta: the default authorization server", value: (s) => `${s.appUrl}/oauth2/default` }),
      F.text("client-id", "Client ID", { env: "OKTA_CLIENT_ID", hint: "The Maple Ridge Jobs app; safe in the browser", value: (s) => oktaClientId(s) }),
      F.text("client-secret", "Client secret", { env: "OKTA_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
      F.signing("okta", "OKTA_EVENT_HOOK_SECRET", "Event hook Authorization header"),
      F.webhooks("okta", "Event hooks go to"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/api/v1/users \\\n  -H "Authorization: SSWS ${s.sandbox.secretKey}"`,
    tryNote: listNote("A list of the org's people", "token"),
  },
  "mongodb-atlas": {
    fields: [
      F.address("Atlas Administration API base; send Accept: application/vnd.atlas.2024-08-05+json", { env: "MONGODB_ATLAS_BASE_URL" }),
      F.text("public", "API public key", { env: "MONGODB_ATLAS_PUBLIC_KEY", hint: "The Digest username", value: (s) => s.sandbox.publicKey }),
      F.secretKey("API private key", "MONGODB_ATLAS_PRIVATE_KEY", "The Digest password; server only"),
      F.text("sa-client-id", "Service account client ID", { env: "MONGODB_ATLAS_CLIENT_ID", hint: "Atlas's recommended way to sign in", value: (s) => atlasClientId(s) }),
      F.text("sa-client-secret", "Service account client secret", { env: "MONGODB_ATLAS_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
      F.text("org", "Organization ID", { env: "MONGODB_ATLAS_ORG_ID", value: (s) => deriveHex(`atlas-org:${s.sandbox.publicKey}`, 24) }),
      F.text("data-api-key", "Data API key", { env: "MONGODB_DATA_API_KEY", hint: "Only for the retired Data API (api-key header)", secret: true, value: (s) => s.sandbox.secretKey }),
      F.signing("mongodb-atlas", "MONGODB_ATLAS_WEBHOOK_SECRET", "Alert webhook secret"),
      F.webhooks("mongodb-atlas", "Alerts go to"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/api/oauth/token \\\n  -u ${atlasClientId(s)}:${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials`,
    tryNote: "Run this from where your app runs. An access token back means the address and service account work. With API keys instead: curl --digest -u <public key>:<private key> -H \"Accept: application/vnd.atlas.2024-08-05+json\" <address>/api/atlas/v2/groups",
  },
  slack: {
    fields: [
      F.address("Your app sends Slack calls here (slackApiUrl)", { env: "SLACK_API_URL", suffix: "/api/" }),
      F.secretKey("Bot token", "SLACK_BOT_TOKEN"),
      F.signing("slack", "SLACK_SIGNING_SECRET", "Signing secret"),
      F.text("client-id", "Client ID", { env: "SLACK_CLIENT_ID", hint: "Safe in the browser", value: (s) => slackClientId(s.sandbox.publicKey) }),
      F.text("client-secret", "Client secret", { env: "SLACK_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
      F.text("incoming-webhook", "Incoming webhook URL", { env: "SLACK_WEBHOOK_URL", hint: "A secret: posts to #jobs as the app", secret: true, value: (s) => slackWebhookUrl(s.appUrl, s.sandbox.secretKey) }),
      F.webhooks("slack", "Webhooks go to", "Your app's Request URL: events, button clicks, modals, slash commands"),
    ],
    tryIt: bearer("/api/auth.test"),
    tryNote: listNote('"ok": true', "bot token"),
  },
  discord: {
    fields: [
      F.address("@discordjs/rest's api option; it adds /v10", { env: "DISCORD_API_URL", suffix: "/api" }),
      F.text("application-id", "Application ID", { env: "DISCORD_APPLICATION_ID", hint: "Also the client ID; safe in the browser", value: (s) => discordApplicationId(s.sandbox.publicKey) }),
      F.secretKey("Bot token", "DISCORD_BOT_TOKEN", "Sent as: Authorization: Bot \u2026"),
      F.text("public-key", "Public key", { env: "DISCORD_PUBLIC_KEY", hint: "Checks the Ed25519 signature on interactions", value: (s) => discordPublicKey(s.sandbox.webhookSecrets.discord ?? "") }),
      F.text("client-secret", "Client secret", { env: "DISCORD_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
      F.text("guild-id", "Server ID", { env: "DISCORD_GUILD_ID", hint: "Maple Ridge Roofing, where the bot is", value: () => DISCORD_GUILD_ID }),
      F.text("incoming-webhook", "Incoming webhook URL", { env: "DISCORD_WEBHOOK_URL", hint: "A secret: posts to #jobs as \u201cJob board\u201d", secret: true, value: (s) => discordWebhookUrl(s.appUrl, s.sandbox.secretKey) }),
      F.webhooks("discord", "Interactions Endpoint URL", "Slash commands, button clicks and modals are sent here"),
    ],
    tryIt: (s) => `curl ${s.appUrl}/api/v10/users/@me \\\n  -H "Authorization: Bot ${s.sandbox.secretKey}"`,
    tryNote: listNote("The bot's user", "bot token"),
  },
};

/** An app with no declaration of its own (a community app): its address and the secret key, nothing else. */
const generic = (name: string): ConnectDef => ({
  fields: [F.address(`Your app sends ${name} calls here`), F.secretKey("API key", `${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`)],
  tryIt: (s) => `curl ${s.appUrl} \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
});

/** Apps whose Connect panel has a signing secret: the sandbox keeps one for each of these. */
export const SIGNING_APPS: ReadonlySet<string> = new Set(Object.entries(CONNECT).filter(([, d]) => d.fields.some((f) => f.id === "whsec")).map(([id]) => id));
export const hasConnect = (appId: string) => appId in CONNECT;

/* ----- what the API answers ----- */

export interface ConnectFieldDto {
  id: string;
  part?: string;
  label: string;
  hint?: string;
  env?: string;
  secret: boolean;
  changeInSetup: boolean;
  value: string;
}

export interface ConnectDto {
  appId: string;
  appName: string;
  appPath: string;
  fields: ConnectFieldDto[];
  /** The lines to paste into .env for this app. */
  env: string;
  tryIt: string;
  tryNote: string;
  /** True when the app takes its address from LOOKALYKE_URL (no setting of its own). */
  usesSharedUrl: boolean;
}

export interface ConnectInfo {
  webhookSecrets: Record<string, string>;
  webhookTargets: Record<string, string>;
  /** "google:maps" style keys of parts that are turned off; their fields are left out. */
  partsOff?: string[];
}

export interface ConnectApp {
  id: string;
  name: string;
  path: string;
  /** The app's parts (Google), so a turned-off part's fields can be left out. */
  parts?: string[];
}

function resolve(app: ConnectApp, sandbox: { secretKey: string; publicKey: string }, publicUrl: string, info: ConnectInfo): Omit<ConnectDto, "env"> {
  const def = CONNECT[app.id] ?? generic(app.name);
  const baseUrl = publicUrl.replace(/\/+$/, "");
  const scope: ConnectScope = { baseUrl, appUrl: `${baseUrl}${app.path}`, sandbox: { secretKey: sandbox.secretKey, publicKey: sandbox.publicKey, webhookSecrets: info.webhookSecrets, webhookTargets: info.webhookTargets } };
  const partsOn = app.parts?.filter((p) => !(info.partsOff ?? []).includes(`${app.id}:${p}`));
  const fields = def.fields
    .filter((f) => !f.part || !partsOn || partsOn.includes(f.part))
    .map<ConnectFieldDto>((f) => ({ id: f.id, ...(f.part ? { part: f.part } : {}), label: f.label, ...(f.hint ? { hint: f.hint } : {}), ...(f.env ? { env: f.env } : {}), secret: !!f.secret, changeInSetup: !!f.changeInSetup, value: f.value(scope) }));
  return {
    appId: app.id,
    appName: app.name,
    appPath: app.path,
    fields,
    tryIt: def.tryIt(scope),
    tryNote: def.tryNote ?? A,
    usesSharedUrl: !def.fields.find((f) => f.id === "address")?.env,
  };
}

/** A value as one .env line: one with line breaks (Apple's .p8 key) goes in double quotes with `\n`, which dotenv and Node's --env-file turn back into line breaks. */
const envValue = (v: string) => (v.includes("\n") ? `"${v.replace(/\n/g, "\\n")}"` : v);

/** The .env text for one app, or for several (`lookalyke env --all`). */
export function envText(connects: Array<Omit<ConnectDto, "env">>, publicUrl: string): string {
  const baseUrl = publicUrl.replace(/\/+$/, "");
  const line = (f: ConnectFieldDto) => `${f.env}=${envValue(f.value)}`;
  const envFields = (c: Omit<ConnectDto, "env">) => c.fields.filter((f) => f.env);
  if (connects.length === 1) {
    const c = connects[0]!;
    const out: string[] = [];
    if (c.usesSharedUrl) out.push(`# One address for every app. Your code adds ${c.appPath}.`, `LOOKALYKE_URL=${baseUrl}`);
    out.push(...envFields(c).map(line));
    return out.join("\n");
  }
  const out: string[] = [];
  if (connects.some((c) => c.usesSharedUrl)) out.push("# One address for every app. Your code adds each app's path.", `LOOKALYKE_URL=${baseUrl}`);
  for (const c of connects) {
    const lines = envFields(c).map(line);
    if (!lines.length) continue;
    if (out.length) out.push("");
    out.push(`# ${c.appName}${c.usesSharedUrl ? ` (your code adds ${c.appPath})` : ""}`, ...lines);
  }
  return out.join("\n");
}

/** One app's Connect values: `GET /_lookalyke/api/connect/:app`. */
export function connectFor(app: ConnectApp, sandbox: { secretKey: string; publicKey: string }, publicUrl: string, info: ConnectInfo): ConnectDto {
  const c = resolve(app, sandbox, publicUrl, info);
  return { ...c, env: envText([c], publicUrl) };
}

/** Several apps and the .env text for all of them together. */
export function connectAll(apps: ConnectApp[], sandbox: { secretKey: string; publicKey: string }, publicUrl: string, info: ConnectInfo): { apps: ConnectDto[]; env: string } {
  const all = apps.map((a) => resolve(a, sandbox, publicUrl, info));
  return { apps: all.map((c) => ({ ...c, env: envText([c], publicUrl) })), env: envText(all, publicUrl) };
}
