/**
 * `lookalyke listen` on a hosted copy (packages/server/src/relay.ts): webhooks to an address on the developer's own
 * machine or network wait for the listener instead of being sent. These mirror the server's rules in config.ts.
 */
export const isLoopbackHost = (h: string) => h === "localhost" || h.endsWith(".localhost") || h === "[::1]" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);

/** An address only the developer's machine or network can reach (the server's isPrivateHost). */
export const isPrivateHost = (h: string) =>
  isLoopbackHost(h) || /^10(\.\d{1,3}){3}$/.test(h) || /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(h) || /^192\.168(\.\d{1,3}){2}$/.test(h) || /\.local\.?$/.test(h);

/** A copy reached over the network rather than only from its own machine ("host:port", as the store keeps it). */
export const isHosted = (address: string) => !!address && !isLoopbackHost(address.replace(/:\d+$/, "").toLowerCase());

/** What to run where the app runs. The key is the sandbox's secret key; screens show it masked. */
export const listenCommand = (publicUrl: string, key: string) => `npx lookalyke listen --url ${publicUrl} --key ${key}`;
