/**
 * Configuration: $GMAIL_MCPL_HOME/config.json (default ~/.config/gmail-mcpl).
 *
 *   {
 *     "oauth": { "clientId": "…", "clientSecret": "…" },   // a Google "Desktop app" OAuth client
 *     "pollSeconds": 60,
 *     "timeZone": "America/Los_Angeles",
 *     "clients": {
 *       "bookkeeper": {
 *         "tokenHash": "sha256:…",                          // written by `gmail-mcpl token bookkeeper`
 *         "views": {
 *           "work": { "scope": "label:finance OR category:updates", "wake": "label:finance",
 *                     "grants": ["read", "triage", "draft"], "sendAllow": [] }
 *         }
 *       }
 *     }
 *   }
 *
 * An account is a token file, accounts/<alias>.json, written by `gmail-mcpl auth <alias>`.
 * A client is an agent. A view is what one client gets of one account:
 *   topic      Plain words ("anything about the boat: …"). A model reads each new message and
 *              decides whether it belongs, so senders nobody listed are found too. The only
 *              pre-filter is `categories` (default primary, updates).
 *   push       false = nothing is pushed: the client can only search and read.
 *   scope      Instead of topic: a Gmail query choosing what is pushed (default "in:inbox").
 *              Either way this filters pushes only; search and read cover the whole mailbox.
 *   wake       true = everything pushed is tagged gmail:wake; or a Gmail query; default none.
 *   grants     read | triage | draft | send (default ["read"]).
 *   sendAllow  who gmail_send may write to: "a@b.com", "@domain.com" or "*". Empty = nobody.
 *
 * A client can also have `files`: its own folders by the names it knows them under,
 *   "files": { "files": "/Users/YOU/bosun/files", "notes": "/Users/YOU/bosun/notes" }
 * These are the only places the server reads a file to attach from, or saves an
 * attachment to. Without it the client attaches only what is already in the mail.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const HOME = process.env.GMAIL_MCPL_HOME ?? join(homedir(), '.config', 'gmail-mcpl');

export const GRANTS = ['read', 'triage', 'draft', 'send'] as const;
export type GrantName = (typeof GRANTS)[number];

export const CATEGORIES = ['primary', 'updates', 'forums', 'promotions', 'social'] as const;
/** `wake` value meaning "everything pushed to this view wakes". */
export const WAKE_ALL = '*';

export interface View {
  /** False: nothing is pushed; the client only searches and reads. */
  push: boolean;
  /** Gmail query choosing what is pushed. Not used when `topic` is set. */
  scope: string;
  /** Plain-language topic: a model decides, per message, whether it belongs. Replaces `scope`. */
  topic: string | null;
  /** With `topic`: the Gmail categories whose mail is shown to the model at all. */
  categories: string[];
  /** Gmail query, WAKE_ALL, or null. */
  wake: string | null;
  grants: GrantName[];
  sendAllow: string[];
}
export interface Client { name: string; tokenHash: string | null; views: Record<string, View>; /** Folder name → directory. */ files: Record<string, string> }
export interface OAuthClient { clientId: string; clientSecret: string }
export interface ClassifierConfig { model: string; apiKeyFile: string | null; baseURL: string | null }
export interface Config { oauth: OAuthClient | null; classifier: ClassifierConfig; pollSeconds: number; timeZone: string; clients: Record<string, Client> }

