/**
 * US address verification: POST /v1/us_verifications and POST /v1/bulk/us_verifications.
 *
 * This copies Lob's TEST mode, which is how its docs describe it: a test key verifies nothing. It answers from a short
 * list of magic values for `primary_line` (or `address`): "deliverable", "residential house", "po box", "missing unit",
 * "undeliverable no match" and so on, each with the same answer Lob's test mode gives. Any other street answers
 * "undeliverable" with a line telling you to use one of the magic values, exactly as Lob does.
 */
import { json, lkOf, type FakeApp } from "../../define-app.js";
import type { LobState } from "./state.js";
import { bodyOf, invalid, isObj, scrub } from "./util.js";

interface Canned {
  primary: string;
  last: string;
  deliverability: string;
  footnotes: string[];
  number: string;
  street: string;
  suffix: string;
  secondaryDesignator?: string;
  secondaryNumber?: string;
  city: string;
  state: string;
  zip: string;
  plus4: string;
  addressType: string;
  recordType: string;
  zipType?: string;
  barcode?: string;
  county: string;
  fips: string;
  route?: string;
  routeType?: string;
  poBoxOnly?: string;
  lat?: number | null;
  lng?: number | null;
  urbanization?: string;
  lacs?: boolean;
}

const SF = { city: "SAN FRANCISCO", state: "CA", county: "SAN FRANCISCO", fips: "06075" };
const BERRY: Canned = { primary: "185 BERRY ST STE 6100", last: "SAN FRANCISCO CA 94107-1741", deliverability: "deliverable", footnotes: ["AA", "BB"], number: "185", street: "BERRY", suffix: "ST", secondaryDesignator: "STE", secondaryNumber: "6100", ...SF, zip: "94107", plus4: "1741", addressType: "commercial", recordType: "highrise", barcode: "941071741106", route: "C032", routeType: "city_delivery", lat: 37.77597542841264, lng: -122.3929557343685 };
const BRODERICK: Canned = { primary: "1709 BRODERICK ST", last: "SAN FRANCISCO CA 94115-2525", deliverability: "deliverable", footnotes: ["AA", "BB"], number: "1709", street: "BRODERICK", suffix: "ST", ...SF, zip: "94115", plus4: "2525", addressType: "residential", recordType: "street", barcode: "941152525092", route: "C009", routeType: "city_delivery", lat: 37.7898, lng: -122.4399 };

