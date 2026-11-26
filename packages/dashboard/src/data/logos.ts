/**
 * Real logos come from Simple Icons (CC0-1.0, v16.38.1). Twilio and OpenAI
 * asked Simple Icons to remove theirs; Quo, fal, ABC Supply and Lob were never
 * in it. Those use letter badges (see catalog.ts). Trademarks stay with their
 * owners.
 */
import {
  siAnthropic,
  siClerk,
  siCloudflare,
  siGithub,
  siGmail,
  siGoogle,
  siGooglecalendar,
  siGoogledrive,
  siGooglegemini,
  siGooglemaps,
  siLinear,
  siMailgun,
  siMeta,
  siPaypal,
  siQuickbooks,
  siResend,
  siSquare,
  siStripe,
  siVercel,
  siZoho,
} from "simple-icons";

export const LOGOS: Record<string, { path: string; hex: string }> = {
  stripe: siStripe,
  resend: siResend,
  anthropic: siAnthropic,
  cloudflare: siCloudflare,
  google: siGoogle,
  quickbooks: siQuickbooks,
  github: siGithub,
  linear: siLinear,
  vercel: siVercel,
  clerk: siClerk,
  zoho: siZoho,
  meta: siMeta,
  square: siSquare,
  paypal: siPaypal,
  mailgun: siMailgun,
  gemini: siGooglegemini,
  gmail: siGmail,
  gcalendar: siGooglecalendar,
  gdrive: siGoogledrive,
  gmaps: siGooglemaps,
};
