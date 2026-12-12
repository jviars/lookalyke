import { appleKeyId, appleP8, appleServicesId, appleTeamId, atlasClientId, atlasOrgId, awsAccountId, cognitoClientId, cognitoIdentityPoolId, cognitoPoolId, DISCORD_GUILD_ID, discordApplicationId, discordPublicKey, discordWebhookUrl, F, googleClientId, microsoftClientId, microsoftTenantId, oktaClientId, quickbooksRealm, slackClientId, slackWebhookUrl, twilioSid } from "./connect";
import type { AppDef, Category } from "./types";

/**
 * The catalog the handoff designed: 22 apps, 21 here because Gemini is now a part of Google. Stripe, Square, PayPal, Twilio,
 * Quo, Resend, Mailgun, OpenAI, Anthropic, fal, Google (with Gemini, Maps,
 * Calendar, Drive, Gmail and sign-in as parts), GitHub, Clerk, Cloudflare, Vercel, QuickBooks, Zoho Books, Meta,
 * Lob, ABC Supply, Linear.
 */

/** Thin-spaced middle dot used between short facts in sans-serif text. */
export const DOT = "\u2009·\u2009";

export const CATEGORIES: Category[] = [
  "Payments",
  "Texting and calls",
  "Email",
  "AI",
  "Sign-in",
  "Domains and hosting",
  "Storage and data",
  "Accounting",
  "Social",
  "Print and mail",
  "Suppliers",
  "Work tools",
];