const CASES: Record<string, Canned> = {
  deliverable: { primary: "1 TELEGRAPH HILL BLVD", last: "SAN FRANCISCO CA 94133-3106", deliverability: "deliverable", footnotes: ["AA", "BB"], number: "1", street: "TELEGRAPH HILL", suffix: "BLVD", ...SF, zip: "94133", plus4: "3106", addressType: "commercial", recordType: "street", barcode: "941333106019", route: "C003", routeType: "city_delivery", lat: 37.80297866632592, lng: -122.40682765158944 },
  "commercial highrise": BERRY,
  "residential highrise": { ...BERRY, primary: "1450 FRANKLIN ST APT 505", last: "SAN FRANCISCO CA 94109-4812", number: "1450", street: "FRANKLIN", secondaryDesignator: "APT", secondaryNumber: "505", zip: "94109", plus4: "4812", addressType: "residential", barcode: "941094812505", route: "C011" },
  "residential house": BRODERICK,
  "po box": { primary: "PO BOX 720114", last: "SAN FRANCISCO CA 94172-0114", deliverability: "deliverable", footnotes: ["AA", "BB", "PB"], number: "720114", street: "PO BOX", suffix: "", ...SF, zip: "94172", plus4: "0114", addressType: "residential", recordType: "po_box", zipType: "po_box", barcode: "941720114149", route: "B001", routeType: "po_box", poBoxOnly: "Y", lat: null, lng: null },
  "rural route": { primary: "RR 2 BOX 305", last: "LEWISBURG OH 45338-9702", deliverability: "deliverable", footnotes: ["AA", "BB"], number: "305", street: "RR 2 BOX", suffix: "", city: "LEWISBURG", state: "OH", county: "PREBLE", fips: "39135", zip: "45338", plus4: "9702", addressType: "residential", recordType: "rural_route", barcode: "453389702053", route: "R002", routeType: "rural_route", lat: null, lng: null },
  "puerto rico": { primary: "AVE WILSON CHURCHILL 123", last: "RIO PIEDRAS PR 00926-4405", deliverability: "deliverable", footnotes: ["AA", "BB"], number: "123", street: "WILSON CHURCHILL", suffix: "AVE", city: "RIO PIEDRAS", state: "PR", county: "SAN JUAN", fips: "72127", zip: "00926", plus4: "4405", addressType: "commercial", recordType: "street", barcode: "009264405239", route: "C021", routeType: "city_delivery", urbanization: "URB FAIR OAKS", lat: 18.3689, lng: -66.0627 },
  military: { primary: "PSC 1234 BOX 5678", last: "APO AE 09012-5678", deliverability: "deliverable", footnotes: ["AA", "BB", "F1"], number: "5678", street: "PSC 1234 BOX", suffix: "", city: "APO", state: "AE", county: "", fips: "", zip: "09012", plus4: "5678", addressType: "residential", recordType: "street", zipType: "military", barcode: "090125678780", route: "A001", routeType: "city_delivery", lat: null, lng: null },
  "department of state": { primary: "2201 C ST NW", last: "WASHINGTON DC 20520-0001", deliverability: "deliverable", footnotes: ["AA", "BB", "U1"], number: "2201", street: "C", suffix: "ST", city: "WASHINGTON", state: "DC", county: "DISTRICT OF COLUMBIA", fips: "11001", zip: "20520", plus4: "0001", addressType: "commercial", recordType: "firm", zipType: "unique", barcode: "205200001010", route: "C001", routeType: "city_delivery", lat: 38.8938, lng: -77.0486 },
  "missing unit": { ...BERRY, primary: "185 BERRY ST", last: "SAN FRANCISCO CA 94107-5705", deliverability: "deliverable_missing_unit", footnotes: ["AA", "N1"], secondaryDesignator: "", secondaryNumber: "", plus4: "5705", barcode: "941075705850" },
  "incorrect unit": { ...BERRY, primary: "185 BERRY ST STE 9999", last: "SAN FRANCISCO CA 94107-5705", deliverability: "deliverable_incorrect_unit", footnotes: ["AA", "CC"], secondaryNumber: "9999", plus4: "5705", barcode: "941075705850" },
  "unnecessary unit": { ...BRODERICK, primary: "1709 BRODERICK ST APT 505", deliverability: "deliverable_unnecessary_unit", footnotes: ["AA", "CC"], secondaryDesignator: "APT", secondaryNumber: "505" },
  "undeliverable block match": { primary: "186 BERRY ST", last: "SAN FRANCISCO CA 94107", deliverability: "undeliverable", footnotes: ["AA", "M3"], number: "", street: "BERRY", suffix: "ST", ...SF, zip: "94107", plus4: "", addressType: "", recordType: "", lat: null, lng: null },
  "undeliverable no match": { primary: "", last: "SAN FRANCISCO CA 94107", deliverability: "undeliverable", footnotes: ["A1", "M1"], number: "", street: "BERRY", suffix: "STREET", ...SF, zip: "94107", plus4: "", addressType: "", recordType: "", lat: null, lng: null, lacs: true },
};

const NOT_MAGIC = "SET `primary_line` TO 'deliverable' and `zip_code` to '11111' TO SIMULATE AN ADDRESS";

function verification(c: Canned | null, input: { recipient: string | null; city: string; state: string; zip: string }) {
  const dpvOk = c && c.deliverability !== "undeliverable";
  const comps = c
    ? {
        primary_number: c.number,
        street_predirection: "",
        street_name: c.street,
        street_suffix: c.suffix,
        street_postdirection: "",
        secondary_designator: c.secondaryDesignator ?? "",
        secondary_number: c.secondaryNumber ?? "",
        pmb_designator: "",
        pmb_number: "",
        extra_secondary_designator: "",
        extra_secondary_number: "",
        city: c.city,
        state: c.state,
        zip_code: c.zip,
        zip_code_plus_4: c.plus4,
        zip_code_type: c.zipType ?? "standard",
        delivery_point_barcode: c.barcode ?? "",
        address_type: c.addressType,
        record_type: c.recordType,
        default_building_address: false,
        county: c.county,
        county_fips: c.fips,
        carrier_route: c.route ?? "",
        carrier_route_type: c.routeType ?? "",
        po_box_only_flag: c.poBoxOnly ?? "",
        latitude: c.lat ?? null,
        longitude: c.lng ?? null,
      }
    : {
        primary_number: "",
        street_predirection: "",
        street_name: "",
        street_suffix: "",
        street_postdirection: "",
        secondary_designator: "",
        secondary_number: "",
        pmb_designator: "",
        pmb_number: "",
        extra_secondary_designator: "",
        extra_secondary_number: "",
        city: input.city.toUpperCase(),
        state: input.state.toUpperCase(),
        zip_code: input.zip.slice(0, 5),
        zip_code_plus_4: "",
        zip_code_type: "",
        delivery_point_barcode: "",
        address_type: "",
        record_type: "",
        default_building_address: false,
        county: "",
        county_fips: "",
        carrier_route: "",
        carrier_route_type: "",
        po_box_only_flag: "",
        latitude: null,
        longitude: null,
      };
  return {
    id: "us_ver_a1234567891234567891",
    recipient: "TEST KEYS DO NOT VERIFY ADDRESSES",
    primary_line: c ? c.primary : NOT_MAGIC,
    secondary_line: c ? "" : "SEE https://www.lob.com/docs#us-verification-test-environment FOR MORE INFO",
    urbanization: c?.urbanization ?? "",
    last_line: c ? c.last : "",
    deliverability: c ? c.deliverability : "undeliverable",
    valid_address: false,
    components: comps,
    deliverability_analysis: {
      dpv_confirmation: dpvOk ? "Y" : "",
      dpv_cmra: dpvOk ? "N" : "",
      dpv_vacant: dpvOk ? "N" : "",
      dpv_active: "",
      dpv_inactive_reason: "",
      dpv_throwback: "",
      dpv_non_delivery_day_flag: "",
      dpv_non_delivery_day_values: "",
      dpv_no_secure_location: "",
      dpv_door_not_accessible: "",
      dpv_footnotes: c ? c.footnotes : ["A1", "M1"],
      ews_match: false,
      lacs_indicator: !c || c.lacs ? "N" : "",
      lacs_return_code: !c || c.lacs ? "00" : "",
      suite_return_code: "",
    },
    object: "us_verification",
  };
}