export const ALIAS = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validate a parsed config.json. Throws with the path of the first thing that is wrong. */
export function parseConfig(raw: unknown): Config {
  if (!isObj(raw)) throw new Error('config.json must be an object');
  const oauth = isObj(raw.oauth) && typeof raw.oauth.clientId === 'string' && typeof raw.oauth.clientSecret === 'string'
    ? { clientId: raw.oauth.clientId, clientSecret: raw.oauth.clientSecret } : null;
  const clients: Record<string, Client> = {};
  for (const [name, c] of Object.entries(isObj(raw.clients) ? raw.clients : {})) {
    if (!isObj(c)) throw new Error(`clients.${name} must be an object`);
    const views: Record<string, View> = {};
    for (const [alias, v] of Object.entries(isObj(c.views) ? c.views : {})) {
      const at = `clients.${name}.views.${alias}`;
      if (!ALIAS.test(alias)) throw new Error(`${at}: an account alias is lower-case letters, digits, "-" or "_"`);
      if (!isObj(v)) throw new Error(`${at} must be an object`);
      const grants = (v.grants ?? ['read']) as unknown[];
      if (!Array.isArray(grants) || !grants.every((g): g is GrantName => (GRANTS as readonly unknown[]).includes(g))) throw new Error(`${at}.grants: only ${GRANTS.join(', ')}`);
      const sendAllow = (v.sendAllow ?? []) as unknown[];
      if (!Array.isArray(sendAllow) || !sendAllow.every((s): s is string => typeof s === 'string')) throw new Error(`${at}.sendAllow must be a list of strings`);
      for (const key of ['scope', 'topic'] as const) if (v[key] != null && typeof v[key] !== 'string') throw new Error(`${at}.${key} must be a string`);
      if (v.wake != null && typeof v.wake !== 'string' && typeof v.wake !== 'boolean') throw new Error(`${at}.wake must be true, false or a Gmail query string`);
      const categories = (v.categories ?? ['primary', 'updates']) as unknown[];
      if (!Array.isArray(categories) || !categories.every((c) => (CATEGORIES as readonly unknown[]).includes(c))) throw new Error(`${at}.categories: only ${CATEGORIES.join(', ')}`);
      const topic = (v.topic as string | undefined)?.trim() || null;
      if (topic && v.scope != null) throw new Error(`${at}: give topic (a model decides) or scope (a Gmail query decides), not both`);
      views[alias] = {
        push: v.push !== false,
        scope: (v.scope as string | undefined)?.trim() || 'in:inbox',
        topic,
        categories: categories as string[],
        wake: v.wake === true ? WAKE_ALL : typeof v.wake === 'string' ? v.wake.trim() || null : null,
        grants: grants as GrantName[],
        sendAllow: sendAllow.map((s) => s.trim().toLowerCase()).filter(Boolean),
      };
    }
    const files = isObj(c.files) ? c.files : {};
    for (const [folder, dir] of Object.entries(files)) {
      if (!/^[^/\\]+$/.test(folder) || typeof dir !== 'string' || !isAbsolute(dir)) throw new Error(`clients.${name}.files.${folder}: a folder name (no "/") and the absolute path of its directory`);
    }
    clients[name] = { name, tokenHash: typeof c.tokenHash === 'string' ? c.tokenHash : null, views, files: files as Record<string, string> };
  }
  const cl = isObj(raw.classifier) ? raw.classifier : {};
  return {
    oauth,
    classifier: {
      model: typeof cl.model === 'string' ? cl.model : 'claude-opus-5-5',
      apiKeyFile: typeof cl.apiKeyFile === 'string' ? cl.apiKeyFile : null,
      baseURL: typeof cl.baseURL === 'string' ? cl.baseURL : null,
    },
    pollSeconds: typeof raw.pollSeconds === 'number' && raw.pollSeconds >= 10 ? raw.pollSeconds : 60,
    timeZone: typeof raw.timeZone === 'string' ? raw.timeZone : 'America/Los_Angeles',
    clients,
  };
}

export function loadConfig(home = HOME): Config {
  const file = join(home, 'config.json');
  return parseConfig(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
}

export function hashToken(token: string): string {
  return `sha256:${createHash('sha256').update(token).digest('hex')}`;
}

/** The client a bearer token belongs to, or null. */
export function clientForToken(config: Config, token: string): Client | null {
  if (!token) return null;
  const given = Buffer.from(hashToken(token));
  for (const client of Object.values(config.clients)) {
    if (!client.tokenHash) continue;
    const known = Buffer.from(client.tokenHash);
    if (known.length === given.length && timingSafeEqual(known, given)) return client;
  }
  return null;
}

/** Write a file with mode 600 by renaming a temporary file over it. */
export function writePrivate(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Make a new token for a client, store its hash in config.json and return the token (shown once). */
export function mintToken(clientName: string, home = HOME): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, 'config.json');
  const raw = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) as Record<string, unknown>;
  const clients = (isObj(raw.clients) ? raw.clients : (raw.clients = {})) as Record<string, Record<string, unknown>>;
  const token = `gm_${randomBytes(32).toString('base64url')}`;
  clients[clientName] = { ...(clients[clientName] ?? { views: {} }), tokenHash: hashToken(token) };
  parseConfig(raw);
  writePrivate(file, `${JSON.stringify(raw, null, 2)}\n`);
  return token;
}

/** Does an address match a view's sendAllow list? */
export function recipientAllowed(allow: readonly string[], address: string): boolean {
  const a = address.trim().toLowerCase();
  return allow.some((p) => p === '*' || p === a || (p.startsWith('@') && a.endsWith(p)));
}
