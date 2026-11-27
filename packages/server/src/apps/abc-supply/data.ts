/**
 * ABC Supply's catalogue and branches, as constant data: a small roofing range (shingles, underlayment, ice and water
 * shield, drip edge, ridge cap, nails, vents, flashing and so on) and six branches around Springfield, Ohio. Brands,
 * addresses and phone numbers are made up (555-01xx numbers); prices and stock are plausible, not real.
 */
import crypto from "node:crypto";

export interface UomDef {
  code: string;
  description: string;
  /** How many of the item's base unit one of these is: a Square of shingles is 3 bundles; a Square of a 10-square roll is 0.1 roll. */
  per: number;
}

export interface Item {
  itemNumber: string;
  description: string;
  family: string;
  manufacturer: string;
  color: string | null;
  /** The unit prices are quoted in by default. */
  baseUom: string;
  uoms: UomDef[];
  /** List price per base unit, in dollars. */
  price: number;
  /** Units in stock at the main branch (Springfield). */
  stock: number;
  /** Branches that don't carry it. */
  notStockedAt?: string[];
  /** Branches that carry it but have none right now. */
  outAt?: string[];
}

export interface Branch {
  number: string;
  name: string;
  line1: string;
  city: string;
  state: string;
  postalCode: string;
  /** Ten digits, as ABC lists a branch's phones. */
  phone: string;
  /** Opening and closing time on weekdays and on Saturday (null: closed), 24-hour "07:00". */
  weekdays: [open: string, close: string];
  saturday: [open: string, close: string] | null;
  manager: [first: string, last: string];
  latitude: number;
  longitude: number;
  /** Prices at this branch are the list price times this. */
  priceFactor: number;
  /** Stock here is the main branch's times about this. */
  stockFactor: number;
}

// ABC's unit codes where its docs show them: "BD" Bundle, "SQ" Square, "CT" Cartons, "EA". RL, BX and PLT are this fake's guesses.
const BDL = { code: "BD", description: "Bundle", per: 1 };
const sq = (per: number): UomDef => ({ code: "SQ", description: "Square", per });
const pallet = (per: number): UomDef => ({ code: "PLT", description: "Pallet", per });
const ROLL = (per = 1): UomDef => ({ code: "RL", description: "Roll", per });
const EA = { code: "EA", description: "Each", per: 1 };
const BX = { code: "BX", description: "Box", per: 1 };
const CTN = (per: number): UomDef => ({ code: "CT", description: "Carton", per });

export const MAKER = "Ridgeline Roofing Products";