export const CATALOG: AppDef[] = [
  {
    id: "stripe",
    name: "Stripe",
    category: "Payments",
    summary: "Customers, invoices, saved cards, refunds, payouts and Connect transfers. Sends signed webhooks.",
    logo: { kind: "svg", id: "stripe" },
    popular: true,
    path: "/stripe",
    docs: "https://docs.stripe.com/api",
    connect: {
      fields: [
        F.address("Your app sends Stripe calls here"),
        F.secretKey("Secret key", "STRIPE_SECRET_KEY"),
        F.publicKey("Publishable key", "STRIPE_PUBLISHABLE_KEY"),
        F.signing("stripe", "STRIPE_WEBHOOK_SECRET"),
        F.webhooks("stripe"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/customers \\\n  -u ${s.sandbox.secretKey}:`,
      tryNote: "Run this from where your app runs. A list of customers back means the address and key work.",
    },
  },
  {
    id: "square",
    name: "Square",
    category: "Payments",
    summary: "Payments, customers and catalog items.",
    logo: { kind: "icon", icon: "square" },
    path: "/square",
    docs: "https://developer.squareup.com/reference/square",
    connect: {
      fields: [
        F.address("Your app sends Square calls here"),
        F.secretKey("Access token", "SQUARE_ACCESS_TOKEN"),
        F.signing("square", "SQUARE_WEBHOOK_SIGNATURE_KEY", "Webhook signature key"),
        F.webhooks("square"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v2/locations \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "paypal",
    name: "PayPal",
    category: "Payments",
    summary: "Orders, captures and refunds.",
    logo: { kind: "svg", id: "paypal" },
    path: "/paypal",
    docs: "https://developer.paypal.com/api/rest",
    connect: {
      fields: [
        F.address("Your app sends PayPal calls here"),
        F.publicKey("Client ID", "PAYPAL_CLIENT_ID", "Safe in the browser"),
        F.secretKey("Client secret", "PAYPAL_CLIENT_SECRET"),
        F.webhooks("paypal"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/oauth2/token \\\n  -u ${s.sandbox.publicKey}:${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials`,
    },
  },
  {
    id: "twilio",
    name: "Twilio",
    category: "Texting and calls",
    summary: "Texts, calls and sign-in codes, with delivery updates.",
    logo: { kind: "svg", id: "twilio" },
    path: "/twilio",
    panel: "phone",
    docs: "https://www.twilio.com/docs/messaging/api/message-resource",
    number: { e164: "+15550100199", display: "+1 (555) 010-0199" },
    connect: {
      fields: [
        F.address("Your app sends Twilio calls here"),
        F.text("sid", "Account SID", { env: "TWILIO_ACCOUNT_SID", hint: "Starts with AC, as Twilio's code expects", value: twilioSid }),
        F.secretKey("Auth token", "TWILIO_AUTH_TOKEN"),
        F.text("from", "From number", { env: "TWILIO_PHONE_NUMBER", hint: "Your app texts from this number", value: () => "+15550100199" }),
        F.webhooks("twilio", "Status callback", "Delivery updates go here"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/2010-04-01/Accounts/${twilioSid(s)}/Messages.json \\\n  -u ${twilioSid(s)}:${s.sandbox.secretKey}`,
      tryNote: "Run this from where your app runs. A list of messages back means the address and token work.",
    },
  },
  {
    id: "quo",
    name: "Quo",
    category: "Texting and calls",
    summary: "Business texting. Hold the customer's phone and reply as them.",
    logo: { kind: "svg", id: "quo" },
    path: "/quo",
    panel: "phone",
    docs: "https://www.quo.com/docs/mdx/api-reference/introduction",
    number: { e164: "+15550100100", display: "(555) 010-0100" },
    connect: {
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
  },
  {
    id: "resend",
    name: "Resend",
    category: "Email",
    summary: "Sending, batches, bounces and webhooks. Every email lands in a test inbox.",
    logo: { kind: "icon", icon: "resend" },
    popular: true,
    path: "/resend",
    panel: "inbox",
    docs: "https://resend.com/docs/api-reference/introduction",
    connect: {
      fields: [
        F.address("Your app sends Resend calls here"),
        F.secretKey("API key", "RESEND_API_KEY"),
        F.text("from", "Sending address", { env: "RESEND_FROM_EMAIL", hint: "Any address works here", value: () => "hello@maplecrew.example" }),
        F.signing("resend", "RESEND_WEBHOOK_SECRET"),
        F.webhooks("resend"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/domains \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "mailgun",
    name: "Mailgun",
    category: "Email",
    summary: "Sending, routes and delivery events.",
    logo: { kind: "svg", id: "mailgun" },
    path: "/mailgun",
    panel: "inbox",
    docs: "https://documentation.mailgun.com/docs/mailgun/get-started",
    connect: {
      fields: [
        F.address("Your app sends Mailgun calls here"),
        F.secretKey("API key", "MAILGUN_API_KEY"),
        F.signing("mailgun", "MAILGUN_WEBHOOK_SIGNING_KEY", "Webhook signing key"),
        F.webhooks("mailgun"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v3/domains \\\n  -u api:${s.sandbox.secretKey}`,
    },
  },
  {
    id: "openai",
    name: "OpenAI",
    category: "AI",
    summary: "Responses, chat, images and ChatGPT sign-in, with scripted replies.",
    logo: { kind: "svg", id: "openai" },
    path: "/openai",
    docs: "https://developers.openai.com/api/reference/overview",
    connect: {
      fields: [
        F.address("Your app's OpenAI base address", { env: "OPENAI_BASE_URL", suffix: "/v1" }),
        F.secretKey("API key", "OPENAI_API_KEY"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/models \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
      tryNote: "Run this from where your app runs. A list of models back means the address and key work.",
    },
  },
  {
    id: "anthropic",
    name: "Anthropic",
    category: "AI",
    summary: "Messages, streaming and tool use, with scripted replies.",
    logo: { kind: "icon", icon: "anthropic" },
    path: "/anthropic",
    docs: "https://platform.claude.com/docs/en/api/messages",
    connect: {
      fields: [
        F.address("Your app's Anthropic base address", { env: "ANTHROPIC_BASE_URL" }),
        F.secretKey("API key", "ANTHROPIC_API_KEY", "Sent as: Authorization: Bearer \u2026 (the older x-api-key header works too)"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/models \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}" \\\n  -H "anthropic-version: 2026-10-21"`,
      tryNote: "Run this from where your app runs. A list of models back means the address and key work.",
    },
  },
  {
    id: "fal",
    name: "fal",
    category: "AI",
    summary: "Image models, like tracing roofs on photos, with price lookups.",
    logo: { kind: "svg", id: "fal" },
    path: "/fal",
    docs: "https://fal.ai/docs/documentation",
    connect: {
      fields: [
        F.address("Your app sends fal calls here"),
        F.secretKey("API key", "FAL_KEY", "Sent as: Authorization: Key \u2026"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/models \\\n  -H "Authorization: Key ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "google",
    name: "Google",
    category: "Sign-in",
    summary: "Sign-in, Calendar, Drive, Gmail, Gemini and Maps. One account for every test.",
    logo: { kind: "svg", id: "google" },
    popular: true,
    path: "/google",
    parts: [
      { id: "signin", name: "Sign-in", summary: "Sign in with Google: consent, tokens and the user's profile.", logo: { kind: "svg", id: "google" }, path: "/o/oauth2" },
      { id: "calendar", name: "Calendar", summary: "Calendars and events, free and busy.", logo: { kind: "svg", id: "gcalendar" }, path: "/calendar/v3" },
      { id: "drive", name: "Drive", summary: "Files and folders, uploads and downloads.", logo: { kind: "svg", id: "gdrive" }, path: "/drive/v3" },
      { id: "gmail", name: "Gmail", summary: "Messages, threads, labels and drafts.", logo: { kind: "svg", id: "gmail" }, path: "/gmail/v1" },
      { id: "gemini", name: "Gemini", summary: "Text and image generation, with scripted replies.", logo: { kind: "svg", id: "gemini" }, path: "/v1beta" },
      { id: "maps", name: "Maps", summary: "Geocoding, places and directions.", logo: { kind: "svg", id: "gmaps" }, path: "/maps/api" },
    ],
    docs: "https://developers.google.com/identity/protocols/oauth2",
    connect: {
      fields: [
        F.address("Sign-in, Calendar, Drive, Gmail, Gemini and Maps calls go here", { env: "GOOGLE_API_BASE" }),
        F.text("client-id", "Client ID", { env: "GOOGLE_CLIENT_ID", hint: "Safe in the browser", value: googleClientId, part: "signin" }),
        F.secretKey("Client secret", "GOOGLE_CLIENT_SECRET", "Server only", "signin"),
        F.webhooks("google", "Sign-in redirect", "Register this address", "signin"),
        F.secretKey("Gemini API key", "GEMINI_API_KEY", "Sent as the x-goog-api-key header", "gemini"),
        F.secretKey("Maps API key", "GOOGLE_MAPS_API_KEY", "Sent as ?key=", "maps"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/calendar/v3/users/me/calendarList \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
      tryNote: "Run this from where your app runs. A list of calendars back means the address and key work.",
    },
  },
  {
    id: "github",
    name: "GitHub",
    category: "Sign-in",
    summary: "Sign-in, repos, issues and webhooks.",
    logo: { kind: "icon", icon: "github" },
    path: "/github",
    docs: "https://docs.github.com/en/rest",
    connect: {
      fields: [
        F.address("Your app sends GitHub calls here", { env: "GITHUB_API_URL" }),
        F.secretKey("Access token", "GITHUB_TOKEN"),
        F.signing("github", "GITHUB_WEBHOOK_SECRET"),
        F.webhooks("github"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/user \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "clerk",
    name: "Clerk",
    category: "Sign-in",
    summary: "Users, sessions and organizations.",
    logo: { kind: "icon", icon: "clerk", color: "#6C47FF" },
    path: "/clerk",
    docs: "https://clerk.com/docs",
    connect: {
      fields: [
        F.address("Your app sends Clerk calls here", { env: "CLERK_API_URL" }),
        F.secretKey("Secret key", "CLERK_SECRET_KEY"),
        F.signing("clerk", "CLERK_WEBHOOK_SIGNING_SECRET"),
        F.webhooks("clerk"),
      ],
      tryIt: (s) => `curl "${s.appUrl}/v1/users?limit=1" \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "Domains and hosting",
    summary: "Zones and DNS records.",
    logo: { kind: "icon", icon: "cloudflare", color: "#F38020" },
    path: "/cloudflare",
    docs: "https://developers.cloudflare.com/api/",
    connect: {
      fields: [
        F.address("Your app sends Cloudflare calls here"),
        F.secretKey("API token", "CLOUDFLARE_API_TOKEN"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/client/v4/zones \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
      tryNote: "Run this from where your app runs. A list of zones back means the address and token work.",
    },
  },
  {
    id: "vercel",
    name: "Vercel",
    category: "Domains and hosting",
    summary: "Projects, deployments and domains.",
    logo: { kind: "icon", icon: "vercel" },
    path: "/vercel",
    docs: "https://vercel.com/docs/rest-api",
    connect: {
      fields: [
        F.address("Your app sends Vercel calls here", { env: "VERCEL_API_URL" }),
        F.secretKey("Access token", "VERCEL_TOKEN"),
        F.signing("vercel", "VERCEL_WEBHOOK_SECRET"),
        F.webhooks("vercel"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v10/projects \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "quickbooks",
    name: "QuickBooks",
    category: "Accounting",
    summary: "Customers, invoices and payments.",
    logo: { kind: "icon", icon: "quickbooks", color: "#2CA01C" },
    path: "/quickbooks",
    docs: "https://developer.intuit.com/app/developer/qbo/docs/api/accounting/most-commonly-used/account",
    connect: {
      fields: [
        F.address("Your app sends QuickBooks calls here"),
        F.text("client-id", "Client ID", { env: "QUICKBOOKS_CLIENT_ID", hint: "Safe in the browser", value: (s) => s.sandbox.publicKey }),
        F.secretKey("Client secret", "QUICKBOOKS_CLIENT_SECRET"),
        F.text("realm", "Company ID", { env: "QUICKBOOKS_REALM_ID", hint: "The fake company", value: quickbooksRealm }),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v3/company/${quickbooksRealm(s)}/companyinfo/${quickbooksRealm(s)} \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "zoho",
    name: "Zoho Books",
    category: "Accounting",
    summary: "Contacts, invoices and payments.",
    logo: { kind: "svg", id: "zoho" },
    path: "/zoho",
    connect: {
      fields: [
        F.address("Your app's Zoho accounts address", { env: "ZOHO_ACCOUNTS_URL" }),
        F.secretKey("Client secret", "ZOHO_CLIENT_SECRET"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/books/v3/organizations \\\n  -H "Authorization: Zoho-oauthtoken ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "meta",
    name: "Meta",
    category: "Social",
    summary: "Facebook and Instagram pages and posts.",
    logo: { kind: "icon", icon: "meta", color: "#0467DF" },
    path: "/meta",
    docs: "https://developers.facebook.com/docs/graph-api",
    connect: {
      fields: [
        F.address("Your app's Graph API address", { env: "META_GRAPH_URL" }),
        F.secretKey("Access token", "META_ACCESS_TOKEN"),
        F.webhooks("meta"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v27.0/me \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "lob",
    name: "Lob",
    category: "Print and mail",
    summary: "Postcards and letters, with tracking events.",
    logo: { kind: "svg", id: "lob" },
    path: "/lob",
    docs: "https://docs.lob.com/",
    connect: {
      fields: [
        F.address("Your app sends Lob calls here"),
        F.secretKey("API key", "LOB_API_KEY"),
        F.webhooks("lob"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/v1/addresses \\\n  -u ${s.sandbox.secretKey}:`,
    },
  },
  {
    id: "abc-supply",
    name: "ABC Supply",
    category: "Suppliers",
    summary: "Product lookups, prices, orders and order-update webhooks.",
    logo: { kind: "svg", id: "abc-supply" },
    path: "/abc-supply",
    connect: {
      fields: [
        F.address("Your app sends ABC Supply calls here"),
        F.text("client-id", "Client ID", { env: "ABC_SUPPLY_CLIENT_ID", hint: "Any value works for client credentials; the sign-in page needs this one", value: (s) => s.sandbox.publicKey }), F.secretKey("Client secret", "ABC_SUPPLY_CLIENT_SECRET"),
        F.signing("abc-supply", "ABC_SUPPLY_WEBHOOK_SECRET", "Webhook Authorization header"),
        F.webhooks("abc-supply"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/api/product/v1/items/RF-30-CHAR \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
    },
  },
  {
    id: "linear",
    name: "Linear",
    category: "Work tools",
    summary: "Issues, projects and webhooks.",
    logo: { kind: "icon", icon: "linear" },
    path: "/linear",
    docs: "https://linear.app/developers",
    connect: {
      fields: [
        F.address("Your app sends Linear calls here", { env: "LINEAR_API_URL" }),
        F.secretKey("API key", "LINEAR_API_KEY"),
        F.signing("linear", "LINEAR_WEBHOOK_SECRET"),
        F.webhooks("linear"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/graphql \\\n  -H "Authorization: ${s.sandbox.secretKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"query":"{ viewer { id } }"}'`,
    },
  },
  {
    id: "aws",
    name: "AWS",
    category: "Storage and data",
    summary: "S3, SQS, STS, IAM, KMS and Cognito, with real Signature V4 checks.",
    logo: { kind: "svg", id: "aws" },
    path: "/aws",
    docs: "https://docs.aws.amazon.com/",
    connect: {
      fields: [
        F.address("One address for every AWS SDK client; S3 also needs forcePathStyle: true", { env: "AWS_ENDPOINT_URL" }),
        F.text("access-key-id", "Access key ID", { env: "AWS_ACCESS_KEY_ID", hint: "The sandbox's public key; it travels with every request", value: (s) => s.sandbox.publicKey }),
        F.secretKey("Secret access key", "AWS_SECRET_ACCESS_KEY", "Signs requests; it is never sent"),
        F.text("region", "Region", { env: "AWS_REGION", hint: "Any region is accepted; ARNs say us-east-1", value: () => "us-east-1" }),
        F.text("account", "Account ID", { env: "AWS_ACCOUNT_ID", value: awsAccountId }),
        F.text("user-pool", "Cognito user pool ID", { env: "COGNITO_USER_POOL_ID", value: cognitoPoolId }),
        F.text("app-client", "Cognito app client ID", { env: "COGNITO_CLIENT_ID", hint: "Safe in the browser", value: cognitoClientId }),
        F.text("identity-pool", "Cognito identity pool ID", { env: "COGNITO_IDENTITY_POOL_ID", value: cognitoIdentityPoolId }),
        F.text("issuer", "Cognito issuer", { env: "COGNITO_ISSUER", hint: "Verify Cognito tokens against this, not cognito-idp.<region>.amazonaws.com", value: (s) => `${s.appUrl}/cognito-idp/${cognitoPoolId(s)}` }),
      ],
      tryIt: (s) => `curl --aws-sigv4 "aws:amz:us-east-1:s3" \\\n  --user "${s.sandbox.publicKey}:${s.sandbox.secretKey}" \\\n  ${s.appUrl}/`,
      tryNote: "Run this from where your app runs. curl signs the request itself with --aws-sigv4, so the secret key never leaves your machine. A list of buckets back means the address and keys work.",
    },
  },
  {
    id: "slack",
    name: "Slack",
    category: "Work tools",
    summary: "Messages, channels, files, events and app installs.",
    logo: { kind: "svg", id: "slack" },
    path: "/slack",
    docs: "https://docs.slack.dev/",
    connect: {
      fields: [
        F.address("Your app sends Slack calls here (slackApiUrl)", { env: "SLACK_API_URL", suffix: "/api/" }),
        F.secretKey("Bot token", "SLACK_BOT_TOKEN"),
        F.signing("slack", "SLACK_SIGNING_SECRET", "Signing secret"),
        F.text("client-id", "Client ID", { env: "SLACK_CLIENT_ID", hint: "Safe in the browser", value: slackClientId }),
        F.text("client-secret", "Client secret", { env: "SLACK_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
        F.text("incoming-webhook", "Incoming webhook URL", { env: "SLACK_WEBHOOK_URL", hint: "A secret: posts to #jobs as the app", secret: true, value: slackWebhookUrl }),
        F.webhooks("slack", "Webhooks go to", "Your app's Request URL: events, button clicks, modals, slash commands"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/api/auth.test \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
      tryNote: 'Run this from where your app runs. "ok": true back means the address and bot token work.',
    },
  },
  {
    id: "microsoft",
    name: "Microsoft",
    category: "Sign-in",
    summary: "Sign in with Microsoft (Entra ID) for any tenant, with Graph's /me and /users.",
    logo: { kind: "svg", id: "microsoft" },
    path: "/microsoft",
    docs: "https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow",
    connect: {
      fields: [
        F.address("Authority host: add /<tenant id>, or /common", { env: "AZURE_AUTHORITY_HOST" }),
        F.text("client-id", "Client ID", { env: "AZURE_CLIENT_ID", hint: "Application (client) ID; safe in the browser", value: microsoftClientId }),
        F.text("client-secret", "Client secret", { env: "AZURE_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
        F.text("tenant", "Tenant ID", { env: "AZURE_TENANT_ID", hint: "Directory (tenant) ID; or common, organizations, consumers", value: microsoftTenantId }),
        F.text("issuer", "Issuer", { env: "AUTH_MICROSOFT_ENTRA_ID_ISSUER", hint: "For OpenID Connect libraries", value: (s) => `${s.appUrl}/${microsoftTenantId(s)}/v2.0` }),
        F.text("graph", "Graph address", { env: "MICROSOFT_GRAPH_URL", hint: "A Graph client's base: <this>/me", value: (s) => `${s.appUrl}/v1.0` }),
      ],
      tryIt: (s) => `curl ${s.appUrl}/${microsoftTenantId(s)}/oauth2/v2.0/token \\\n  -d client_id=${microsoftClientId(s)} \\\n  -d client_secret=${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials \\\n  -d scope=https://graph.microsoft.com/.default`,
      tryNote: "Run this from where your app runs. An access token back means the address and client secret work.",
    },
  },
  {
    id: "apple",
    name: "Apple",
    category: "Sign-in",
    summary: "Sign in with Apple: ES256 client secrets, Hide My Email and account-change notifications.",
    logo: { kind: "icon", icon: "apple" },
    path: "/apple",
    docs: "https://developer.apple.com/documentation/signinwithapplerestapi",
    connect: {
      fields: [
        F.address("Issuer; /auth/authorize, /auth/token and /auth/keys are under it", { env: "APPLE_ISSUER" }),
        F.text("services-id", "Services ID", { env: "APPLE_CLIENT_ID", hint: "Your client_id; safe in the browser", value: appleServicesId }),
        F.text("team-id", "Team ID", { env: "APPLE_TEAM_ID", value: appleTeamId }),
        F.text("key-id", "Key ID", { env: "APPLE_KEY_ID", value: appleKeyId }),
        F.text("p8", "Private key (.p8)", { env: "APPLE_PRIVATE_KEY", hint: "Sign your client_secret with this (ES256); server only", secret: true, value: appleP8 }),
        F.webhooks("apple", "Notifications go to", "Server-to-server notifications"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/.well-known/openid-configuration`,
      tryNote: "Run this from where your app runs. The discovery document back means the address works. The .p8 key is checked the first time your app exchanges a code, with a client_secret it signs.",
    },
  },
  {
    id: "okta",
    name: "Okta",
    category: "Sign-in",
    summary: "People, groups and apps, Sign in with Okta, service-app tokens and event hooks.",
    logo: { kind: "svg", id: "okta" },
    path: "/okta",
    docs: "https://developer.okta.com/docs/api/",
    connect: {
      fields: [
        F.address("Your app's Okta org URL (the Okta SDK's orgUrl)", { env: "OKTA_ORG_URL" }),
        F.secretKey("API token", "OKTA_API_TOKEN", "Sent as Authorization: SSWS <token>; server only"),
        F.text("issuer", "Issuer", { env: "OKTA_ISSUER", hint: "Sign in with Okta: the default authorization server", value: (s) => `${s.appUrl}/oauth2/default` }),
        F.text("client-id", "Client ID", { env: "OKTA_CLIENT_ID", hint: "The Maple Ridge Jobs app; safe in the browser", value: oktaClientId }),
        F.text("client-secret", "Client secret", { env: "OKTA_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
        F.signing("okta", "OKTA_EVENT_HOOK_SECRET", "Event hook Authorization header"),
        F.webhooks("okta", "Event hooks go to"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/api/v1/users \\\n  -H "Authorization: SSWS ${s.sandbox.secretKey}"`,
      tryNote: "Run this from where your app runs. A list of the org's people back means the address and token work.",
    },
  },
  {
    id: "mongodb-atlas",
    name: "MongoDB Atlas",
    category: "Storage and data",
    summary: "Projects, clusters and database users through the Atlas Administration API, plus the retired Data API.",
    logo: { kind: "icon", icon: "mongodb", color: "#00ED64" },
    path: "/mongodb-atlas",
    docs: "https://www.mongodb.com/docs/atlas/api/",
    connect: {
      fields: [
        F.address("Atlas Administration API base; send Accept: application/vnd.atlas.2024-08-05+json", { env: "MONGODB_ATLAS_BASE_URL" }),
        F.text("public", "API public key", { env: "MONGODB_ATLAS_PUBLIC_KEY", hint: "The Digest username", value: (s) => s.sandbox.publicKey }),
        F.secretKey("API private key", "MONGODB_ATLAS_PRIVATE_KEY", "The Digest password; server only"),
        F.text("sa-client-id", "Service account client ID", { env: "MONGODB_ATLAS_CLIENT_ID", hint: "Atlas's recommended way to sign in", value: atlasClientId }),
        F.text("sa-client-secret", "Service account client secret", { env: "MONGODB_ATLAS_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
        F.text("org", "Organization ID", { env: "MONGODB_ATLAS_ORG_ID", value: atlasOrgId }),
        F.text("data-api-key", "Data API key", { env: "MONGODB_DATA_API_KEY", hint: "Only for the retired Data API (api-key header)", secret: true, value: (s) => s.sandbox.secretKey }),
        F.signing("mongodb-atlas", "MONGODB_ATLAS_WEBHOOK_SECRET", "Alert webhook secret"),
        F.webhooks("mongodb-atlas", "Alerts go to"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/api/oauth/token \\\n  -u ${atlasClientId(s)}:${s.sandbox.secretKey} \\\n  -d grant_type=client_credentials`,
      tryNote: 'Run this from where your app runs. An access token back means the address and service account work. With API keys instead: curl --digest -u <public key>:<private key> -H "Accept: application/vnd.atlas.2024-08-05+json" <address>/api/atlas/v2/groups',
    },
  },
  {
    id: "discord",
    name: "Discord",
    category: "Social",
    summary: "Bots: messages, slash commands, buttons and modals over HTTP, webhooks and OAuth2.",
    logo: { kind: "icon", icon: "discord", color: "#5865F2" },
    path: "/discord",
    docs: "https://discord.com/developers/docs",
    connect: {
      fields: [
        F.address("@discordjs/rest's api option; it adds /v10", { env: "DISCORD_API_URL", suffix: "/api" }),
        F.text("application-id", "Application ID", { env: "DISCORD_APPLICATION_ID", hint: "Also the client ID; safe in the browser", value: discordApplicationId }),
        F.secretKey("Bot token", "DISCORD_BOT_TOKEN", "Sent as: Authorization: Bot \u2026"),
        F.text("public-key", "Public key", { env: "DISCORD_PUBLIC_KEY", hint: "Checks the Ed25519 signature on interactions", value: discordPublicKey }),
        F.text("client-secret", "Client secret", { env: "DISCORD_CLIENT_SECRET", hint: "Server only", secret: true, value: (s) => s.sandbox.secretKey }),
        F.text("guild-id", "Server ID", { env: "DISCORD_GUILD_ID", hint: "Maple Ridge Roofing, where the bot is", value: () => DISCORD_GUILD_ID }),
        F.text("incoming-webhook", "Incoming webhook URL", { env: "DISCORD_WEBHOOK_URL", hint: "A secret: posts to #jobs as \u201cJob board\u201d", secret: true, value: discordWebhookUrl }),
        F.webhooks("discord", "Interactions Endpoint URL", "Slash commands, button clicks and modals are sent here"),
      ],
      tryIt: (s) => `curl ${s.appUrl}/api/v10/users/@me \\\n  -H "Authorization: Bot ${s.sandbox.secretKey}"`,
      tryNote: "Run this from where your app runs. The bot's user back means the address and bot token work.",
    },
  },
];

export const APP_BY_ID: Record<string, AppDef> = Object.fromEntries(CATALOG.map((a) => [a.id, a]));

const BUILT_IN = CATALOG.length;

/** What the server says about an app added in code through `extraApps` (bootstrap's `appsKnown`, `community: true`). */
export interface AddedApp {
  id: string;
  name: string;
  path: string;
  category?: string;
  summary?: string;
  panel?: "phone" | "inbox";
}

/**
 * Apps added in code through `extraApps` are not in this file: the server names them. Each joins CATALOG and
 * APP_BY_ID after the built-in ones, so it gets the same card, sidebar entry and service page, with its initials for
 * a logo and the Connect fields the server's connect.ts gives an app with no declaration of its own (its address
 * and the secret key). Called with the whole list each time the server is asked, before the store changes.
 */
export function setAddedApps(added: AddedApp[]) {
  for (const a of CATALOG.splice(BUILT_IN)) delete APP_BY_ID[a.id];
  for (const a of added) {
    if (APP_BY_ID[a.id]) continue;
    const app: AppDef = {
      id: a.id,
      name: a.name,
      category: (a.category || "Work tools") as Category,
      summary: a.summary || "Added in code.",
      logo: { kind: "letters", text: initials(a.name) },
      path: a.path,
      panel: a.panel,
      connect: {
        fields: [F.address(`Your app sends ${a.name} calls here`), F.secretKey("API key", `${a.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`)],
        tryIt: (s) => `curl ${s.appUrl} \\\n  -H "Authorization: Bearer ${s.sandbox.secretKey}"`,
      },
    };
    CATALOG.push(app);
    APP_BY_ID[a.id] = app;
  }
}

/** "Acme Tickets" -> "AT", "Billing" -> "B". */
const initials = (name: string) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "?";

/** Apps that are turned on in a fresh copy: the ten in the handoff's sidebar, in sidebar order. */
export const DEFAULT_ON: string[] = [
  "stripe",
  "twilio",
  "quo",
  "resend",
  "openai",
  "anthropic",
  "cloudflare",
  "fal",
  "abc-supply",
  "google",
];
