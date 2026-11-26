/**
 * The live stream, `GET /_lookalyke/events?sandbox=<id>`: Server-Sent Events. `hello` once, then `activity` for every
 * request or webhook delivery (new or changed) and `state` with the slices that changed. A `: ping` comment every 20
 * seconds keeps proxies from closing it. Same sign-in rules as the API; EventSource sends the cookie by itself.
 */
import { Hono } from "hono";
import { onError, sandboxOf, type Deps } from "./util.js";

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** A client that stops reading is let go once this many frames are waiting for it. */
const MAX_BACKLOG = 500;

export function mountStream(app: Hono, deps: Deps) {
  const { core, auth } = deps;
  const ev = new Hono();
  ev.onError(onError);
  ev.use("*", auth.require());

  ev.get("/", (c) => {
    const sb = sandboxOf(c, deps);
    const pingMs = Math.max(50, Number(process.env.LOOKALYKE_SSE_PING_MS ?? 20_000));
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;
    let finished = false;
    let ctl: ReadableStreamDefaultController<Uint8Array>;

    const finish = (closeStream: boolean) => {
      if (finished) return;
      finished = true;
      if (timer) clearInterval(timer);
      unsubscribe?.();
      if (closeStream) {
        try {
          ctl.close();
        } catch {
          /* already closed */
        }
      }
    };
    const send = (text: string) => {
      if (finished) return;
      if ((ctl.desiredSize ?? 1) < -MAX_BACKLOG) return finish(true);
      try {
        ctl.enqueue(enc.encode(text));
      } catch {
        finish(false);
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctl = controller;
        send("retry: 3000\n\n");
        send(frame("hello", { sandbox: sb.id, at: Date.now() }));
        unsubscribe = core.hub.subscribe(sb.id, (m) => send(frame(m.event, m.data)));
        timer = setInterval(() => send(": ping\n\n"), pingMs);
        timer.unref?.();
      },
      cancel() {
        finish(false);
      },
    });
    c.req.raw.signal?.addEventListener("abort", () => finish(false));
    return new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
    });
  });

  app.route("/_lookalyke/events", ev);
}
