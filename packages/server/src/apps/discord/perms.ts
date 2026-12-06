/**
 * Permissions, computed the way Discord's docs spell out (topics/permissions, "Permission Hierarchy" and the
 * computeBasePermissions / computeOverwrites pseudo-code): the server owner and ADMINISTRATOR have everything; otherwise
 * @everyone's permissions OR each role's, then the channel's overwrites for @everyone, the member's roles (deny then
 * allow) and the member. A thread uses its parent channel's overwrites.
 */
export const P = {
  CREATE_INSTANT_INVITE: 1n << 0n,
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_AUDIT_LOG: 1n << 7n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  SEND_TTS_MESSAGES: 1n << 12n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MENTION_EVERYONE: 1n << 17n,
  USE_EXTERNAL_EMOJIS: 1n << 18n,
  CONNECT: 1n << 20n,
  SPEAK: 1n << 21n,
  CHANGE_NICKNAME: 1n << 26n,
  MANAGE_NICKNAMES: 1n << 27n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_WEBHOOKS: 1n << 29n,
  USE_APPLICATION_COMMANDS: 1n << 31n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  MODERATE_MEMBERS: 1n << 40n,
  PIN_MESSAGES: 1n << 51n,
} as const;

/** Every permission bit Discord defines today (through PIN_MESSAGES and BYPASS_SLOWMODE, 1 << 52). */
export const ALL = (1n << 53n) - 1n;

/** What @everyone may do in a new server (Discord's defaults for a community-less server, rounded to what matters here). */
export const EVERYONE_DEFAULT =
  P.CREATE_INSTANT_INVITE | P.ADD_REACTIONS | P.VIEW_CHANNEL | P.SEND_MESSAGES | P.EMBED_LINKS | P.ATTACH_FILES | P.READ_MESSAGE_HISTORY | P.USE_EXTERNAL_EMOJIS | P.CONNECT | P.SPEAK | P.CHANGE_NICKNAME | P.USE_APPLICATION_COMMANDS | P.CREATE_PUBLIC_THREADS | P.CREATE_PRIVATE_THREADS | P.SEND_MESSAGES_IN_THREADS;

/** The bot's own role in Maple Ridge Roofing: what the dispatch bot was installed with. No MENTION_EVERYONE, no ADMINISTRATOR. */
export const BOT_ROLE_PERMS =
  P.VIEW_CHANNEL | P.SEND_MESSAGES | P.SEND_MESSAGES_IN_THREADS | P.CREATE_PUBLIC_THREADS | P.CREATE_PRIVATE_THREADS | P.MANAGE_THREADS | P.EMBED_LINKS | P.ATTACH_FILES | P.READ_MESSAGE_HISTORY | P.ADD_REACTIONS | P.USE_EXTERNAL_EMOJIS | P.MANAGE_MESSAGES | P.PIN_MESSAGES | P.MANAGE_WEBHOOKS | P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.USE_APPLICATION_COMMANDS | P.CHANGE_NICKNAME;

export interface Overwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

export function basePermissions(o: { ownerId: string; userId: string; everyone: bigint; roles: bigint[] }): bigint {
  if (o.ownerId === o.userId) return ALL;
  let p = o.everyone;
  for (const r of o.roles) p |= r;
  return p & P.ADMINISTRATOR ? ALL : p;
}

export function withOverwrites(base: bigint, o: { guildId: string; userId: string; roleIds: string[]; overwrites: Overwrite[] }): bigint {
  if (base & P.ADMINISTRATOR) return ALL;
  let p = base;
  const everyone = o.overwrites.find((x) => x.id === o.guildId);
  if (everyone) p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const x of o.overwrites) {
    if (x.type === 0 && o.roleIds.includes(x.id)) {
      allow |= BigInt(x.allow);
      deny |= BigInt(x.deny);
    }
  }
  p = (p & ~deny) | allow;
  const member = o.overwrites.find((x) => x.type === 1 && x.id === o.userId);
  if (member) p = (p & ~BigInt(member.deny)) | BigInt(member.allow);
  return p;
}
