/** Every built-in app, in the order the Apps store lists them. Community apps are added on top (see index.ts). */
import type { AppDefinition } from "./define-app.js";
import stripe from "./apps/stripe/index.js";
import square from "./apps/square/index.js";
import paypal from "./apps/paypal/index.js";
import twilio from "./apps/twilio/index.js";
import quo from "./apps/quo/index.js";
import resend from "./apps/resend/index.js";
import mailgun from "./apps/mailgun/index.js";
import openai from "./apps/openai/index.js";
import anthropic from "./apps/anthropic/index.js";
import fal from "./apps/fal/index.js";
import google from "./apps/google/index.js";
import github from "./apps/github/index.js";
import clerk from "./apps/clerk/index.js";
import cloudflare from "./apps/cloudflare/index.js";
import vercel from "./apps/vercel/index.js";
import quickbooks from "./apps/quickbooks/index.js";
import zoho from "./apps/zoho/index.js";
import meta from "./apps/meta/index.js";
import lob from "./apps/lob/index.js";
import abc_supply from "./apps/abc-supply/index.js";
import linear from "./apps/linear/index.js";
import aws from "./apps/aws/index.js";
import slack from "./apps/slack/index.js";
import microsoft from "./apps/microsoft/index.js";
import apple from "./apps/apple/index.js";
import okta from "./apps/okta/index.js";
import mongodb_atlas from "./apps/mongodb-atlas/index.js";

export const BUILTIN_APPS: AppDefinition<any>[] = [stripe, square, paypal, twilio, quo, resend, mailgun, openai, anthropic, fal, google, github, clerk, cloudflare, vercel, quickbooks, zoho, meta, lob, abc_supply, linear, aws, slack, microsoft, apple, okta, mongodb_atlas];

/** Built-in apps the dashboard marks as community apps (they run inside Lookalyke's process; the store warns before turning one on). Apps added through `extraApps` are community apps too. */
export const COMMUNITY_APP_IDS: ReadonlySet<string> = new Set(["zoho", "meta", "lob", "linear"]);