export const ITEMS: Item[] = [
  { itemNumber: "RF-30-CHAR", description: "Architectural shingles, 30-year, Charcoal", family: "Shingles", manufacturer: MAKER, color: "Charcoal", baseUom: "BD", uoms: [BDL, sq(3), pallet(42)], price: 38.5, stock: 240 },
  { itemNumber: "RF-30-WTHW", description: "Architectural shingles, 30-year, Weathered Wood", family: "Shingles", manufacturer: MAKER, color: "Weathered Wood", baseUom: "BD", uoms: [BDL, sq(3), pallet(42)], price: 38.5, stock: 186 },
  { itemNumber: "RF-30-BARK", description: "Architectural shingles, 30-year, Barkwood", family: "Shingles", manufacturer: MAKER, color: "Barkwood", baseUom: "BD", uoms: [BDL, sq(3), pallet(42)], price: 38.5, stock: 64, outAt: ["1160"] },
  { itemNumber: "RF-25-WTHW", description: "3-tab shingles, 25-year, Weathered Wood", family: "Shingles", manufacturer: MAKER, color: "Weathered Wood", baseUom: "BD", uoms: [BDL, sq(3), pallet(48)], price: 29.75, stock: 120 },
  { itemNumber: "RF-25-CHAR", description: "3-tab shingles, 25-year, Charcoal", family: "Shingles", manufacturer: MAKER, color: "Charcoal", baseUom: "BD", uoms: [BDL, sq(3), pallet(48)], price: 29.75, stock: 96 },
  { itemNumber: "RF-50-SLATE", description: "Designer shingles, 50-year, Slate", family: "Shingles", manufacturer: MAKER, color: "Slate", baseUom: "BD", uoms: [BDL, sq(3), pallet(36)], price: 62, stock: 40, notStockedAt: ["1160"] },
  { itemNumber: "RF-UL-SYN", description: "Synthetic roofing underlayment, 10-square roll", family: "Underlayment", manufacturer: MAKER, color: null, baseUom: "RL", uoms: [ROLL(), sq(0.1)], price: 96, stock: 60 },
  { itemNumber: "RF-UL-FELT30", description: "#30 felt underlayment, 4-square roll", family: "Underlayment", manufacturer: MAKER, color: null, baseUom: "RL", uoms: [ROLL(), sq(0.25)], price: 24.95, stock: 150 },
  { itemNumber: "RF-IW-36", description: "Ice and water shield, 36 in x 66 ft (2-square roll)", family: "Underlayment", manufacturer: MAKER, color: null, baseUom: "RL", uoms: [ROLL(), sq(0.5)], price: 89, stock: 48 },
  { itemNumber: "RF-IW-HT", description: "High-temperature ice and water shield, 36 in x 66 ft", family: "Underlayment", manufacturer: MAKER, color: null, baseUom: "RL", uoms: [ROLL(), sq(0.5)], price: 109, stock: 22, outAt: ["1130"] },
  { itemNumber: "RF-DE-WHT", description: "Drip edge, 2 in x 10 ft, White", family: "Drip Edge", manufacturer: MAKER, color: "White", baseUom: "EA", uoms: [EA, CTN(50)], price: 4.25, stock: 900 },
  { itemNumber: "RF-DE-BRN", description: "Drip edge, 2 in x 10 ft, Brown", family: "Drip Edge", manufacturer: MAKER, color: "Brown", baseUom: "EA", uoms: [EA, CTN(50)], price: 4.25, stock: 640 },
  { itemNumber: "RF-RC-GRY", description: "Ridge cap shingles, Gray, 33 lf per bundle", family: "Hip and Ridge", manufacturer: MAKER, color: "Gray", baseUom: "BD", uoms: [BDL, pallet(30)], price: 46.5, stock: 84 },
  { itemNumber: "RF-RC-CHAR", description: "Ridge cap shingles, Charcoal, 33 lf per bundle", family: "Hip and Ridge", manufacturer: MAKER, color: "Charcoal", baseUom: "BD", uoms: [BDL, pallet(30)], price: 46.5, stock: 110 },
  { itemNumber: "RF-ST-STRT", description: "Starter strip shingles, 120 lf per bundle", family: "Starter", manufacturer: MAKER, color: null, baseUom: "BD", uoms: [BDL, pallet(32)], price: 32, stock: 130 },
  { itemNumber: "RF-NL-RFG125", description: "Coil roofing nails, 1-1/4 in, electro-galvanized, 7,200 ct box", family: "Fasteners", manufacturer: MAKER, color: null, baseUom: "BX", uoms: [BX], price: 52, stock: 75 },
  { itemNumber: "RF-NL-CAP1", description: "Plastic cap nails, 1 in, 3,000 ct box", family: "Fasteners", manufacturer: MAKER, color: null, baseUom: "BX", uoms: [BX], price: 29, stock: 58 },
  { itemNumber: "RF-VT-RIDGE", description: "Ridge vent, 4 ft section, Black", family: "Ventilation", manufacturer: MAKER, color: "Black", baseUom: "EA", uoms: [EA, CTN(12)], price: 11.5, stock: 320 },
  { itemNumber: "RF-VT-BOX8", description: "Box vent, 8 in, Black", family: "Ventilation", manufacturer: MAKER, color: "Black", baseUom: "EA", uoms: [EA], price: 14.75, stock: 90 },
  { itemNumber: "RF-VT-TURB", description: "Turbine vent, 12 in, Galvanized", family: "Ventilation", manufacturer: MAKER, color: "Galvanized", baseUom: "EA", uoms: [EA], price: 39, stock: 26, notStockedAt: ["1160"] },
  { itemNumber: "RF-PB-3", description: "Pipe boot flashing, 1.5 to 3 in, Gray", family: "Flashing", manufacturer: MAKER, color: "Gray", baseUom: "EA", uoms: [EA], price: 9.8, stock: 210 },
  { itemNumber: "RF-FL-STEP", description: "Step flashing, 4 x 4 x 8 in, Galvanized", family: "Flashing", manufacturer: MAKER, color: "Galvanized", baseUom: "EA", uoms: [EA, { code: "BD", description: "Bundle", per: 100 }], price: 0.95, stock: 3400 },
  { itemNumber: "RF-CE-10", description: "Roof cement, 10.1 oz tube", family: "Sealants", manufacturer: MAKER, color: "Black", baseUom: "EA", uoms: [EA, CTN(12)], price: 6.75, stock: 400 },
  { itemNumber: "RF-SK-CLR", description: "Roof sealant caulk, Clear, 10.1 oz tube", family: "Sealants", manufacturer: MAKER, color: "Clear", baseUom: "EA", uoms: [EA, CTN(12)], price: 7.25, stock: 260 },
  { itemNumber: "RF-OSB-716", description: "OSB roof sheathing, 7/16 in x 4 ft x 8 ft", family: "Decking", manufacturer: MAKER, color: null, baseUom: "EA", uoms: [EA, pallet(80)], price: 21.5, stock: 520 },
  { itemNumber: "RF-GU-5K-WHT", description: "Aluminum K-style gutter, 5 in x 10 ft, White", family: "Gutters", manufacturer: MAKER, color: "White", baseUom: "EA", uoms: [EA], price: 8.95, stock: 380 },
];

export const FAMILIES = [...new Set(ITEMS.map((i) => i.family))];

