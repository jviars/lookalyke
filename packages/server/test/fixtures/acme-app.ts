// The app that docs/writing-an-app.md builds. The doc's version imports from "lookalyke"; this one from the source.
import { createHmac } from "node:crypto";
import { defineApp, json, lkOf, readBody, type Trigger } from "../../src/index.js";

interface Ticket {
  id: string;
  subject: string;
  status: "open" | "closed";
  created: number;
}
interface State {
  tickets: Ticket[];
}

const errorBody = (status: number, message: string) => json({ error: { code: `http_${status}`, message } }, status);

const closeTicket: Trigger<State> = {
  id: "ticket.closed",
  label: "A ticket is closed",
  // Read from the app's own records, so it names something real.
  hint: (lk) => {
    const open = lk.state.tickets.find((t) => t.status === "open");
    return open ? `Acme Tickets \u00b7 ${open.subject}` : "Acme Tickets \u00b7 no open ticket";
  },
  run(lk, params) {
    const ticket = params.id ? lk.state.tickets.find((t) => t.id === params.id) : lk.state.tickets.find((t) => t.status === "open");
    if (!ticket) throw new Error(params.id ? `There is no ticket ${params.id} in this sandbox.` : "There is no open ticket to close.");
    ticket.status = "closed";
    lk.emit({ type: "ticket.closed", payload: { id: ticket.id, subject: ticket.subject }, sentence: "Sent ticket.closed" });
    return { message: `Closed \u201c${ticket.subject}\u201d and sent ticket.closed.` };
  },
};

export default defineApp<State>({
  id: "acme",
  name: "Acme Tickets",
  path: "/acme",
  category: "Work tools",
  summary: "Support tickets, with a webhook when one closes.",

  // Where the real service carries its key. The first extractor that finds a known key wins.
  auth: [{ kind: "bearer" }, { kind: "header", name: "x-acme-key" }],

  // The service's own error format: used for a refused key, an app that is turned off, and Break things' Errors mode.
  error: (status, message) => errorBody(status, message),

  // Fresh records for a sandbox. Must be plain JSON: it is saved as text.
  state: () => ({ tickets: [] }),

  routes(app) {
    app.post("/v1/tickets", async (c) => {
      const lk = lkOf<State>(c);
      const body = await readBody(c);
      if (!body.subject) return errorBody(400, "subject is required");
      const ticket: Ticket = { id: lk.id("tkt"), subject: String(body.subject), status: "open", created: lk.now() };
      lk.state.tickets.push(ticket);
      // Say what happened in plain words, for Activity.
      lk.note({ sentence: `Opened ticket \u201c${ticket.subject}\u201d`, title: "Open a ticket" });
      // Send the webhook the real service would.
      lk.emit({ type: "ticket.created", payload: { id: ticket.id, subject: ticket.subject }, sentence: "Sent ticket.created" });
      return json(ticket, 201);
    });

    app.get("/v1/tickets", (c) => json({ data: lkOf<State>(c).state.tickets }));

    app.get("/v1/tickets/:id", (c) => {
      const ticket = lkOf<State>(c).state.tickets.find((t) => t.id === c.req.param("id"));
      return ticket ? json(ticket) : errorBody(404, "No such ticket");
    });
  },

  // How the real service signs a webhook, so your signature check passes unchanged.
  sign: ({ secret, body, timestamp }) => ({
    "acme-signature": `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
  }),
  events: ["ticket.created", "ticket.closed"],

  // What can happen without your app asking: `lookalyke trigger acme ticket.closed`, or a button in the dashboard.
  triggers: [closeTicket],

  // Starting data, by the seed's id.
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.tickets = [
        { id: "tkt_seed0001", subject: "Roof leak at 14 Orchard Lane", status: "open", created: lk.now() - 86_400_000 },
        { id: "tkt_seed0002", subject: "Gutter quote for Maple Ridge HOA", status: "open", created: lk.now() - 3_600_000 },
      ];
    },
  },

  // A sentence and title for any route that didn't call lk.note.
  describe: ({ method, path, status }) => ({
    sentence: status >= 400 ? `Acme turned down a request (${status})` : `Your app asked Acme about tickets`,
    title: `${method === "GET" ? "Read" : "Change"} ${path.split("/").filter(Boolean).pop() ?? "tickets"}`,
  }),

  // The dashboard's Saved data tab.
  data: {
    collections: (lk) => [
      {
        id: "tickets",
        label: "Tickets",
        records: lk.state.tickets.map((t) => ({ id: t.id, primary: t.subject, secondary: t.status, meta: new Date(t.created).toDateString(), tone: t.status === "open" ? "warn" : "ok" })),
      },
    ],
  },

  // How this fake differs from the real service.
  notes: ["Tickets are never assigned or emailed; closing one only sends the webhook."],
});
