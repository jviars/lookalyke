/**
 * Real logos come from Simple Icons (CC0-1.0, v16.38.1). Simple Icons no longer
 * carries Twilio, OpenAI, Slack, Microsoft or AWS, and Quo, fal, ABC Supply and
 * Lob were never in it: those use each company's own vector (brandLogos.ts).
 * Trademarks stay with their owners.
 */
import {
  siAnthropic,
  siApple,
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
  siMongodb,
  siOkta,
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
  apple: siApple,
  okta: siOkta,
  mongodb: siMongodb,
};
