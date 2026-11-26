/**
 * The map behind Google > Maps: a small table of seeded places, deterministic geocoding for everything else, distance
 * maths and encoded polylines. Nothing here talks to a network; every answer is a function of the question, so the same
 * address always has the same coordinates and place id.
 */
import crypto from "node:crypto";
import type { GeoHit } from "./shared.js";

export interface Poi {
  id: string;
  /** Business or landmark name; absent for a plain street address. */
  name?: string;
  street: string;
  locality: string;
  region: string;
  regionLong: string;
  country: string;
  countryLong: string;
  postal: string;
  lat: number;
  lng: number;
  types: string[];
  primaryType?: string;
  phone?: string;
  website?: string;
  rating?: number;
  ratings?: number;
  priceLevel?: number;
  /** Words people search with ("roof", "gutters") besides the name and types. */
  keywords?: string[];
  /** Weekly opening hours, "08:00-17:00" per day starting Sunday; null is closed. */
  hours?: Array<string | null>;
}

const MR = { locality: "Maple Ridge", region: "BC", regionLong: "British Columbia", country: "CA", countryLong: "Canada" };
const WEEK = [null, "08:00-17:00", "08:00-17:00", "08:00-17:00", "08:00-17:00", "08:00-17:00", "09:00-13:00"];

export const POIS: Poi[] = [
  { id: "orchard14", street: "14 Orchard Lane", postal: "V2X 3H4", lat: 49.2194, lng: -122.5984, types: ["street_address"], ...MR },
  { id: "pinecourt", name: "Pine Court Dental", street: "22340 Pine Court", postal: "V2X 2T7", lat: 49.2231, lng: -122.6012, types: ["dentist", "health", "point_of_interest", "establishment"], primaryType: "dentist", phone: "(604) 555-0142", website: "https://pinecourtdental.example", rating: 4.8, ratings: 212, hours: WEEK, keywords: ["dentist", "teeth", "dental office"], ...MR },
  { id: "harbor", name: "Harbor Street Bakery", street: "11590 Harbor Street", postal: "V2X 6C2", lat: 49.2162, lng: -122.5927, types: ["bakery", "food", "store", "point_of_interest", "establishment"], primaryType: "bakery", phone: "(604) 555-0177", website: "https://harborstreetbakery.example", rating: 4.6, ratings: 389, priceLevel: 1, hours: ["07:00-15:00", "06:30-17:00", "06:30-17:00", "06:30-17:00", "06:30-17:00", "06:30-18:00", "07:00-16:00"], keywords: ["bread", "pastry", "coffee", "cafe"], ...MR },
  { id: "mrhoa", name: "Maple Ridge HOA Clubhouse", street: "9 Clubhouse Way", postal: "V2X 7B9", lat: 49.2278, lng: -122.5891, types: ["point_of_interest", "establishment"], primaryType: "community_center", phone: "(604) 555-0108", rating: 4.2, ratings: 37, hours: WEEK, keywords: ["hoa", "homeowners", "association", "community"], ...MR },
  { id: "abc", name: "ABC Supply Haney Place", street: "11900 Haney Place", postal: "V2X 8R3", lat: 49.2208, lng: -122.6039, types: ["hardware_store", "home_goods_store", "store", "point_of_interest", "establishment"], primaryType: "hardware_store", phone: "(604) 555-0163", website: "https://abcsupply.example", rating: 4.4, ratings: 96, hours: [null, "07:00-17:00", "07:00-17:00", "07:00-17:00", "07:00-17:00", "07:00-17:00", "08:00-14:00"], keywords: ["roofing", "gutters", "building materials", "lumber", "supplies", "shingles"], ...MR },
  { id: "whonnock", name: "Whonnock Lumber Yard", street: "27450 Lougheed Highway", postal: "V4R 1K2", lat: 49.2216, lng: -122.4876, types: ["store", "point_of_interest", "establishment"], primaryType: "lumber_store", phone: "(604) 555-0119", rating: 4.5, ratings: 151, hours: WEEK, keywords: ["lumber", "wood", "plywood", "timber"], ...MR },
  { id: "googleplex", name: "Googleplex", street: "1600 Amphitheatre Parkway", locality: "Mountain View", region: "CA", regionLong: "California", country: "US", countryLong: "United States", postal: "94043", lat: 37.4224764, lng: -122.0842499, types: ["street_address"] },
];