/** The answer for one address, or Lob's complaint about the request. */
export function verifyOne(body: Record<string, any>): { result: ReturnType<typeof verification>; asked: string } | { error: Response } {
  const address = typeof body.address === "string" ? body.address.trim() : "";
  const primary = typeof body.primary_line === "string" ? body.primary_line.trim() : "";
  if (!primary && !address) return { error: invalid("primary_line is required or address is required") };
  const zip = typeof body.zip_code === "string" ? body.zip_code.trim() : body.zip_code != null ? String(body.zip_code) : "";
  const city = typeof body.city === "string" ? body.city.trim() : "";
  const state = typeof body.state === "string" ? body.state.trim() : "";
  if (!address) {
    if (!zip && !(city && state)) return { error: invalid("zip_code is required or both city and state are required") };
    if (zip && !/^\d{5}((-)?\d{4})?$/.test(zip)) return { error: invalid("zip_code must be in a valid zip or zip+4 format") };
  }
  const key = (address || primary).toLowerCase();
  const canned = CASES[key] ?? null;
  return { result: verification(canned, { recipient: typeof body.recipient === "string" ? body.recipient : null, city, state, zip }), asked: address || primary };
}

const WORDS: Record<string, string> = {
  deliverable: "deliverable",
  deliverable_unnecessary_unit: "deliverable, but the unit isn't needed",
  deliverable_incorrect_unit: "deliverable, but the unit is wrong",
  deliverable_missing_unit: "deliverable, but a unit is missing",
  undeliverable: "undeliverable",
};

export function mountVerify(app: FakeApp) {
  app.post("/v1/us_verifications", async (c) => {
    const lk = lkOf<LobState>(c);
    const body = await bodyOf(c);
    const out = verifyOne(body);
    if ("error" in out) {
      lk.note({ sentence: "Lob turned down an address check", title: "Check an address", why: { text: "The request left out the street line, or the ZIP (or city and state).", linkLabel: "See how Lob answers", to: "/services/lob" }, attention: true });
      return out.error;
    }
    const word = WORDS[out.result.deliverability] ?? out.result.deliverability;
    lk.note({ sentence: `Checked ${scrub(lk, out.asked) || "an address"}: ${word}`, title: "Check an address" });
    return json(out.result, 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.post("/v1/bulk/us_verifications", async (c) => {
    const lk = lkOf<LobState>(c);
    const body = await bodyOf(c);
    const list = Array.isArray(body.addresses) ? body.addresses : null;
    if (!list || list.length < 1) return invalid("addresses is required");
    if (list.length > 20) return invalid("addresses must contain less than or equal to 20 items");
    let errors = false;
    const addresses = list.map((item: unknown) => {
      const one = isObj(item) ? verifyOne(item) : { error: invalid("address must be an object") };
      if ("error" in one) {
        errors = true;
        return { error: { message: "invalid address", status_code: 422, code: "invalid" } };
      }
      return one.result;
    });
    lk.note({ sentence: `Checked ${list.length} ${list.length === 1 ? "address" : "addresses"} in one go`, title: "Check addresses in bulk" });
    return json({ addresses, errors });
  });
}
