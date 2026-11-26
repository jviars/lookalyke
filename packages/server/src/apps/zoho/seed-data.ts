/**
 * The "busy spring week" books for Zoho Books: the same story as the Stripe seed in the dashboard (and the QuickBooks
 * fake), Maple Crew Landscaping, 40 clients, 12 open invoices (#1029 to #1042 less the two paid ones), and the next
 * invoice number is #1043 (Maple Ridge HOA, $1,240.00, spring cleanup).
 *
 * This is Zoho's own copy, on purpose: the QuickBooks fake is built separately, and a change to its data must not
 * change what a Zoho sandbox holds (or break the Zoho tests).
 */

export interface SeedClient {
  name: string;
  email: string;
  phone: string;
  street: string;
  city: string;
  /** For a person: first and last name (the contact person on the account). */
  person?: [first: string, last: string];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** [name, email override, person] — the first eight are the clients the dashboard's own demo data names. */
const NAMES: Array<[string, string?, [string, string]?]> = [
  ["Maple Ridge HOA", "board@mapleridge.example"],
  ["Dana Whitfield", "dana@example.com", ["Dana", "Whitfield"]],
  ["Pine Court Dental", "billing@pinecourt.example"],
  ["Harbor Street Bakery", "orders@harborstreet.example"],
  ["Redwood Plumbing", "office@redwoodplumbing.example"],
  ["Sun Valley Storage", "manager@sunvalleystorage.example"],
  ["Ortega Landscaping", "hello@ortegalandscaping.example"],
  ["K. Nakamura", "k.nakamura@example.com", ["Kenji", "Nakamura"]],
  ["Cedar Hollow Apartments"],
  ["Lakeview Elementary PTA"],
  ["Birchwood Veterinary"],
  ["Alder Street Cafe"],
  ["Foxglove Florist"],
  ["Hartley & Sons Auto"],
  ["Juniper Hill Dental"],
  ["Kestrel Yoga Studio"],
  ["Larkspur Condos"],
  ["Marigold Daycare"],
  ["Northgate Church"],
  ["Oakmont Retirement Village"],
  ["Prairie Wind Brewing"],
  ["Quarry Road Fitness"],
  ["Riverbend Dental Group"],
  ["Saffron Kitchen"],
  ["Thistle & Thorn Gifts"],
  ["Union Square Law Office"],
  ["Valley Oak Pediatrics"],
  ["Westfield Credit Union"],
  ["Yarrow Spa"],
  ["Zephyr Bike Shop"],
  ["Amberley Townhomes"],
  ["Bluebell Preschool"],
  ["Copperfield Realty"],
  ["Driftwood Inn"],
  ["Elmstead Library Friends"],
  ["Fernbrook Estates HOA"],
  ["Goldfinch Books"],
  ["Heron Point Marina"],
  ["Ivy Lane Apartments"],
  ["Jasper Motors"],
];

const STREETS = ["Orchard Lane", "Maple Avenue", "Birch Court", "Harbor Street", "Alder Way", "Willow Road", "Cedar Drive", "Foxglove Lane"];

export const SEED_CLIENTS: SeedClient[] = NAMES.map(([name, email, person], i) => ({
  name,
  email: email ?? `billing@${slug(name)}.example`,
  phone: `(555) 010-${String(4400 + i * 7).padStart(4, "0")}`,
  street: `${14 + i * 3} ${STREETS[i % STREETS.length]}`,
  city: "Maple Ridge",
  person,
}));

export interface SeedService {
  name: string;
  description: string;
  price: number;
}

export const SEED_SERVICES: SeedService[] = [
  { name: "Spring cleanup", description: "Leaf and debris removal, bed edging and first mow of the season", price: 350 },
  { name: "Mulch delivery and spread", description: "Hardwood mulch, delivered and spread to a 3 inch depth", price: 95 },
  { name: "Weekly lawn mowing", description: "Mow, trim, edge and blow off, per visit", price: 60 },
  { name: "Hedge trimming", description: "Shape and trim hedges, haul away clippings", price: 120 },
  { name: "Tree pruning", description: "Prune and shape trees up to 20 feet", price: 280 },
  { name: "Irrigation repair", description: "Diagnose and repair sprinkler heads, valves and lines", price: 150 },
  { name: "Fertilizer treatment", description: "Slow-release lawn fertilizer application", price: 85 },
  { name: "Sod installation", description: "Prepare the ground and lay sod, per square yard", price: 11 },
  { name: "Flower bed planting", description: "Seasonal annuals planted and watered in", price: 210 },
];

export interface SeedInvoice {
  number: number;
  client: string;
  amount: number;
  /** Which service the (single) line is for. */
  service: string;
  /** How many days ago it was issued. */
  daysAgo: number;
  /** Payment terms in days. */
  terms: number;
  paid?: boolean;
}

/** Invoices #1029 to #1042. Twelve are open (three of them past due); #1040 and #1042 are paid. Next up is #1043. */
export const SEED_INVOICES: SeedInvoice[] = [
  { number: 1029, client: "Cedar Hollow Apartments", amount: 1860, service: "Spring cleanup", daysAgo: 46, terms: 15 },
  { number: 1030, client: "Lakeview Elementary PTA", amount: 240, service: "Flower bed planting", daysAgo: 38, terms: 15 },
  { number: 1031, client: "Birchwood Veterinary", amount: 520, service: "Mulch delivery and spread", daysAgo: 13, terms: 15 },
  { number: 1032, client: "Alder Street Cafe", amount: 95, service: "Fertilizer treatment", daysAgo: 12, terms: 15 },
  { number: 1033, client: "Foxglove Florist", amount: 410, service: "Hedge trimming", daysAgo: 11, terms: 15 },
  { number: 1034, client: "Hartley & Sons Auto", amount: 775, service: "Tree pruning", daysAgo: 10, terms: 15 },
  { number: 1035, client: "Juniper Hill Dental", amount: 1150, service: "Sod installation", daysAgo: 9, terms: 15 },
  { number: 1036, client: "Kestrel Yoga Studio", amount: 360, service: "Spring cleanup", daysAgo: 8, terms: 15 },
  { number: 1037, client: "Sun Valley Storage", amount: 480, service: "Irrigation repair", daysAgo: 7, terms: 15 },
  { number: 1038, client: "Larkspur Condos", amount: 2400, service: "Weekly lawn mowing", daysAgo: 6, terms: 15 },
  { number: 1039, client: "Redwood Plumbing", amount: 2050, service: "Tree pruning", daysAgo: 34, terms: 15 },
  { number: 1040, client: "Harbor Street Bakery", amount: 180, service: "Flower bed planting", daysAgo: 5, terms: 15, paid: true },
  { number: 1041, client: "Pine Court Dental", amount: 690, service: "Mulch delivery and spread", daysAgo: 4, terms: 15 },
  { number: 1042, client: "Dana Whitfield", amount: 315, service: "Spring cleanup", daysAgo: 2, terms: 15, paid: true },
];

export const COMPANY = {
  name: "Maple Crew Landscaping",
  legalName: "Maple Crew Landscaping LLC",
  email: "books@maplecrew.example",
  phone: "(555) 010-0100",
  owner: "Dana Whitfield",
  website: "https://maplecrew.example",
  street: "212 Orchard Lane",
  city: "Maple Ridge",
  state: "CA",
  zip: "94588",
};
