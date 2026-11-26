/**
 * Google > Maps, written for Lookalyke (no emulate): deterministic answers, so the same address always has the same
 * coordinates and place id and a route's length and time come from the coordinates.
 *
 *   Geocoding       GET /maps/api/geocode/json (address=, latlng=, place_id=)
 *   Places (legacy) GET /maps/api/place/{findplacefromtext,textsearch,nearbysearch,details,autocomplete}/json
 *   Places (New)    POST /v1/places:searchText, :searchNearby, :autocomplete; GET /v1/places/{id}   (X-Goog-FieldMask)
 *   Directions      GET /maps/api/directions/json; Routes: POST /directions/v2:computeRoutes
 *   Distance Matrix GET /maps/api/distancematrix/json; POST /distancematrix/v2:computeRouteMatrix
 *
 * Distances are the straight line times 1.3 (a road factor); driving is 45 km/h, walking 5, cycling 15. Legacy
 * services answer HTTP 200 with a `status` (and `error_message`); the newer ones use Google's error shape.
 * Seeded places are in Maple Ridge, BC; any other address gets coordinates made from a hash of its text.
 */
import { json, lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { applyFields, cloudErr, parseFields, plural, curly, type GeoHit, type GoogleState } from "./shared.js";
import { CITIES, POIS, ROAD_FACTOR, SPEED_MS, bearing, cardinal, decodePolyline, distanceText, durationText, encodePolyline, geocodeText, haversine, hitByPlaceId, looksEmpty, norm, pathBetween, placeIdFor, poiHit, reverseGeocode, round, searchPois, typeMatches, unit, type Poi } from "./maps-data.js";

const cache = (c: FakeContext) => lkOf<GoogleState>(c).state.geocodeCache;
const q = (c: FakeContext, name: string) => c.req.query(name) as string | undefined;

/* ------------------------------------------------------------------ */
/* Locations                                                           */
/* ------------------------------------------------------------------ */

const LL = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
export const parseLatLng = (s: string | undefined) => {
  const m = s ? LL.exec(s) : null;
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
};

/** "lat,lng", "place_id:ID" or an address, resolved to a place. */
function resolve(spec: string, c: GeoCache): GeoHit | null {
  const t = spec.trim();
  if (t.startsWith("place_id:")) return hitByPlaceId(t.slice(9), c);
  const ll = parseLatLng(t);
  if (ll) return reverseGeocode(ll.lat, ll.lng, c);
  return geocodeText(t, c);
}
type GeoCache = Record<string, GeoHit>;

const poiOf = (h: GeoHit): Poi | undefined => (h.poi ? POIS.find((p) => p.id === h.poi) : undefined);
const nameOf = (h: GeoHit) => h.name ?? h.formatted.split(",")[0]!;
const loc = (h: { lat: number; lng: number }) => ({ lat: round(h.lat), lng: round(h.lng) });
const viewportFor = (h: GeoHit) => {
  const d = h.locationType === "APPROXIMATE" ? 0.05 : 0.0012;
  return { northeast: { lat: round(h.lat + d), lng: round(h.lng + d) }, southwest: { lat: round(h.lat - d), lng: round(h.lng - d) } };
};
/** "14 Orchard Lane, Maple Ridge": the street and the town, for Activity. */
const shortOf = (h: GeoHit) => h.formatted.split(",").slice(0, 2).map((s) => s.trim()).join(", ");

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const clock12 = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
/** Is a place open at this moment? Opening hours are kept in Pacific time (UTC-8, no daylight saving, to stay repeatable). */
function openNow(p: Poi | undefined, now: number): boolean | undefined {
  if (!p?.hours) return undefined;
  const t = new Date(now - 8 * 3600_000);
  const h = p.hours[t.getUTCDay()];
  if (!h) return false;
  const [o, cl] = h.split("-") as [string, string];
  const mins = t.getUTCHours() * 60 + t.getUTCMinutes();
  const toM = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  return mins >= toM(o) && mins < toM(cl);
}

/* ------------------------------------------------------------------ */
/* Legacy shapes                                                       */
/* ------------------------------------------------------------------ */

const legacyOk = (body: Record<string, unknown>) => json({ ...body, status: "OK" });
const legacy = (status: string, message: string, extra: Record<string, unknown> = {}) => json({ ...extra, status, ...(message ? { error_message: message } : {}) });

function geocodeResult(h: GeoHit) {
  return { address_components: h.components, formatted_address: h.formatted, geometry: { location: loc(h), location_type: h.locationType, viewport: viewportFor(h) }, place_id: h.placeId, types: h.types };
}

function placeSummary(h: GeoHit, now: number, vicinity = false) {
  const p = poiOf(h);
  const open = openNow(p, now);
  return {
    business_status: "OPERATIONAL",
    ...(vicinity ? { vicinity: h.formatted.split(",").slice(0, 2).join(",").trim() } : { formatted_address: h.formatted }),
    geometry: { location: loc(h), viewport: viewportFor(h) },
    name: nameOf(h),
    ...(open !== undefined ? { opening_hours: { open_now: open } } : {}),
    place_id: h.placeId,
    ...(p?.priceLevel !== undefined ? { price_level: p.priceLevel } : {}),
    ...(p?.rating ? { rating: p.rating, user_ratings_total: p.ratings } : {}),
    reference: h.placeId,
    types: h.types,
  };
}

function placeDetails(h: GeoHit, now: number) {
  const p = poiOf(h);
  const open = openNow(p, now);
  const ordered = p?.hours ? [1, 2, 3, 4, 5, 6, 0].map((d) => ({ d, h: p.hours![d] })) : [];
  return {
    address_components: h.components,
    business_status: "OPERATIONAL",
    formatted_address: h.formatted,
    ...(p?.phone ? { formatted_phone_number: p.phone, international_phone_number: `+1 ${p.phone.replace(/[()]/g, "").replace(" ", " ")}` } : {}),
    geometry: { location: loc(h), viewport: viewportFor(h) },
    name: nameOf(h),
    ...(p?.hours ? { opening_hours: { open_now: open, periods: p.hours.flatMap((x, d) => (x ? [{ open: { day: d, time: x.slice(0, 5).replace(":", "") }, close: { day: d, time: x.slice(6).replace(":", "") } }] : [])), weekday_text: ordered.map((o) => `${WEEKDAYS[o.d]}: ${o.h ? `${clock12(o.h.slice(0, 5))} \u2013 ${clock12(o.h.slice(6))}` : "Closed"}`) } } : {}),
    place_id: h.placeId,
    ...(p?.priceLevel !== undefined ? { price_level: p.priceLevel } : {}),
    ...(p?.rating ? { rating: p.rating, user_ratings_total: p.ratings } : {}),
    reference: h.placeId,
    types: h.types,
    url: `https://maps.google.com/?cid=${BigInt(`0x${Buffer.from(h.placeId).toString("hex").slice(0, 15)}`)}`,
    utc_offset: -480,
    vicinity: h.formatted.split(",").slice(0, 2).join(",").trim(),
    ...(p?.website ? { website: p.website } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Directions                                                          */
/* ------------------------------------------------------------------ */

interface Step {
  meters: number;
  seconds: number;
  start: { lat: number; lng: number };
  end: { lat: number; lng: number };
  path: Array<{ lat: number; lng: number }>;
  street: string;
  turn: "left" | "right" | "straight" | "depart";
  heading: string;
  last: boolean;
}
interface Leg {
  start: GeoHit;
  end: GeoHit;
  meters: number;
  seconds: number;
  steps: Step[];
  path: Array<{ lat: number; lng: number }>;
}

const STREETS = ["Orchard Lane", "Dewdney Trunk Road", "Lougheed Highway", "Haney Bypass", "Maple Crescent", "Harbor Street", "Pine Court", "Laity Street", "224 Street", "Abernethy Way"];

function lengthOf(path: Array<{ lat: number; lng: number }>) {
  let t = 0;
  for (let i = 1; i < path.length; i++) t += haversine(path[i - 1]!, path[i]!);
  return t;
}
function slice(path: Array<{ lat: number; lng: number }>, f0: number, f1: number) {
  const total = lengthOf(path) || 1;
  const out: Array<{ lat: number; lng: number }> = [];
  let acc = 0;
  const at = (a: { lat: number; lng: number }, b: { lat: number; lng: number }, t: number) => ({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t });
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    const seg = haversine(a, b);
    const s0 = acc / total;
    const s1 = (acc + seg) / total;
    if (s1 >= f0 && s0 <= f1 && seg > 0) {
      const from = Math.max(f0, s0);
      const to = Math.min(f1, s1);
      if (!out.length) out.push(at(a, b, (from - s0) / (s1 - s0)));
      out.push(at(a, b, (to - s0) / (s1 - s0)));
    }
    acc += seg;
  }
  return out.length >= 2 ? out : [path[0]!, path[path.length - 1]!];
}

function planLeg(start: GeoHit, end: GeoHit, mode: string): Leg {
  const seed = `${start.placeId}>${end.placeId}`;
  const path = pathBetween(start, end, seed);
  const meters = Math.max(1, Math.round(haversine(start, end) * ROAD_FACTOR));
  const speed = SPEED_MS[mode] ?? SPEED_MS.driving!;
  const seconds = Math.max(1, Math.round(meters / speed));
  const k = Math.max(2, Math.min(8, Math.round(meters / 1200) + 2));
  const weights = Array.from({ length: k }, (_, i) => 0.6 + unit(seed, 200 + i));
  const sum = weights.reduce((a, b) => a + b, 0);
  const steps: Step[] = [];
  let used = 0;
  let usedSec = 0;
  let f = 0;
  let prevStreet = "";
  for (let i = 0; i < k; i++) {
    const frac = weights[i]! / sum;
    const last = i === k - 1;
    const m = last ? meters - used : Math.round(meters * frac);
    const s = last ? seconds - usedSec : Math.round(seconds * frac);
    const sub = slice(path, f, last ? 1 : f + frac);
    let street = STREETS[Math.floor(unit(seed, 300 + i) * STREETS.length)]!;
    if (street === prevStreet) street = STREETS[(STREETS.indexOf(street) + 1) % STREETS.length]!;
    prevStreet = street;
    const turn: Step["turn"] = i === 0 ? "depart" : unit(seed, 400 + i) < 0.4 ? "left" : unit(seed, 400 + i) < 0.8 ? "right" : "straight";
    steps.push({ meters: m, seconds: s, start: sub[0]!, end: sub[sub.length - 1]!, path: sub, street, turn, heading: cardinal(bearing(sub[0]!, sub[sub.length - 1]!)), last });
    used += m;
    usedSec += s;
    f += frac;
  }
  return { start, end, meters, seconds, steps, path };
}

const MODES: Record<string, string> = { driving: "DRIVING", walking: "WALKING", bicycling: "BICYCLING", transit: "TRANSIT" };
const VERB: Record<string, string> = { driving: "drive", walking: "walk", bicycling: "ride", transit: "trip" };

const miles = (m: number) => (m / 1609.344).toFixed(1);
const minutesText = (sec: number) => {
  const mins = Math.max(1, Math.round(sec / 60));
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ""}`;
};
export const planSentence = (meters: number, seconds: number, mode: string) => `Planned a ${miles(meters)} mile ${VERB[mode] ?? "drive"} in ${minutesText(seconds)}`;

const stepHtml = (s: Step, first: boolean) => {
  const dest = s.last ? `<div style="font-size:0.9em">Destination will be on the ${unit(s.street, 9) < 0.5 ? "left" : "right"}</div>` : "";
  if (first) return `Head <b>${s.heading}</b> on <b>${s.street}</b>${dest}`;
  if (s.turn === "straight") return `Continue onto <b>${s.street}</b>${dest}`;
  return `Turn <b>${s.turn}</b> onto <b>${s.street}</b>${dest}`;
};

function legacyRoute(legs: Leg[], imperial: boolean, mode: string, departure: boolean, summary: string, factor = 1) {
  const all = legs.flatMap((l) => l.path);
  const lats = all.map((p) => p.lat);
  const lngs = all.map((p) => p.lng);
  return {
    bounds: { northeast: { lat: round(Math.max(...lats)), lng: round(Math.max(...lngs)) }, southwest: { lat: round(Math.min(...lats)), lng: round(Math.min(...lngs)) } },
    copyrights: "Map data from Lookalyke's fake maps",
    legs: legs.map((l) => {
      const meters = Math.round(l.meters * factor);
      const seconds = Math.round(l.seconds * factor);
      return {
        distance: { text: distanceText(meters, imperial), value: meters },
        duration: { text: durationText(seconds), value: seconds },
        ...(departure && mode === "driving" ? { duration_in_traffic: { text: durationText(Math.round(seconds * 1.12)), value: Math.round(seconds * 1.12) } } : {}),
        end_address: l.end.formatted,
        end_location: loc(l.end),
        start_address: l.start.formatted,
        start_location: loc(l.start),
        steps: l.steps.map((s, i) => ({
          distance: { text: distanceText(s.meters, imperial), value: s.meters },
          duration: { text: durationText(s.seconds), value: s.seconds },
          end_location: loc(s.end),
          html_instructions: stepHtml(s, i === 0),
          polyline: { points: encodePolyline(s.path) },
          start_location: loc(s.start),
          travel_mode: MODES[mode] ?? "DRIVING",
          ...(i > 0 && s.turn !== "depart" ? { maneuver: s.turn === "straight" ? "straight" : `turn-${s.turn}` } : {}),
        })),
        traffic_speed_entry: [],
        via_waypoint: [],
      };
    }),
    overview_polyline: { points: encodePolyline(all) },
    summary,
    warnings: [],
    waypoint_order: [],
  };
}

const summaryFor = (legs: Leg[]) => {
  const s = legs[0]!.steps.slice().sort((a, b) => b.meters - a.meters)[0]!.street;
  return s.replace("Road", "Rd").replace("Street", "St").replace("Lane", "Ln").replace("Highway", "Hwy");
};

/* ------------------------------------------------------------------ */
/* Places (New)                                                        */
/* ------------------------------------------------------------------ */

const PRICE = ["PRICE_LEVEL_FREE", "PRICE_LEVEL_INEXPENSIVE", "PRICE_LEVEL_MODERATE", "PRICE_LEVEL_EXPENSIVE", "PRICE_LEVEL_VERY_EXPENSIVE"];
const typeLabel = (t: string) => t.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const ll = (h: { lat: number; lng: number }) => ({ latitude: round(h.lat), longitude: round(h.lng) });

function newPlace(h: GeoHit, now: number) {
  const p = poiOf(h);
  const vp = viewportFor(h);
  const open = openNow(p, now);
  const periods = p?.hours?.flatMap((x, d) => (x ? [{ open: { day: d, hour: Number(x.slice(0, 2)), minute: Number(x.slice(3, 5)) }, close: { day: d, hour: Number(x.slice(6, 8)), minute: Number(x.slice(9, 11)) } }] : []));
  const weekday = p?.hours ? [1, 2, 3, 4, 5, 6, 0].map((d) => `${WEEKDAYS[d]}: ${p.hours![d] ? `${clock12(p.hours![d]!.slice(0, 5))} \u2013 ${clock12(p.hours![d]!.slice(6))}` : "Closed"}`) : undefined;
  const primary = p?.primaryType ?? (h.types.includes("street_address") ? undefined : h.types[0]);
  return {
    name: `places/${h.placeId}`,
    id: h.placeId,
    displayName: { text: nameOf(h), languageCode: "en" },
    formattedAddress: h.formatted,
    shortFormattedAddress: h.formatted.split(",").slice(0, 2).join(",").trim(),
    addressComponents: h.components.map((x) => ({ longText: x.long_name, shortText: x.short_name, types: x.types, languageCode: "en" })),
    location: ll(h),
    viewport: { low: ll(vp.southwest), high: ll(vp.northeast) },
    types: h.types,
    ...(primary ? { primaryType: primary, primaryTypeDisplayName: { text: typeLabel(primary), languageCode: "en" } } : {}),
    ...(p?.phone ? { nationalPhoneNumber: p.phone, internationalPhoneNumber: `+1 ${p.phone.replace(/[()]/g, "")}` } : {}),
    ...(p?.website ? { websiteUri: p.website } : {}),
    ...(p?.rating ? { rating: p.rating, userRatingCount: p.ratings } : {}),
    ...(p?.priceLevel !== undefined ? { priceLevel: PRICE[p.priceLevel] } : {}),
    businessStatus: "OPERATIONAL",
    ...(p?.hours ? { currentOpeningHours: { openNow: open, periods, weekdayDescriptions: weekday }, regularOpeningHours: { openNow: open, periods, weekdayDescriptions: weekday } } : {}),
    googleMapsUri: `https://maps.google.com/?cid=${BigInt(`0x${Buffer.from(h.placeId).toString("hex").slice(0, 15)}`)}`,
    utcOffsetMinutes: -480,
  };
}

const MASK_REQUIRED = "FieldMask is a required parameter. Provide it via URL parameter $fields or fields, or HTTP/gRPC header X-Goog-FieldMask";
const maskOf = (c: FakeContext) => c.req.header("x-goog-fieldmask") ?? q(c, "$fields") ?? q(c, "fields");
const applyMask = (body: unknown, mask: string) => applyFields(body, parseFields(mask.replace(/\./g, "/")));

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function mapsRoutes(app: FakeApp) {
  /* ----- Geocoding ----- */
  app.get("/maps/api/geocode/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const cch = cache(c);
    const address = q(c, "address") ?? q(c, "components");
    const latlng = q(c, "latlng");
    const placeId = q(c, "place_id");
    if (!address && !latlng && !placeId) return legacy("INVALID_REQUEST", "Invalid request. Missing the 'address', 'components', 'latlng' or 'place_id' parameter.", { results: [] });

    if (latlng) {
      const p = parseLatLng(latlng);
      if (!p) return legacy("INVALID_REQUEST", "Invalid request. Invalid 'latlng' parameter.", { results: [] });
      const base = reverseGeocode(p.lat, p.lng, cch);
      const city = CITIES.find((x) => x.name === base.components.find((k) => k.types.includes("locality"))?.long_name);
      const layers: GeoHit[] = [base];
      if (city) layers.push({ lat: city.lat, lng: city.lng, formatted: `${city.name}, ${city.region}, ${city.countryLong}`, placeId: placeIdFor(`city:${city.name}`), types: ["locality", "political"], components: base.components.filter((k) => !k.types.includes("street_number") && !k.types.includes("route") && !k.types.includes("postal_code")), locationType: "APPROXIMATE" });
      const want = (q(c, "result_type") ?? "").split("|").filter(Boolean);
      const results = layers.filter((h) => !want.length || want.some((t) => h.types.includes(t)));
      if (!results.length) {
        lk.note({ sentence: `Found nothing at ${round(p.lat, 4)}, ${round(p.lng, 4)}`, title: "Reverse geocode", tag: "other" });
        return legacy("ZERO_RESULTS", "", { results: [] });
      }
      lk.note({ sentence: `Looked up ${round(p.lat, 4)}, ${round(p.lng, 4)}: ${shortOf(base)}`, title: "Reverse geocode" });
      return legacyOk({ results: results.map(geocodeResult) });
    }

    if (placeId) {
      const hit = hitByPlaceId(placeId, cch);
      if (!hit) {
        lk.note({ sentence: "Found nothing for that place id", title: "Geocode" });
        return legacy("ZERO_RESULTS", "", { results: [] });
      }
      lk.note({ sentence: `Found ${shortOf(hit)}`, title: "Geocode" });
      return legacyOk({ results: [geocodeResult(hit)] });
    }

    const text = address!.replace(/\|/g, ",").replace(/(?:^|,)\s*(?:country|postal_code|locality|administrative_area):/g, ",");
    const hit = geocodeText(text, cch);
    if (!hit || looksEmpty(address!)) {
      lk.note({ sentence: `Found nothing for ${curly(address!)}`, title: "Geocode" });
      return legacy("ZERO_RESULTS", "", { results: [] });
    }
    lk.note({ sentence: `Found ${shortOf(hit)}`, title: "Geocode" });
    return legacyOk({ results: [geocodeResult(hit)] });
  });

  /* ----- Places (legacy) ----- */
  const places = (c: FakeContext, query: string, location?: { lat: number; lng: number }): GeoHit[] => {
    const hits = searchPois(query).map(poiHit);
    if (!hits.length && /^\d+\s+\S/.test(query.trim())) {
      const h = geocodeText(query, cache(c));
      if (h) hits.push(h);
    }
    if (location) hits.sort((a, b) => haversine(location, a) - haversine(location, b));
    return hits;
  };

  app.get("/maps/api/place/findplacefromtext/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const input = q(c, "input");
    if (!input) return legacy("INVALID_REQUEST", "Missing the 'input' parameter.", { candidates: [] });
    const type = q(c, "inputtype");
    if (type !== "textquery" && type !== "phonenumber") return legacy("INVALID_REQUEST", "Missing the 'inputtype' parameter.", { candidates: [] });
    const hits = places(c, input);
    const wanted = q(c, "fields")?.split(",").map((s) => s.trim());
    lk.note({ sentence: hits.length ? `Found ${shortOf(hits[0]!)}` : `Found nothing for ${curly(input)}`, title: "Find place" });
    if (!hits.length) return legacy("ZERO_RESULTS", "", { candidates: [] });
    const shape = (h: GeoHit) => {
      const full = { ...placeSummary(h, lk.now()), formatted_address: h.formatted } as Record<string, unknown>;
      if (!wanted) return { formatted_address: h.formatted, geometry: full.geometry, name: full.name, place_id: h.placeId, ...(full.rating ? { rating: full.rating } : {}), ...(full.types ? { types: full.types } : {}), ...(full.opening_hours ? { opening_hours: full.opening_hours } : {}) };
      return Object.fromEntries(wanted.map((f) => [f, full[f]]).filter(([, v]) => v !== undefined));
    };
    return legacyOk({ candidates: hits.slice(0, 1).map(shape) });
  });

  app.get("/maps/api/place/textsearch/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const query = q(c, "query") ?? q(c, "input");
    if (q(c, "pagetoken")) return legacy("INVALID_REQUEST", "The pagetoken parameter is invalid.", { html_attributions: [], results: [] });
    if (!query) return legacy("INVALID_REQUEST", "Missing the 'query' parameter.", { html_attributions: [], results: [] });
    const origin = parseLatLng(q(c, "location"));
    let hits = places(c, query, origin ?? undefined);
    const type = q(c, "type");
    if (type) hits = hits.filter((h) => (poiOf(h) ? typeMatches(poiOf(h)!, type) : h.types.includes(type)));
    lk.note({ sentence: hits.length ? `Searched places for ${curly(query)} and found ${plural(hits.length, "place")}` : `Searched places for ${curly(query)} and found nothing`, title: "Search places" });
    if (!hits.length) return legacy("ZERO_RESULTS", "", { html_attributions: [], results: [] });
    return legacyOk({ html_attributions: [], results: hits.map((h) => placeSummary(h, lk.now())) });
  });

  app.get("/maps/api/place/nearbysearch/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const center = parseLatLng(q(c, "location"));
    if (!center) return legacy("INVALID_REQUEST", "Missing the 'location' parameter.", { html_attributions: [], results: [] });
    const byDistance = q(c, "rankby") === "distance";
    const radiusRaw = q(c, "radius");
    if (!byDistance && !radiusRaw) return legacy("INVALID_REQUEST", "Missing the 'radius' parameter.", { html_attributions: [], results: [] });
    const radius = Number(radiusRaw ?? 50000);
    if (!(radius > 0 && radius <= 50000)) return legacy("INVALID_REQUEST", "Invalid request. The 'radius' parameter is invalid.", { html_attributions: [], results: [] });
    const type = q(c, "type");
    const keyword = q(c, "keyword") ?? q(c, "name");
    let list = POIS.filter((p) => p.name && haversine(center, p) <= radius);
    if (type) list = list.filter((p) => typeMatches(p, type));
    if (keyword) {
      const found = new Set(searchPois(keyword).map((p) => p.id));
      list = list.filter((p) => found.has(p.id));
    }
    list.sort(byDistance ? (a, b) => haversine(center, a) - haversine(center, b) : (a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    lk.note({ sentence: list.length ? `Found ${plural(list.length, "place")} near ${round(center.lat, 3)}, ${round(center.lng, 3)}` : `Found no places near ${round(center.lat, 3)}, ${round(center.lng, 3)}`, title: "Nearby places" });
    if (!list.length) return legacy("ZERO_RESULTS", "", { html_attributions: [], results: [] });
    return legacyOk({ html_attributions: [], results: list.map((p) => placeSummary(poiHit(p), lk.now(), true)) });
  });

  app.get("/maps/api/place/details/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const id = q(c, "place_id");
    if (!id) return legacy("INVALID_REQUEST", "Missing the 'place_id' parameter.", { html_attributions: [] });
    const hit = hitByPlaceId(id, cache(c));
    if (!hit) {
      lk.note({ sentence: "Looked up a place that does not exist", title: "Place details", attention: true });
      return legacy("NOT_FOUND", "", { html_attributions: [] });
    }
    let result: Record<string, unknown> = placeDetails(hit, lk.now());
    const fields = q(c, "fields");
    if (fields) {
      const want = new Set(fields.split(",").map((s) => s.trim()));
      result = Object.fromEntries(Object.entries(result).filter(([k]) => want.has(k)));
    }
    lk.note({ sentence: `Read the details for ${nameOf(hit)}`, title: "Place details" });
    return legacyOk({ html_attributions: [], result });
  });

  app.get("/maps/api/place/autocomplete/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const input = q(c, "input");
    if (!input) return legacy("INVALID_REQUEST", "Missing the 'input' parameter.", { predictions: [] });
    const hits = suggest(input, cache(c));
    lk.note({ sentence: hits.length ? `Suggested ${plural(hits.length, "place")} for ${curly(input)}` : `Had no suggestions for ${curly(input)}`, title: "Autocomplete" });
    if (!hits.length) return legacy("ZERO_RESULTS", "", { predictions: [] });
    return legacyOk({
      predictions: hits.map((h) => {
        const main = h.name ?? h.formatted.split(",")[0]!;
        const secondary = h.formatted.split(",").slice(h.name ? 0 : 1).join(",").trim();
        const description = h.name ? `${h.name}, ${secondary}` : h.formatted;
        const at = norm(description).indexOf(norm(input));
        const offset = Math.max(0, description.toLowerCase().indexOf(input.trim().toLowerCase()));
        return {
          description,
          matched_substrings: at >= 0 ? [{ length: input.trim().length, offset }] : [],
          place_id: h.placeId,
          reference: h.placeId,
          structured_formatting: { main_text: main, main_text_matched_substrings: [{ length: Math.min(input.trim().length, main.length), offset: Math.max(0, main.toLowerCase().indexOf(input.trim().toLowerCase())) }], secondary_text: secondary },
          terms: description.split(",").reduce<Array<{ offset: number; value: string }>>((acc, part) => [...acc, { offset: acc.length ? acc[acc.length - 1]!.offset + acc[acc.length - 1]!.value.length + 2 : 0, value: part.trim() }], []),
          types: h.types,
        };
      }),
    });
  });

  /* ----- Places (New) ----- */
  // Google's "custom method" paths put a colon in the last segment (places:searchText); the router sees it as one segment.
  const newApi: Record<string, (c: FakeContext) => Response | Promise<Response>> = {};
  app.post("/v1/:action", (c) => newApi[c.req.param("action")]?.(c) ?? cloudErr(404, "Not Found"));
  app.post("/directions/:action", (c) => newApi[c.req.param("action")]?.(c) ?? cloudErr(404, "Not Found"));
  app.post("/distancematrix/:action", (c) => newApi[c.req.param("action")]?.(c) ?? cloudErr(404, "Not Found"));
  newApi["places:searchText"] = searchText;
  async function searchText(c: FakeContext) {
    const lk = lkOf<GoogleState>(c);
    const mask = maskOf(c);
    if (!mask) return cloudErr(400, MASK_REQUIRED, { status: "INVALID_ARGUMENT" });
    const body = (await c.req.json().catch(() => null)) as any;
    if (!body?.textQuery) return cloudErr(400, "Invalid JSON payload received. Missing required field `textQuery`.", { status: "INVALID_ARGUMENT" });
    const origin = body.locationBias?.circle?.center;
    let hits = places(c, String(body.textQuery), origin ? { lat: origin.latitude, lng: origin.longitude } : undefined);
    if (body.includedType) hits = hits.filter((h) => (poiOf(h) ? typeMatches(poiOf(h)!, body.includedType) : h.types.includes(body.includedType)));
    const max = Math.min(20, Math.max(1, Number(body.maxResultCount ?? body.pageSize ?? 20) || 20));
    hits = hits.slice(0, max);
    lk.note({ sentence: hits.length ? `Searched places for ${curly(String(body.textQuery))} and found ${plural(hits.length, "place")}` : `Searched places for ${curly(String(body.textQuery))} and found nothing`, title: "Search places" });
    return json(hits.length ? applyMask({ places: hits.map((h) => newPlace(h, lk.now())) }, mask) : {});
  }

  newApi["places:searchNearby"] = async (c) => {
    const lk = lkOf<GoogleState>(c);
    const mask = maskOf(c);
    if (!mask) return cloudErr(400, MASK_REQUIRED, { status: "INVALID_ARGUMENT" });
    const body = (await c.req.json().catch(() => null)) as any;
    const circle = body?.locationRestriction?.circle;
    if (!circle?.center) return cloudErr(400, "Invalid JSON payload received. Missing required field `locationRestriction`.", { status: "INVALID_ARGUMENT" });
    const center = { lat: Number(circle.center.latitude), lng: Number(circle.center.longitude) };
    const radius = Number(circle.radius ?? 0);
    if (!(radius > 0 && radius <= 50000)) return cloudErr(400, "Invalid radius: radius must be between 0.0 and 50000.0 (inclusive).", { status: "INVALID_ARGUMENT" });
    const types: string[] = body.includedTypes ?? body.includedPrimaryTypes ?? [];
    let list = POIS.filter((p) => p.name && haversine(center, p) <= radius);
    if (types.length) list = list.filter((p) => types.some((t) => typeMatches(p, t)));
    list.sort(body.rankPreference === "DISTANCE" ? (a, b) => haversine(center, a) - haversine(center, b) : (a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    list = list.slice(0, Math.min(20, Math.max(1, Number(body.maxResultCount ?? 20) || 20)));
    lk.note({ sentence: list.length ? `Found ${plural(list.length, "place")} within ${Math.round(radius)} m of ${round(center.lat, 3)}, ${round(center.lng, 3)}` : "Found no places nearby", title: "Nearby places" });
    return json(list.length ? applyMask({ places: list.map((p) => newPlace(poiHit(p), lk.now())) }, mask) : {});
  };

  newApi["places:autocomplete"] = async (c) => {
    const lk = lkOf<GoogleState>(c);
    const body = (await c.req.json().catch(() => null)) as any;
    if (!body?.input) return cloudErr(400, "Invalid JSON payload received. Missing required field `input`.", { status: "INVALID_ARGUMENT" });
    const input = String(body.input);
    const hits = suggest(input, cache(c));
    lk.note({ sentence: hits.length ? `Suggested ${plural(hits.length, "place")} for ${curly(input)}` : `Had no suggestions for ${curly(input)}`, title: "Autocomplete" });
    const find = (s: string) => {
      const i = s.toLowerCase().indexOf(input.trim().toLowerCase());
      return i >= 0 ? [{ startOffset: i || undefined, endOffset: i + input.trim().length }] : [];
    };
    return json(hits.length ? { suggestions: hits.map((h) => {
      const main = h.name ?? h.formatted.split(",")[0]!;
      const secondary = h.formatted.split(",").slice(h.name ? 0 : 1).join(",").trim();
      const text = h.name ? `${h.name}, ${secondary}` : h.formatted;
      return { placePrediction: { place: `places/${h.placeId}`, placeId: h.placeId, text: { text, matches: find(text) }, structuredFormat: { mainText: { text: main, matches: find(main) }, secondaryText: { text: secondary } }, types: h.types } };
    }) } : {});
  };

  app.get("/v1/places/:id", (c) => {
    const lk = lkOf<GoogleState>(c);
    const mask = maskOf(c);
    if (!mask) return cloudErr(400, MASK_REQUIRED, { status: "INVALID_ARGUMENT" });
    const hit = hitByPlaceId(c.req.param("id"), cache(c));
    if (!hit) {
      lk.note({ sentence: "Looked up a place that does not exist", title: "Place details", attention: true });
      return cloudErr(404, `Place ${c.req.param("id")} was not found.`, { status: "NOT_FOUND" });
    }
    lk.note({ sentence: `Read the details for ${nameOf(hit)}`, title: "Place details" });
    return json(mask.trim() === "*" ? newPlace(hit, lk.now()) : applyMask(newPlace(hit, lk.now()), mask));
  });

  /* ----- Directions and Distance Matrix (legacy) ----- */
  app.get("/maps/api/directions/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const none = { geocoded_waypoints: [], routes: [] };
    const origin = q(c, "origin");
    const destination = q(c, "destination");
    if (!origin) return legacy("INVALID_REQUEST", "Invalid request. Missing the 'origin' parameter.", none);
    if (!destination) return legacy("INVALID_REQUEST", "Invalid request. Missing the 'destination' parameter.", none);
    const mode = (q(c, "mode") ?? "driving").toLowerCase();
    if (!MODES[mode]) return legacy("INVALID_REQUEST", `Invalid request. Invalid 'mode' parameter.`, none);
    const cch = cache(c);
    const via = (q(c, "waypoints") ?? "").split("|").map((s) => s.trim()).filter((s) => s && !/^optimize:/i.test(s)).map((s) => s.replace(/^via:/i, ""));
    const specs = [origin, ...via, destination];
    const hits = specs.map((s) => resolve(s, cch));
    if (hits.some((h) => !h)) {
      lk.note({ sentence: "Could not plan a route: one of the places was not found", title: "Directions", attention: true });
      return legacy("NOT_FOUND", "", { geocoded_waypoints: hits.map((h) => (h ? { geocoder_status: "OK", place_id: h.placeId, types: h.types } : { geocoder_status: "ZERO_RESULTS" })), routes: [] });
    }
    const stops = hits as GeoHit[];
    const legs = stops.slice(1).map((end, i) => planLeg(stops[i]!, end, mode));
    const imperial = q(c, "units") === "imperial";
    const departure = !!q(c, "departure_time");
    const routes = [legacyRoute(legs, imperial, mode, departure, summaryFor(legs))];
    if (q(c, "alternatives") === "true") routes.push(legacyRoute(legs, imperial, mode, departure, `${summaryFor(legs)} and ${STREETS[Math.floor(unit(stops[0]!.placeId, 7) * STREETS.length)]}`, 1.08));
    const meters = legs.reduce((t, l) => t + l.meters, 0);
    const seconds = legs.reduce((t, l) => t + l.seconds, 0);
    lk.note({ sentence: planSentence(meters, seconds, mode), title: "Directions" });
    return legacyOk({ geocoded_waypoints: stops.map((h) => ({ geocoder_status: "OK", place_id: h.placeId, types: h.types })), routes });
  });

  app.get("/maps/api/distancematrix/json", (c) => {
    const lk = lkOf<GoogleState>(c);
    const none = { destination_addresses: [], origin_addresses: [], rows: [] };
    const o = (q(c, "origins") ?? "").split("|").map((s) => s.trim()).filter(Boolean);
    const d = (q(c, "destinations") ?? "").split("|").map((s) => s.trim()).filter(Boolean);
    if (!o.length) return legacy("INVALID_REQUEST", "Missing the 'origins' parameter.", none);
    if (!d.length) return legacy("INVALID_REQUEST", "Missing the 'destinations' parameter.", none);
    const mode = (q(c, "mode") ?? "driving").toLowerCase();
    if (!MODES[mode]) return legacy("INVALID_REQUEST", "Invalid request. Invalid 'mode' parameter.", none);
    if (o.length > 25 || d.length > 25) return legacy("MAX_DIMENSIONS_EXCEEDED", "Too many origins or destinations. The maximum is 25 each.", none);
    if (o.length * d.length > 100) return legacy("MAX_ELEMENTS_EXCEEDED", "Too many elements. The maximum is 100 per request.", none);
    const cch = cache(c);
    const from = o.map((s) => resolve(s, cch));
    const to = d.map((s) => resolve(s, cch));
    const imperial = q(c, "units") === "imperial";
    let total = 0;
    let count = 0;
    const rows = from.map((a) => ({
      elements: to.map((b) => {
        if (!a || !b) return { status: "NOT_FOUND" };
        const meters = Math.max(1, Math.round(haversine(a, b) * ROAD_FACTOR));
        const seconds = Math.max(1, Math.round(meters / (SPEED_MS[mode] ?? SPEED_MS.driving!)));
        total += meters;
        count++;
        return { distance: { text: distanceText(meters, imperial), value: meters }, duration: { text: durationText(seconds), value: seconds }, status: "OK" };
      }),
    }));
    lk.note({ sentence: `Measured ${plural(o.length * d.length, "trip")} between ${plural(o.length, "start")} and ${plural(d.length, "destination")}${count ? ` (${miles(total / count)} miles on average)` : ""}`, title: "Distance matrix" });
    return legacyOk({ destination_addresses: to.map((h) => h?.formatted ?? ""), origin_addresses: from.map((h) => h?.formatted ?? ""), rows });
  });

  /* ----- Routes API ----- */
  const waypointOf = (w: any, cch: GeoCache): GeoHit | null => {
    if (!w) return null;
    const inner = w.waypoint ?? w;
    if (inner.placeId) return hitByPlaceId(inner.placeId, cch);
    const ln = inner.location?.latLng;
    if (ln) return reverseGeocode(Number(ln.latitude), Number(ln.longitude), cch);
    if (inner.address) return geocodeText(String(inner.address), cch);
    return null;
  };
  const MODE_OF: Record<string, string> = { DRIVE: "driving", WALK: "walking", BICYCLE: "bicycling", TWO_WHEELER: "driving", TRANSIT: "transit", TRAVEL_MODE_UNSPECIFIED: "driving" };
  const dur = (s: number) => `${s}s`;
  const MANEUVER: Record<string, string> = { left: "TURN_LEFT", right: "TURN_RIGHT", straight: "STRAIGHT", depart: "DEPART" };

  newApi["v2:computeRoutes"] = async (c) => {
    const lk = lkOf<GoogleState>(c);
    const mask = maskOf(c);
    if (!mask) return cloudErr(400, MASK_REQUIRED, { status: "INVALID_ARGUMENT" });
    const body = (await c.req.json().catch(() => null)) as any;
    if (!body?.origin) return cloudErr(400, "Invalid JSON payload received. Missing required field `origin`.", { status: "INVALID_ARGUMENT" });
    if (!body.destination) return cloudErr(400, "Invalid JSON payload received. Missing required field `destination`.", { status: "INVALID_ARGUMENT" });
    const modeKey = String(body.travelMode ?? "DRIVE").toUpperCase();
    if (!(modeKey in MODE_OF)) return cloudErr(400, `Invalid value at 'travel_mode': ${body.travelMode}`, { status: "INVALID_ARGUMENT" });
    const mode = MODE_OF[modeKey]!;
    const cch = cache(c);
    const stops = [body.origin, ...(body.intermediates ?? []), body.destination].map((w) => waypointOf(w, cch));
    if (stops.some((s) => !s)) {
      lk.note({ sentence: "Could not plan a route: one of the places was not found", title: "Compute routes", attention: true });
      return cloudErr(404, "Could not find one of the waypoints.", { status: "NOT_FOUND" });
    }
    const hits = stops as GeoHit[];
    const legs = hits.slice(1).map((end, i) => planLeg(hits[i]!, end, mode));
    const imperial = body.units === "IMPERIAL";
    const build = (factor: number, label: string) => {
      const meters = Math.round(legs.reduce((t, l) => t + l.meters, 0) * factor);
      const seconds = Math.round(legs.reduce((t, l) => t + l.seconds, 0) * factor);
      const all = legs.flatMap((l) => l.path);
      const lats = all.map((p) => p.lat);
      const lngs = all.map((p) => p.lng);
      return {
        routeLabels: ["DEFAULT_ROUTE"],
        legs: legs.map((l) => ({
          distanceMeters: Math.round(l.meters * factor),
          duration: dur(Math.round(l.seconds * factor)),
          staticDuration: dur(Math.round(l.seconds * factor)),
          polyline: { encodedPolyline: encodePolyline(l.path) },
          startLocation: { latLng: ll(l.start) },
          endLocation: { latLng: ll(l.end) },
          steps: l.steps.map((s) => ({
            distanceMeters: s.meters,
            staticDuration: dur(s.seconds),
            polyline: { encodedPolyline: encodePolyline(s.path) },
            startLocation: { latLng: ll(s.start) },
            endLocation: { latLng: ll(s.end) },
            navigationInstruction: { maneuver: MANEUVER[s.turn], instructions: s.turn === "depart" ? `Head ${s.heading} on ${s.street}` : s.turn === "straight" ? `Continue onto ${s.street}` : `Turn ${s.turn} onto ${s.street}` },
            localizedValues: { distance: { text: distanceText(s.meters, imperial) }, staticDuration: { text: durationText(s.seconds) } },
            travelMode: modeKey === "TRANSIT" ? "TRANSIT" : modeKey === "TRAVEL_MODE_UNSPECIFIED" ? "DRIVE" : modeKey,
          })),
          localizedValues: { distance: { text: distanceText(Math.round(l.meters * factor), imperial) }, duration: { text: durationText(Math.round(l.seconds * factor)) }, staticDuration: { text: durationText(Math.round(l.seconds * factor)) } },
        })),
        distanceMeters: meters,
        duration: dur(seconds),
        staticDuration: dur(seconds),
        polyline: { encodedPolyline: encodePolyline(all) },
        description: label,
        viewport: { low: { latitude: round(Math.min(...lats)), longitude: round(Math.min(...lngs)) }, high: { latitude: round(Math.max(...lats)), longitude: round(Math.max(...lngs)) } },
        travelAdvisory: {},
        localizedValues: { distance: { text: distanceText(meters, imperial) }, duration: { text: durationText(seconds) }, staticDuration: { text: durationText(seconds) } },
      };
    };
    const routes = [build(1, summaryFor(legs))];
    if (body.computeAlternativeRoutes) routes.push({ ...build(1.08, `${summaryFor(legs)} and ${STREETS[Math.floor(unit(hits[0]!.placeId, 7) * STREETS.length)]}`), routeLabels: ["DEFAULT_ROUTE_ALTERNATE"] });
    lk.note({ sentence: planSentence(routes[0]!.distanceMeters, Number(routes[0]!.duration.slice(0, -1)), mode), title: "Compute routes" });
    return json(applyMask({ routes }, mask));
  };

  newApi["v2:computeRouteMatrix"] = async (c) => {
    const lk = lkOf<GoogleState>(c);
    const mask = maskOf(c);
    if (!mask) return cloudErr(400, MASK_REQUIRED, { status: "INVALID_ARGUMENT" });
    const body = (await c.req.json().catch(() => null)) as any;
    if (!Array.isArray(body?.origins) || !Array.isArray(body?.destinations) || !body.origins.length || !body.destinations.length) return cloudErr(400, "Invalid JSON payload received. `origins` and `destinations` are required.", { status: "INVALID_ARGUMENT" });
    if (body.origins.length * body.destinations.length > 625) return cloudErr(400, "Too many elements. The maximum is 625 per request.", { status: "INVALID_ARGUMENT" });
    const mode = MODE_OF[String(body.travelMode ?? "DRIVE").toUpperCase()] ?? "driving";
    const cch = cache(c);
    const from = body.origins.map((w: any) => waypointOf(w, cch));
    const to = body.destinations.map((w: any) => waypointOf(w, cch));
    const out: unknown[] = [];
    from.forEach((a: GeoHit | null, i: number) =>
      to.forEach((b: GeoHit | null, j: number) => {
        if (!a || !b) return out.push({ originIndex: i, destinationIndex: j, status: { code: 5, message: "Waypoint not found." }, condition: "ROUTE_NOT_FOUND" });
        const meters = Math.max(1, Math.round(haversine(a, b) * ROAD_FACTOR));
        const seconds = Math.max(1, Math.round(meters / (SPEED_MS[mode] ?? SPEED_MS.driving!)));
        out.push({ originIndex: i, destinationIndex: j, status: {}, distanceMeters: meters, duration: dur(seconds), staticDuration: dur(seconds), condition: "ROUTE_EXISTS", localizedValues: { distance: { text: distanceText(meters, body.units === "IMPERIAL") }, duration: { text: durationText(seconds) }, staticDuration: { text: durationText(seconds) } } });
      }),
    );
    lk.note({ sentence: `Measured ${plural(out.length, "trip")} between ${plural(from.length, "start")} and ${plural(to.length, "destination")}`, title: "Route matrix" });
    return json(applyMask(out, mask));
  };

  /* ----- anything else under Maps ----- */
  app.all("/maps/api/*", (c) => legacy("REQUEST_DENIED", `Lookalyke's Maps does not have ${new URL(c.req.url).pathname}. It has geocoding, places, directions and the distance matrix.`, { results: [] }));
}

/** Places a person might mean while typing: seeded places and addresses first, then the address as typed. */
function suggest(input: string, cch: GeoCache): GeoHit[] {
  const needle = norm(input);
  if (needle.length < 1) return [];
  const out: GeoHit[] = [];
  for (const p of POIS) {
    const hit = poiHit(p);
    const hay = norm(`${p.name ?? ""} ${p.street} ${p.locality}`);
    if (hay.includes(needle) || (p.name && norm(p.name).startsWith(needle))) out.push(hit);
  }
  for (const c of CITIES) if (norm(c.name).startsWith(needle)) out.push(geocodeText(c.name, cch)!);
  if (!out.length && /^\d+\s+\S/.test(input.trim()) && !looksEmpty(input)) {
    const h = geocodeText(input, cch);
    if (h) out.push(h);
  }
  return out.slice(0, 5);
}

export { decodePolyline };