export interface City {
  name: string;
  region: string;
  regionLong: string;
  country: string;
  countryLong: string;
  lat: number;
  lng: number;
  span: number;
}
export const CITIES: City[] = [
  { name: "Maple Ridge", region: "BC", regionLong: "British Columbia", country: "CA", countryLong: "Canada", lat: 49.2194, lng: -122.5984, span: 0.09 },
  { name: "Vancouver", region: "BC", regionLong: "British Columbia", country: "CA", countryLong: "Canada", lat: 49.2827, lng: -123.1207, span: 0.12 },
  { name: "Seattle", region: "WA", regionLong: "Washington", country: "US", countryLong: "United States", lat: 47.6062, lng: -122.3321, span: 0.12 },
  { name: "Portland", region: "OR", regionLong: "Oregon", country: "US", countryLong: "United States", lat: 45.5152, lng: -122.6784, span: 0.12 },
  { name: "Mountain View", region: "CA", regionLong: "California", country: "US", countryLong: "United States", lat: 37.3861, lng: -122.0839, span: 0.08 },
  { name: "Toronto", region: "ON", regionLong: "Ontario", country: "CA", countryLong: "Canada", lat: 43.6532, lng: -79.3832, span: 0.15 },
];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const SUFFIX: Array<[RegExp, string]> = [
  [/\bstreet\b/g, "st"],
  [/\bavenue\b/g, "ave"],
  [/\blane\b/g, "ln"],
  [/\broad\b/g, "rd"],
  [/\bdrive\b/g, "dr"],
  [/\bcourt\b/g, "ct"],
  [/\bboulevard\b/g, "blvd"],
  [/\bhighway\b/g, "hwy"],
  [/\bparkway\b/g, "pkwy"],
  [/\bplace\b/g, "pl"],
  [/\bcrescent\b/g, "cres"],
];
/** Lower-case, no punctuation, single spaces, street words in one short form: "14 Orchard Lane." and "14 orchard ln" agree. */
export function norm(s: string): string {
  let t = s.toLowerCase().replace(/[.,;#]/g, " ").replace(/[^a-z0-9\u00c0-\u024f\s-]/g, " ").replace(/\s+/g, " ").trim();
  for (const [re, rep] of SUFFIX) t = t.replace(re, rep);
  return t;
}

const sha = (s: string) => crypto.createHash("sha256").update(s).digest();
/** A repeatable number in [0, 1) for a string. */
export const unit = (seed: string, i = 0) => sha(`${seed}:${i}`).readUInt32BE(0) / 4294967296;
export const placeIdFor = (seed: string) => `ChIJ${sha(`place:${seed}`).toString("base64url").slice(0, 23)}`;

export const titleCase = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase().replace(/(^|[\s-])([a-z\u00e0-\u024f])/g, (_m, a, b) => a + b.toUpperCase()).replace(/\b(Po|Pob)\b/g, (m) => m.toUpperCase());

export const round = (n: number, d = 7) => Number(n.toFixed(d));

export function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371008.8;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearing(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
export const cardinal = (deg: number) => ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(deg / 45) % 8]!;

/* ------------------------------------------------------------------ */
/* Geocoding                                                           */
/* ------------------------------------------------------------------ */

type Cache = Record<string, GeoHit>;
const CACHE_MAX = 300;
function remember(cache: Cache, hit: GeoHit, ...keys: string[]) {
  for (const k of keys) cache[k] = hit;
  const all = Object.keys(cache);
  if (all.length > CACHE_MAX) for (const k of all.slice(0, all.length - CACHE_MAX)) delete cache[k];
}

const comp = (long: string, short: string, ...types: string[]) => ({ long_name: long, short_name: short, types });

function componentsOf(o: { number?: string; route?: string; locality?: string; region?: string; regionLong?: string; country?: string; countryLong?: string; postal?: string; subpremise?: string }) {
  const out: GeoHit["components"] = [];
  if (o.number) out.push(comp(o.number, o.number, "street_number"));
  if (o.route) out.push(comp(o.route, o.route, "route"));
  if (o.locality) out.push(comp(o.locality, o.locality, "locality", "political"));
  if (o.region) out.push(comp(o.regionLong ?? o.region, o.region, "administrative_area_level_1", "political"));
  if (o.country) out.push(comp(o.countryLong ?? o.country, o.country, "country", "political"));
  if (o.postal) out.push(comp(o.postal, o.postal, "postal_code"));
  return out;
}

export function poiHit(p: Poi): GeoHit {
  const m = /^(\d+[A-Za-z]?)\s+(.*)$/.exec(p.street);
  const formatted = `${p.street}, ${p.locality}, ${p.region} ${p.postal}, ${p.countryLong}`;
  return {
    lat: p.lat,
    lng: p.lng,
    formatted,
    placeId: placeIdFor(p.id),
    types: p.name ? p.types : ["street_address"],
    components: componentsOf({ number: m?.[1], route: m?.[2] ?? p.street, locality: p.locality, region: p.region, regionLong: p.regionLong, country: p.country, countryLong: p.countryLong, postal: p.postal }),
    locationType: "ROOFTOP",
    ...(p.name ? { name: p.name } : {}),
    poi: p.id,
  };
}

const cityHit = (c: City): GeoHit => ({
  lat: c.lat,
  lng: c.lng,
  formatted: `${c.name}, ${c.region}, ${c.countryLong}`,
  placeId: placeIdFor(`city:${c.name}`),
  types: ["locality", "political"],
  components: componentsOf({ locality: c.name, region: c.region, regionLong: c.regionLong, country: c.country, countryLong: c.countryLong }),
  locationType: "APPROXIMATE",
});

export const nearestCity = (p: { lat: number; lng: number }): City => CITIES.reduce((best, c) => (haversine(p, c) < haversine(p, best) ? c : best), CITIES[0]!);

const CA_REGIONS: Record<string, string> = { AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick", NL: "Newfoundland and Labrador", NS: "Nova Scotia", ON: "Ontario", PE: "Prince Edward Island", QC: "Quebec", SK: "Saskatchewan" };
const US_REGIONS: Record<string, string> = { AL: "Alabama", AZ: "Arizona", CA: "California", CO: "Colorado", FL: "Florida", GA: "Georgia", IL: "Illinois", MA: "Massachusetts", NY: "New York", OR: "Oregon", TX: "Texas", WA: "Washington" };

/** Does the text look like it has too little in it to be a place at all? */
export const looksEmpty = (q: string) => norm(q).replace(/\s/g, "").length < 3 || /zzzz|xyzzy|nonexistent|asdfgh/i.test(q);

function synthesize(raw: string, key: string): GeoHit {
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const first = parts[0] ?? raw.trim();
  const rest = parts.slice(1);
  const tail = rest.join(" ");
  const caPostal = /\b([A-Za-z]\d[A-Za-z])\s?(\d[A-Za-z]\d)\b/.exec(raw);
  const zip = /\b(\d{5})(?:-\d{4})?\b/.exec(tail);
  const regionToken = (/\b([A-Za-z]{2})\b/.exec(rest.slice(1).join(" ") || tail)?.[1] ?? "").toUpperCase();
  let region = "";
  let regionLong = "";
  let country = "";
  let countryLong = "";
  if (caPostal || CA_REGIONS[regionToken]) {
    country = "CA";
    countryLong = "Canada";
    region = CA_REGIONS[regionToken] ? regionToken : "";
    regionLong = CA_REGIONS[region] ?? "";
  } else if (zip || US_REGIONS[regionToken]) {
    country = "US";
    countryLong = "United States";
    region = US_REGIONS[regionToken] ? regionToken : "";
    regionLong = US_REGIONS[region] ?? "";
  } else if (/\b(canada)\b/i.test(raw)) {
    country = "CA";
    countryLong = "Canada";
  } else if (/\b(usa|united states)\b/i.test(raw)) {
    country = "US";
    countryLong = "United States";
  }
  const locality = rest[0] && !/^\d/.test(rest[0]) && !/^[A-Za-z]{2}$/.test(rest[0]) && !/^canada$|^usa$/i.test(rest[0]) ? titleCase(rest[0]) : "";
  const known = CITIES.find((c) => locality && norm(c.name) === norm(locality)) ?? (parts.length === 1 ? CITIES.find((c) => norm(c.name) === norm(first)) : undefined);
  const anchor = known ?? CITIES[0]!;
  const spread = known ? known.span : 0.1;
  const lat = round(anchor.lat + (unit(key, 1) - 0.5) * spread, 7);
  const lng = round(anchor.lng + (unit(key, 2) - 0.5) * spread * 1.5, 7);
  const num = /^(\d+[A-Za-z]?)\s+(.+)$/.exec(first);
  const postal = caPostal ? `${caPostal[1]!.toUpperCase()} ${caPostal[2]!.toUpperCase()}` : zip?.[0];
  const route = num ? titleCase(num[2]!) : titleCase(first);
  const comps = componentsOf({ number: num?.[1], route, locality: locality || undefined, region: region || undefined, regionLong, country: country || undefined, countryLong, postal });
  const formatted = [num ? `${num[1]} ${route}` : route, locality, [region, postal].filter(Boolean).join(" "), countryLong].filter(Boolean).join(", ");
  return { lat, lng, formatted, placeId: placeIdFor(`addr:${key}`), types: num ? ["street_address"] : parts.length === 1 && known ? ["locality", "political"] : ["route"], components: comps, locationType: num ? "ROOFTOP" : "APPROXIMATE" };
}

/** Find (or make up, the same way every time) the place an address or name points to. */
export function geocodeText(raw: string, cache: Cache): GeoHit | null {
  const q = norm(raw);
  if (looksEmpty(raw)) return null;
  const cached = cache[`q:${q}`];
  if (cached) return cached;
  let hit: GeoHit | undefined;
  // Seeded places: the street (with its number) or the business name appears in the question.
  const keyed = POIS.flatMap((p) => [{ p, k: norm(p.street) }, ...(p.name ? [{ p, k: norm(p.name) }] : [])]).filter((x) => q.includes(x.k)).sort((a, b) => b.k.length - a.k.length);
  if (keyed[0]) hit = poiHit(keyed[0].p);
  if (!hit) {
    const city = CITIES.find((c) => q === norm(c.name) || q === norm(`${c.name} ${c.region}`) || q === norm(`${c.name} ${c.regionLong}`) || q === norm(`${c.name} ${c.region} ${c.countryLong}`));
    if (city) hit = cityHit(city);
  }
  hit ??= synthesize(raw, q);
  remember(cache, hit, `q:${q}`, `p:${hit.placeId}`, `l:${hit.lat.toFixed(4)},${hit.lng.toFixed(4)}`);
  return hit;
}

export function hitByPlaceId(id: string, cache: Cache): GeoHit | null {
  const poi = POIS.find((p) => placeIdFor(p.id) === id);
  if (poi) return poiHit(poi);
  const city = CITIES.find((c) => placeIdFor(`city:${c.name}`) === id);
  if (city) return cityHit(city);
  return cache[`p:${id}`] ?? null;
}

/** What is at these coordinates: a seeded place within 150 m, something geocoded earlier, or a made-up address. */
export function reverseGeocode(lat: number, lng: number, cache: Cache): GeoHit {
  const near = POIS.map((p) => ({ p, d: haversine({ lat, lng }, p) })).filter((x) => x.d <= 150).sort((a, b) => a.d - b.d)[0];
  if (near) return { ...poiHit(near.p), name: undefined, types: ["street_address"], poi: near.p.id };
  const cached = cache[`l:${lat.toFixed(4)},${lng.toFixed(4)}`];
  if (cached) return { ...cached, name: undefined, types: cached.types.includes("establishment") ? ["street_address"] : cached.types };
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const city = nearestCity({ lat, lng });
  const streets = ["Orchard Lane", "Dewdney Trunk Road", "Laity Street", "Maple Crescent", "Haney Bypass", "Abernethy Way", "224 Street", "Lougheed Highway", "Harbor Street", "Pine Court"];
  const number = String(100 + Math.floor(unit(key, 1) * 9800));
  const route = streets[Math.floor(unit(key, 2) * streets.length)]!;
  const postal = city.country === "CA" ? `V${Math.floor(unit(key, 3) * 4) + 2}X ${Math.floor(unit(key, 4) * 10)}${"ABCEGHJKLMNPRSTVWXYZ"[Math.floor(unit(key, 5) * 20)]}${Math.floor(unit(key, 6) * 10)}` : String(90000 + Math.floor(unit(key, 3) * 9999));
  const hit: GeoHit = {
    lat: round(lat),
    lng: round(lng),
    formatted: `${number} ${route}, ${city.name}, ${city.region} ${postal}, ${city.countryLong}`,
    placeId: placeIdFor(`ll:${key}`),
    types: ["street_address"],
    components: componentsOf({ number, route, locality: city.name, region: city.region, regionLong: city.regionLong, country: city.country, countryLong: city.countryLong, postal }),
    locationType: "ROOFTOP",
  };
  remember(cache, hit, `l:${key}`, `p:${hit.placeId}`);
  return hit;
}

/* ------------------------------------------------------------------ */
/* Searching places                                                    */
/* ------------------------------------------------------------------ */

const STOP = new Set(["near", "in", "the", "a", "an", "of", "and", "at", "me", "nearby", "around", "for", "best", "good"]);
const haystack = (p: Poi) => norm([p.name ?? "", p.street, p.locality, p.regionLong, p.region, ...p.types.map((t) => t.replace(/_/g, " ")), ...(p.keywords ?? [])].join(" "));

/** Seeded places whose name, address, type or keywords cover every word of the question, best match first. */
export function searchPois(query: string): Poi[] {
  const words = norm(query).split(" ").filter((w) => w && !STOP.has(w));
  if (!words.length) return [];
  return POIS.filter((p) => p.name || false)
    .map((p) => ({ p, h: haystack(p) }))
    .filter(({ h }) => words.every((w) => h.includes(w) || (w.endsWith("s") && h.includes(w.slice(0, -1)))))
    .sort((a, b) => (b.p.rating ?? 0) - (a.p.rating ?? 0))
    .map((x) => x.p);
}

export const typeMatches = (p: Poi, type: string) => p.types.includes(type) || p.primaryType === type;

/* ------------------------------------------------------------------ */
/* Polylines                                                           */
/* ------------------------------------------------------------------ */

/** Google's encoded polyline algorithm, 5 decimal places. */
export function encodePolyline(points: Array<{ lat: number; lng: number }>): string {
  let out = "";
  let pLat = 0;
  let pLng = 0;
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    let s = "";
    while (n >= 0x20) {
      s += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    return s + String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e5);
    const lng = Math.round(p.lng * 1e5);
    out += enc(lat - pLat) + enc(lng - pLng);
    pLat = lat;
    pLng = lng;
  }
  return out;
}

export function decodePolyline(s: string): Array<{ lat: number; lng: number }> {
  const pts: Array<{ lat: number; lng: number }> = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let r = 0;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      r |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) {
    lat += next();
    lng += next();
    pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return pts;
}

/** A believable road between two points: a gently wandering line with the real ends, the same every time. */
export function pathBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }, seed: string): Array<{ lat: number; lng: number }> {
  const d = haversine(a, b);
  const n = Math.max(1, Math.min(60, Math.ceil(d / 250)));
  const pts = [{ lat: a.lat, lng: a.lng }];
  const dLat = b.lat - a.lat;
  const dLng = b.lng - a.lng;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const wobble = Math.sin(t * Math.PI) * 0.12;
    pts.push({ lat: a.lat + dLat * t - dLng * wobble * (unit(seed, i) - 0.5), lng: a.lng + dLng * t + dLat * wobble * (unit(seed, i + 100) - 0.5) });
  }
  pts.push({ lat: b.lat, lng: b.lng });
  return pts;
}

/* ------------------------------------------------------------------ */
/* Text for distances and times                                        */
/* ------------------------------------------------------------------ */

export const ROAD_FACTOR = 1.3;
export const SPEED_MS: Record<string, number> = { driving: 45 / 3.6, walking: 5 / 3.6, bicycling: 15 / 3.6, transit: 25 / 3.6 };

export function distanceText(meters: number, imperial: boolean): string {
  if (imperial) {
    const miles = meters / 1609.344;
    return miles < 0.1 ? `${Math.round(meters * 3.28084)} ft` : `${miles.toFixed(1)} mi`;
  }
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}
export function durationText(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `${mins} ${mins === 1 ? "min" : "mins"}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h} ${h === 1 ? "hour" : "hours"}${m ? ` ${m} ${m === 1 ? "min" : "mins"}` : ""}`;
}
