/**
 * Starting data for Calendar, Drive and Gmail. Every sandbox starts with two test users (Dana and Alex) and nothing in
 * their accounts. The "Busy spring week" seed gives Dana what a small contractor's week looks like: an Office calendar
 * with 14 events this month, a Drive with Docs, Estimates and Photos folders and a few files, and 6 emails in the
 * inbox. Dates are relative to the moment the seed was loaded.
 */
import crypto from "node:crypto";
import { getGoogleStore, seedFromConfig } from "@emulators/google";
import type { Store } from "@emulators/core";
import type { GoogleUser } from "./shared.js";

const B32 = "0123456789abcdefghijklmnopqrstuv";
/** A stable id in Google's shapes, made from a name, so a seed always produces the same ids. */
const eventIdFor = (seed: string) => {
  const h = crypto.createHash("sha256").update(`evt:${seed}`).digest();
  return Array.from(h.subarray(0, 26), (b) => B32[b % 32]).join("");
};
const fileIdFor = (seed: string) => `1${crypto.createHash("sha256").update(`file:${seed}`).digest("base64url").slice(0, 32)}`;
const messageIdFor = (seed: string) => crypto.createHash("sha256").update(`msg:${seed}`).digest("hex").slice(0, 16);

/** Put a user in the emulator's store with the same ids the sign-in page uses. */
export function ensureStoreUser(store: Store, u: GoogleUser) {
  const gs = getGoogleStore(store);
  if (gs.users.findOneBy("email", u.email)) return;
  gs.users.insert({ uid: u.sub, email: u.email, name: u.name, given_name: u.given_name, family_name: u.family_name, picture: null, email_verified: true, locale: "en", hd: u.hd ?? null });
}

