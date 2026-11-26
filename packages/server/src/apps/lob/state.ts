/** What the Lob fake keeps for a sandbox. Plain JSON only: it is saved after every request. */

export interface AddressRec {
  id: string;
  description: string | null;
  name: string | null;
  company: string | null;
  phone: string | null;
  email: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  zip: string;
  /** Full upper-case name, the way Lob shows it: "UNITED STATES". */
  country: string;
  metadata: Record<string, string>;
  /** The name (or company, or street) as it was typed: Lob stores it upper-case, Activity wants "Maple Ridge HOA". */
  label: string;
  createdAt: number;
  modifiedAt: number;
  /** Made on the spot from an inline `to` or `from`: kept out of the address book, shown with `deleted: true` like Lob does. */
  inline: boolean;
  /** Deleted on purpose (DELETE /v1/addresses/:id). */
  deleted: boolean;
}

export interface TrackingRec {
  id: string;
  /** "In Transit", "In Local Area", "Processed for Delivery", "Delivered" */
  name: string;
  /** The ZIP the scan happened in. */
  location: string | null;
  time: number;
  createdAt: number;
}

export interface MailRec {
  kind: "postcard" | "letter";
  id: string;
  createdAt: number;
  modifiedAt: number;
  description: string | null;
  metadata: Record<string, string>;
  toId: string;
  fromId: string | null;
  /** Postcards: 4x6, 6x9 or 6x11. */
  size: string;
  /** What the artwork was (HTML, a link, or a template id), cut short: the fake does not render it. */
  front: string | null;
  back: string | null;
  /** Letters: the one file. */
  file: string | null;
  color: boolean;
  doubleSided: boolean;
  addressPlacement: string;
  extraService: string | null;
  returnEnvelope: boolean;
  mailType: string;
  mergeVariables: Record<string, unknown> | null;
  sendDate: number;
  useType: string | null;
  deleted: boolean;
  events: TrackingRec[];
}

export interface IdemRec {
  kind: "postcard" | "letter";
  id: string;
  at: number;
}

export interface LobState {
  addresses: AddressRec[];
  mail: MailRec[];
  /** Idempotency keys already used, per kind. They expire after 24 hours. */
  idem: Record<string, IdemRec>;
}

export const freshState = (): LobState => ({ addresses: [], mail: [], idem: {} });

/** The four scans a mailpiece gets on its way, in the order USPS makes them, and the webhook each one sends. */
export const STEPS: Array<{ event: string; name: string; enabledForTest: boolean }> = [
  { event: "in_transit", name: "In Transit", enabledForTest: false },
  { event: "in_local_area", name: "In Local Area", enabledForTest: false },
  { event: "processed_for_delivery", name: "Processed for Delivery", enabledForTest: false },
  { event: "delivered", name: "Delivered", enabledForTest: true },
];

export const POSTCARD_SIZES = ["4x6", "6x9", "6x11"];
export const MAIL_TYPES = ["usps_first_class", "usps_standard"];

export const COUNTRIES: Record<string, string> = {
  US: "UNITED STATES",
  CA: "CANADA",
  MX: "MEXICO",
  GB: "UNITED KINGDOM",
  AU: "AUSTRALIA",
  DE: "GERMANY",
  FR: "FRANCE",
  ES: "SPAIN",
  IT: "ITALY",
  NL: "NETHERLANDS",
  IE: "IRELAND",
  NZ: "NEW ZEALAND",
};

/** "Ohio" -> "OH". Lob takes the two letters or the full name. */
export const US_STATES: Record<string, string> = {
  ALABAMA: "AL", ALASKA: "AK", ARIZONA: "AZ", ARKANSAS: "AR", CALIFORNIA: "CA", COLORADO: "CO", CONNECTICUT: "CT", DELAWARE: "DE",
  "DISTRICT OF COLUMBIA": "DC", FLORIDA: "FL", GEORGIA: "GA", HAWAII: "HI", IDAHO: "ID", ILLINOIS: "IL", INDIANA: "IN", IOWA: "IA",
  KANSAS: "KS", KENTUCKY: "KY", LOUISIANA: "LA", MAINE: "ME", MARYLAND: "MD", MASSACHUSETTS: "MA", MICHIGAN: "MI", MINNESOTA: "MN",
  MISSISSIPPI: "MS", MISSOURI: "MO", MONTANA: "MT", NEBRASKA: "NE", NEVADA: "NV", "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ",
  "NEW MEXICO": "NM", "NEW YORK": "NY", "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", OHIO: "OH", OKLAHOMA: "OK", OREGON: "OR",
  PENNSYLVANIA: "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD", TENNESSEE: "TN", TEXAS: "TX", UTAH: "UT",
  VERMONT: "VT", VIRGINIA: "VA", WASHINGTON: "WA", "WEST VIRGINIA": "WV", WISCONSIN: "WI", WYOMING: "WY", "PUERTO RICO": "PR",
  GUAM: "GU", "VIRGIN ISLANDS": "VI", "AMERICAN SAMOA": "AS", "NORTHERN MARIANA ISLANDS": "MP",
};
const STATE_CODES = new Set(Object.values(US_STATES));
export const stateCodeOf = (raw: string): string | null => {
  const up = raw.trim().toUpperCase();
  return STATE_CODES.has(up) ? up : (US_STATES[up] ?? null);
};
