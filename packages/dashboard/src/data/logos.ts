/**
 * Single-shape logos come from Simple Icons (CC0-1.0, v16.38.1). Everything else is in brandLogos.ts, taken from each
 * company's own site: services Simple Icons does not carry (Twilio, OpenAI, Slack, Microsoft, AWS, Quo, fal,
 * ABC Supply, Lob), ones whose logo has changed since (Stripe, Mailgun, Okta, Zoho Books), and ones with more than one
 * colour (Google and its parts, PayPal). Trademarks stay with their owners.
 */
import {
  siAnthropic,
  siApple,
  siClerk,
  siCloudflare,
  siDiscord,
  siGithub,
  siLinear,
  siMeta,
  siMongodb,
  siQuickbooks,
  siResend,
  siSquare,
  siVercel,
} from "simple-icons";

export const LOGOS: Record<string, { path: string; hex: string }> = {
  resend: siResend,
  anthropic: siAnthropic,
  cloudflare: siCloudflare,
  quickbooks: siQuickbooks,
  github: siGithub,
  linear: siLinear,
  vercel: siVercel,
  clerk: siClerk,
  meta: siMeta,
  square: siSquare,
  apple: siApple,
  mongodb: siMongodb,
  discord: siDiscord,
};
