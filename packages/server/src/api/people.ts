/** People who can sign in, and the invite links that let more join. */
import type { Hono } from "hono";
import { HttpError } from "../errors.js";
import type { Deps } from "./util.js";

export function mountPeople(api: Hono, { core, auth }: Deps) {
  const store = core.store;

  api.get("/people", (c) => c.json(store.listAccounts().map((a) => auth.person(a))));

  api.delete("/people/:id", (c) => {
    const caller = auth.resolve(c);
    const target = store.getAccount(c.req.param("id"));
    if (!target) throw new HttpError(404, "There's nobody with that id.");
    if (target.id === caller.person?.id) throw new HttpError(400, "You can't remove yourself.");
    if (target.owner) throw new HttpError(400, "The owner can't be removed.");
    store.deleteAccount(target.id); // their sessions and passkeys go with them
    store.deleteApiKeysBy(target.id); // and so do the API keys they made: removing someone ends their access
    core.hub.changedAll("people", "apikeys");
    return c.json({ ok: true });
  });

  // Only a hash is kept, so a link can be shown once, when it is made. Later lists show the invite without its token.
  api.get("/invites", (c) => c.json(store.listInvites().map((i) => ({ id: i.id, token: "", createdBy: auth.creatorLabel(i.createdBy), expiresAt: i.expiresAt }))));

  api.post("/invites", (c) => {
    const invite = auth.createInvite(auth.resolve(c));
    core.hub.changedAll("people");
    return c.json(invite, 201);
  });

  api.delete("/invites/:id", (c) => {
    if (!store.listInvites().some((i) => i.id === c.req.param("id"))) throw new HttpError(404, "That invite doesn't exist any more.");
    store.deleteInvite(c.req.param("id"));
    core.hub.changedAll("people");
    return c.json({ ok: true });
  });
}