export function seedBusySpringWeek(store: Store, email: string, now: number) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  const at = (day: number, hour: number, hours = 1) => {
    const start = Date.UTC(y, mo, day, hour);
    return { start_date_time: new Date(start).toISOString(), end_date_time: new Date(start + hours * 3600_000).toISOString() };
  };
  const events: Array<[number, number, number, string, string?]> = [
    [2, 16, 1, "Crew meeting", "Yard, Maple Ridge"],
    [3, 17, 2, "Estimate: Pine Court", "Pine Court Dental, Maple Ridge"],
    [5, 16, 1, "Material pickup: ABC Supply", "ABC Supply, Haney Place"],
    [6, 18, 2, "Site visit: Maple Ridge HOA", "Maple Ridge HOA clubhouse"],
    [8, 16, 1, "Crew meeting", "Yard, Maple Ridge"],
    [9, 19, 2, "Estimate: 14 Orchard Lane", "14 Orchard Lane, Maple Ridge"],
    [11, 17, 3, "Roof repair: Harbor Street Bakery", "Harbor Street Bakery, Maple Ridge"],
    [13, 16, 1, "Invoice review with Dana"],
    [15, 16, 1, "Crew meeting", "Yard, Maple Ridge"],
    [16, 18, 2, "Final walkthrough: Pine Court Dental", "Pine Court Dental, Maple Ridge"],
    [19, 17, 1, "Call: insurance renewal"],
    [21, 19, 2, "Estimate: Maple Ridge HOA fence", "Maple Ridge HOA clubhouse"],
    [23, 16, 1, "Crew meeting", "Yard, Maple Ridge"],
    [26, 18, 4, "Gutter install: 14 Orchard Lane", "14 Orchard Lane, Maple Ridge"],
  ];
  const doc = "Docs";
  const folders = [
    { name: "Docs", id: fileIdFor("Docs") },
    { name: "Estimates", id: fileIdFor("Estimates") },
    { name: "Photos", id: fileIdFor("Photos") },
  ];
  const parent = (n: string) => folders.find((f) => f.name === n)!.id;
  const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();

  seedFromConfig(store, "", {
    calendars: [{ id: email, user_email: email, summary: "Office", primary: true, time_zone: "America/Vancouver" }],
    calendar_events: events.map(([day, hour, len, summary, location]) => ({
      id: eventIdFor(`${email}:${day}:${summary}`),
      user_email: email,
      calendar_id: email,
      summary,
      location,
      ...at(day, hour, len),
    })),
    drive_items: [
      ...folders.map((f) => ({ id: f.id, user_email: email, name: f.name, mime_type: "application/vnd.google-apps.folder", parent_ids: ["root"] })),
      { id: fileIdFor("Crew handbook.pdf"), user_email: email, name: "Crew handbook.pdf", mime_type: "application/pdf", parent_ids: [parent(doc)], data: "%PDF-1.4\nCrew handbook: start at 7:00, hard hats on, text the office when you leave a site.\n" },
      { id: fileIdFor("Pricing sheet"), user_email: email, name: "Pricing sheet", mime_type: "application/vnd.google-apps.spreadsheet", parent_ids: [parent(doc)], data: "Service,Unit,Price\nGutter cleaning,per home,180\nRoof repair,per hour,95\n" },
      { id: fileIdFor("Insurance certificate.pdf"), user_email: email, name: "Insurance certificate.pdf", mime_type: "application/pdf", parent_ids: [parent(doc)], data: "%PDF-1.4\nCertificate of insurance, valid through December 31.\n" },
      { id: fileIdFor("Estimate - Pine Court.pdf"), user_email: email, name: "Estimate - Pine Court.pdf", mime_type: "application/pdf", parent_ids: [parent("Estimates")], data: "%PDF-1.4\nEstimate for Pine Court Dental: replace 120 ft of gutter, $3,860.00.\n" },
      { id: fileIdFor("Estimate - 14 Orchard Lane.pdf"), user_email: email, name: "Estimate - 14 Orchard Lane.pdf", mime_type: "application/pdf", parent_ids: [parent("Estimates")], data: "%PDF-1.4\nEstimate for 14 Orchard Lane: roof repair and gutter install, $5,420.00.\n" },
      { id: fileIdFor("Orchard Lane - roof.jpg"), user_email: email, name: "Orchard Lane - roof.jpg", mime_type: "image/jpeg", parent_ids: [parent("Photos")], data: "\u00ff\u00d8\u00ff\u00e0 fake photo of the roof at 14 Orchard Lane" },
    ],
    messages: [
      { id: messageIdFor("invoice-1043"), thread_id: messageIdFor("t-invoice-1043"), user_email: email, from: "Maple Ridge HOA <billing@mapleridgehoa.example>", to: email, subject: "Invoice 1043", body_text: "Hi Dana,\n\nInvoice 1043 for the spring gutter cleaning is attached. The total is $1,240.00 and it is due in 14 days.\n\nThank you,\nMaple Ridge HOA", label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"], date: hoursAgo(3) },
      { id: messageIdFor("estimate-orchard"), thread_id: messageIdFor("t-estimate-orchard"), user_email: email, from: "Priya Nair <priya.nair@example.com>", to: email, subject: "Estimate request: 14 Orchard Lane", body_text: "Hello,\n\nCould you come out and look at our roof and gutters at 14 Orchard Lane? Weekday mornings work best.\n\nPriya", label_ids: ["INBOX", "UNREAD", "CATEGORY_PERSONAL"], date: hoursAgo(9) },
      { id: messageIdFor("pine-court"), thread_id: messageIdFor("t-pine-court"), user_email: email, from: "Pine Court Dental <office@pinecourtdental.example>", to: email, subject: "Re: Pine Court Dental, schedule", body_text: "Thursday afternoon works for the walkthrough. Please use the side entrance, the front lot is being repaved.", label_ids: ["INBOX", "CATEGORY_PERSONAL"], date: hoursAgo(26) },
      { id: messageIdFor("abc-supply"), thread_id: messageIdFor("t-abc-supply"), user_email: email, from: "ABC Supply <orders@abcsupply.example>", to: email, subject: "Your ABC Supply order has shipped", body_text: "Order 88231 (gutter, 120 ft; downspouts, 6) shipped and arrives tomorrow before noon.", label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"], date: hoursAgo(31) },
      { id: messageIdFor("crew-schedule"), thread_id: messageIdFor("t-crew-schedule"), user_email: email, from: "Alex Morgan <alex@example.com>", to: email, subject: "Crew schedule for next week", body_text: "Dana, I put the crew on Orchard Lane Monday and Tuesday. Pine Court is Wednesday if the materials show up.", label_ids: ["INBOX", "CATEGORY_PERSONAL"], date: hoursAgo(50) },
      { id: messageIdFor("harbor-deposit"), thread_id: messageIdFor("t-harbor-deposit"), user_email: email, from: "Harbor Street Bakery <hello@harborstreetbakery.example>", to: email, subject: "Receipt: Harbor Street Bakery deposit", body_text: "We received your deposit of $600.00 for the roof repair. Thanks!", label_ids: ["INBOX", "CATEGORY_UPDATES"], date: hoursAgo(74) },
    ],
  });
}
