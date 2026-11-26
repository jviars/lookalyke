/**
 * Resend's records, kept in the emulator's store (so they ride along in the sandbox's snapshot).
 *
 * The plugin gives us emails, domains, API keys, audiences (= segments) and contacts. Lookalyke adds webhooks and
 * broadcasts beside them, and puts a few extra fields on the plugin's records (an email's event timeline, its
 * attachments; a contact's segments). Always ask the store for a collection when you need it: a restored snapshot
 * replaces the collection objects.
 */
import { getResendStore } from "@emulators/resend";
import type { Collection, Entity, Store } from "@emulators/core";

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  content_type: string;
  content_disposition: "attachment" | "inline";
  content_id: string | null;
  /** base64, kept only for small files so the download link works. */
  content?: string;
}

export interface MailEvent {
  /** "sent", "delivered", "bounced", ... (what `last_event` shows). */
  type: string;
  at: number;
}

export interface Mail extends Entity {
  uuid: string;
  message_id: string;
  from: string;
  to: string[];
  subject: string;
  html: string | null;
  text: string | null;
  cc: string[];
  bcc: string[];
  reply_to: string[];
  headers: Record<string, string>;
  tags: Array<{ name: string; value: string }>;
  /** sent | delivered | bounced | canceled | scheduled | failed */
  status: string;
  /** The ISO time it is set to go out, or null. */
  scheduled_at: string | null;
  /** What Resend shows as `last_event`: delivered, bounced, scheduled, canceled, opened ... */
  last_event: string;
  attachments: Attachment[];
  events: MailEvent[];
  /** When it was made or last released (ms). */
  sent_ms: number;
  broadcast_id: string | null;
  topic_id: string | null;
}

export interface Hook extends Entity {
  uuid: string;
  endpoint: string;
  events: string[];
  status: "enabled" | "disabled";
  secret: string;
}

export interface Broadcast extends Entity {
  uuid: string;
  name: string | null;
  segment_id: string;
  from: string;
  subject: string;
  reply_to: string[];
  preview_text: string | null;
  html: string | null;
  text: string | null;
  topic_id: string | null;
  /** draft | queued | sent */
  status: string;
  scheduled_at: string | null;
  sent_at: string | null;
}

export interface Key extends Entity {
  uuid: string;
  name: string;
  /** sha256 of the token, never the token itself. */
  token: string;
  permission: "full_access" | "sending_access";
  domain_id: string | null;
  last_used_at: string | null;
}

export interface Contact extends Entity {
  uuid: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  unsubscribed: boolean;
  audience_id: string | null;
  segment_ids: string[];
  properties: Record<string, { value: unknown; type: string }>;
}

export interface Domain extends Entity {
  uuid: string;
  name: string;
  status: string;
  region: string;
  records: Array<Record<string, unknown>>;
  open_tracking: boolean;
  click_tracking: boolean;
  tracking_subdomain: string | null;
  tls: string;
  capabilities: { sending: string; receiving: string };
}

export interface Segment extends Entity {
  uuid: string;
  name: string;
}

/** The plugin's collections, typed the way this app uses them. */
export function db(store: Store) {
  const rs = getResendStore(store);
  return {
    emails: rs.emails as unknown as Collection<Mail>,
    domains: rs.domains as unknown as Collection<Domain>,
    keys: rs.apiKeys as unknown as Collection<Key>,
    segments: rs.audiences as unknown as Collection<Segment>,
    contacts: rs.contacts as unknown as Collection<Contact>,
    idempotency: rs.idempotencyKeys,
    attempts: rs.sendAttempts,
    hooks: store.collection<Hook>("resend.webhooks", ["uuid"]),
    broadcasts: store.collection<Broadcast>("resend.broadcasts", ["uuid"]),
  };
}

export type Db = ReturnType<typeof db>;