export const BRANCHES: Branch[] = [
  { number: "1124", name: "Springfield", line1: "2150 Industrial Dr", city: "Springfield", state: "OH", postalCode: "45505", phone: "9375550124", weekdays: ["06:30", "16:30"], saturday: ["07:00", "11:00"], manager: ["Renee", "Halvorsen"], latitude: 39.9008, longitude: -83.8083, priceFactor: 1, stockFactor: 1 },
  { number: "1130", name: "Dayton", line1: "880 Gateway Blvd", city: "Dayton", state: "OH", postalCode: "45414", phone: "9375550130", weekdays: ["06:30", "16:30"], saturday: ["07:00", "11:00"], manager: ["Curtis", "Abernathy"], latitude: 39.8312, longitude: -84.2051, priceFactor: 1.02, stockFactor: 1.4 },
  { number: "1137", name: "Columbus West", line1: "3300 Trabue Rd", city: "Columbus", state: "OH", postalCode: "43228", phone: "6145550137", weekdays: ["06:00", "17:00"], saturday: ["07:00", "12:00"], manager: ["Imani", "Okafor"], latitude: 39.9942, longitude: -83.1432, priceFactor: 1.03, stockFactor: 1.8 },
  { number: "1141", name: "Columbus East", line1: "1750 Brice Rd", city: "Reynoldsburg", state: "OH", postalCode: "43068", phone: "6145550141", weekdays: ["06:00", "17:00"], saturday: ["07:00", "12:00"], manager: ["Walt", "Pruitt"], latitude: 39.9576, longitude: -82.8126, priceFactor: 1.03, stockFactor: 1.5 },
  { number: "1152", name: "Cincinnati", line1: "700 Redbank Rd", city: "Cincinnati", state: "OH", postalCode: "45227", phone: "5135550152", weekdays: ["06:00", "17:00"], saturday: ["07:00", "12:00"], manager: ["Lucia", "Brandt"], latitude: 39.1523, longitude: -84.4108, priceFactor: 1.04, stockFactor: 2.1 },
  { number: "1160", name: "Lima", line1: "505 Industrial Park Ave", city: "Lima", state: "OH", postalCode: "45804", phone: "4195550160", weekdays: ["07:00", "16:30"], saturday: null, manager: ["Gene", "Whitlock"], latitude: 40.7293, longitude: -84.1052, priceFactor: 0.99, stockFactor: 0.6 },
];

/** "ABC Supply - Springfield, OH": how ABC names a branch (the name with its city and state). */
export const branchName = (b: Branch) => `ABC Supply - ${b.name}, ${b.state}`;
/** "(937) 555-0124", for the dashboard. */
export const phoneShown = (b: Branch) => `(${b.phone.slice(0, 3)}) ${b.phone.slice(3, 6)}-${b.phone.slice(6)}`;

export const MAIN_BRANCH = BRANCHES[0]!;

export const findItem = (itemNumber: string): Item | undefined => {
  const want = itemNumber.trim().toUpperCase();
  return ITEMS.find((i) => i.itemNumber === want);
};
export const findBranch = (number: string): Branch | undefined => BRANCHES.find((b) => b.number === number.trim());

const round2 = (n: number) => Math.round(n * 100) / 100;
const hashInt = (s: string) => parseInt(crypto.createHash("sha256").update(s).digest("hex").slice(0, 8), 16);

/** Units of the base unit on the shelf at a branch. Null when the branch doesn't carry the item. */
export function stockAt(item: Item, branch: Branch): number | null {
  if (item.notStockedAt?.includes(branch.number)) return null;
  if (item.outAt?.includes(branch.number)) return 0;
  const jitter = branch.number === MAIN_BRANCH.number ? 1 : 0.85 + (hashInt(`${item.itemNumber}:${branch.number}`) % 31) / 100;
  return Math.max(2, Math.round(item.stock * branch.stockFactor * jitter));
}

/** Can it be bought at this branch today? (ABC's API says where an item is available, never how many there are.) */
export const availableAt = (item: Item, branch: Branch) => (stockAt(item, branch) ?? 0) > 0;

/** The price of ONE of `uom` at a branch: list price x the branch's factor x any price change, times how many base units that is. */
export function priceFor(item: Item, branch: Branch, uom: string, index = 1): number | null {
  const u = item.uoms.find((x) => x.code === uom.toUpperCase());
  if (!u) return null;
  return round2(item.price * branch.priceFactor * index * u.per);
}

/** "Bundle" for "BD": what a unit code is called on this item. */
export const uomName = (item: Item | undefined, code: string) => item?.uoms.find((u) => u.code === code.toUpperCase())?.description ?? code;

export const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Miles between two points on the map (great-circle). */
export function milesBetween(lat1: number, long1: number, lat2: number, long2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(long2 - long1) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(a));
}

/** Every branch with how far it is from a point, nearest first. */
export function nearest(lat: number, long: number): Array<{ branch: Branch; miles: number }> {
  return BRANCHES.map((branch) => ({ branch, miles: milesBetween(lat, long, branch.latitude, branch.longitude) })).sort((a, b) => a.miles - b.miles);
}
