/** Locations and the merchant. One location, "Maple Crew HQ"; `GET /v2/locations/main` and `GET /v2/merchants/me` work too. */
import { json, type FakeApp } from "../../define-app.js";
import { clone, E, listBody, route } from "./util.js";
import type { Lks } from "./state.js";
import { mainLocation } from "./state.js";

export function mountLocations(app: FakeApp) {
  app.get("/v2/locations", route((_c, lk: Lks) => {
    lk.note({ sentence: `Listed the Square locations (${lk.state.locations.length})`, title: "List locations" });
    return json({ locations: clone(lk.state.locations) });
  }));

  app.get("/v2/locations/:id", route((c, lk: Lks) => {
    const id = c.req.param("id");
    const loc = id === "main" ? mainLocation(lk.state) : lk.state.locations.find((l) => l.id === id);
    if (!loc) throw E.notFound(`Location \`${id}\` not found.`);
    lk.note({ sentence: `Looked up the Square location ${loc.name}`, title: `Read ${loc.name}` });
    return json({ location: clone(loc) });
  }));

  app.get("/v2/merchants", route((_c, lk: Lks) => {
    lk.note({ sentence: `Looked up the Square merchant ${lk.state.merchant.business_name}`, title: "List merchants" });
    return json(listBody("merchant", [clone(lk.state.merchant)]));
  }));

  app.get("/v2/merchants/:id", route((c, lk: Lks) => {
    const id = c.req.param("id");
    if (id !== "me" && id !== lk.state.merchant.id) throw E.notFound(`Merchant \`${id}\` not found.`);
    lk.note({ sentence: `Looked up the Square merchant ${lk.state.merchant.business_name}`, title: "Read merchant" });
    return json({ merchant: clone(lk.state.merchant) });
  }));
}
