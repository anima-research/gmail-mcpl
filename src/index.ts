#!/usr/bin/env node
/**
 * gmail-mcpl — Gmail for several agents, as one MCPL server.
 *
 *   gmail-mcpl --ws 7395 [--host 127.0.0.1]   serve agents over WebSocket at /mcpl
 *   gmail-mcpl --stdio --client <name>        serve one local agent as that client
 *   gmail-mcpl auth <alias> [--readonly]      sign a Google account in (browser)
 *   gmail-mcpl token <client>                 make a client's bearer token (shown once)
 *   gmail-mcpl check                          call every account once and print each client's views
 *   gmail-mcpl try <alias> [days]             run the topic views of an account over recent mail and show what each would get
 *
 * Access is a static bearer token per client; config.json holds only its hash.
 * Home: $GMAIL_MCPL_HOME (default ~/.config/gmail-mcpl): config.json, accounts/, state/.
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McplConnection } from '@animalabs/mcpl-core';
import { WebSocketServer } from 'ws';
import { digestOf, makeClassifier } from './classify.js';
import { ALIAS, HOME, WAKE_ALL, clientForToken, loadConfig, mintToken, type Config } from './config.js';
import { GmailAccount } from './gmail.js';
import { categoryOf, dateText, header, timeOf } from './render.js';
import { signIn } from './oauth.js';
import { SERVER_NAME, Session, VERSION } from './session.js';
import { Store } from './store.js';
import type { ToolContext } from './tools.js';
import { Watcher } from './watcher.js';

/** WebSocket paths served (trailing slashes ignored). /mcpl is canonical. */
export const WS_PATHS: ReadonlySet<string> = new Set(['/mcpl', '/mcp', '/']);
export function wsPathAllowed(path: string): boolean { return WS_PATHS.has(path.replace(/\/+$/, '') || '/'); }

/** Bearer header or ?token= query parameter (the host's default). */
export function bearerOf(headers: Record<string, string | string[] | undefined>, url: string): string {
  const h = headers.authorization;
  const fromHeader = (Array.isArray(h) ? h[0] : h ?? '').replace(/^Bearer\s+/i, '').trim();
  return fromHeader || new URL(url, 'http://x').searchParams.get('token') || '';
}

function log(...args: unknown[]): void {
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  process.stderr.write(`${stamp} ${args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack ?? a.message : JSON.stringify(a))).join(' ')}\n`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function needOAuth(config: Config) {
  if (!config.oauth) { process.stderr.write(`${join(HOME, 'config.json')} needs "oauth": { "clientId", "clientSecret" } (a Google "Desktop app" OAuth client). See README.\n`); process.exit(2); }
  return config.oauth;
}

/** Every signed-in account: one accounts/<alias>.json each. */
export function loadAccounts(home: string, config: Config, fetchImpl: typeof fetch = fetch): Map<string, GmailAccount> {
  const dir = join(home, 'accounts');
  const accounts = new Map<string, GmailAccount>();
  if (!existsSync(dir) || !config.oauth) return accounts;
  for (const file of readdirSync(dir).sort()) {
    const alias = file.replace(/\.json$/, '');
    if (file.endsWith('.json') && ALIAS.test(alias)) accounts.set(alias, new GmailAccount(alias, join(dir, file), config.oauth, fetchImpl));
  }
  return accounts;
}

async function check(config: Config, accounts: Map<string, GmailAccount>): Promise<void> {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  out(`home ${HOME}`);
  for (const account of accounts.values()) {
    try { const p = await account.profile(); out(`account ${account.alias}: ${p.emailAddress}, ${account.canModify ? 'read + change' : 'read-only'} — ok`); }
    catch (e) { out(`account ${account.alias}: FAILED — ${(e as Error).message}`); }
  }
  if (!accounts.size) out('no accounts signed in yet: gmail-mcpl auth <alias>');
  for (const client of Object.values(config.clients)) {
    out(`client ${client.name}${client.tokenHash ? '' : ' — NO TOKEN: gmail-mcpl token ' + client.name}`);
    for (const [alias, view] of Object.entries(client.views)) {
      const account = accounts.get(alias);
      if (!account) { out(`  ${alias}: NOT SIGNED IN — gmail-mcpl auth ${alias}`); continue; }
      const count = async (q: string) => { try { return `${(await account.listThreads(`(${q}) newer_than:7d`, 100)).threads.length} conversations in the last 7 days`; } catch (e) { return `QUERY FAILED: ${(e as Error).message}`; } };
      out(`  ${alias}: may ${view.grants.join(', ')}${view.grants.includes('send') ? ` (send to: ${view.sendAllow.join(', ') || 'nobody'})` : ''}`);
      if (!view.push) out('    pushed: nothing (search and read only)');
      else if (view.topic) {
        out(`    pushed: mail about: ${view.topic}`);
        out(`            decided per message by ${config.classifier.model}; categories ${view.categories.join(', ')} — see: gmail-mcpl try ${alias}`);
        out(`    wakes:  ${view.wake === WAKE_ALL ? 'all of it' : view.wake ?? 'nothing'}`);
      } else {
        out(`    pushed: ${view.scope} — ${await count(view.scope)}`);
        out(`    wakes:  ${view.wake === WAKE_ALL ? 'all of it' : view.wake ? `${view.wake} — ${await count(`(${view.scope}) (${view.wake})`)}` : 'nothing'}`);
      }
      if (view.grants.some((g) => g !== 'read') && !account.canModify) out(`    WARNING: ${alias} was signed in read-only, so only read works`);
    }
  }
}

/** Run an account's topic views over its recent mail: what each client would have been pushed. */
async function tryTopics(config: Config, accounts: Map<string, GmailAccount>, alias: string, days: number): Promise<void> {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const account = accounts.get(alias);
  const viewers = Object.values(config.clients).filter((c) => c.views[alias]?.topic && c.views[alias].push).map((c) => ({ client: c.name, view: c.views[alias] }));
  if (!account || !viewers.length) { out(`No signed-in account "${alias}" with a topic view.`); return; }
  const classify = makeClassifier(config.classifier);
  const categories = [...new Set(viewers.flatMap((v) => v.view.categories))];
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const r = await account.listMessages(`{${categories.map((c) => `category:${c}`).join(' ')}} newer_than:${days}d -in:sent -in:draft`, 100, pageToken);
    ids.push(...r.messages.map((m) => m.id)); pageToken = r.nextPageToken;
  } while (pageToken && ids.length < 500);
  out(`${alias}: ${ids.length}${pageToken ? '+' : ''} messages in ${days} days in ${categories.join(', ')}; asking ${config.classifier.model} about each`);
  const got = new Map<string, string[]>(viewers.map((v) => [v.client, []]));
  let failed = 0;
  const queue = [...ids];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        const msg = await account.getMessage(id, 'full');
        const category = categoryOf(msg.labelIds) ?? 'primary';
        const asking = viewers.filter((v) => v.view.categories.includes(category));
        if (!asking.length) continue;
        const belongs = await classify(digestOf(msg), asking.map((v) => ({ key: v.client, topic: v.view.topic! })));
        for (const key of belongs) got.get(key)!.push(`${String(timeOf(msg)).padStart(14, '0')}|${dateText(timeOf(msg), config.timeZone)} · ${header(msg, 'From').replace(/"/g, '')} · ${header(msg, 'Subject')} · ${category}`);
      } catch (e) { failed++; if (failed === 1) out(`  first failure: ${(e as Error).message}`); }
    }
  }));
  for (const v of viewers) {
    const lines = got.get(v.client)!.sort().reverse();
    out(`\n${v.client} — "${v.view.topic}"\n  ${lines.length} of ${ids.length} messages would be pushed (${(lines.length / days * 7).toFixed(1)} a week):`);
    for (const line of lines) out(`  ${line.slice(line.indexOf('|') + 1)}`);
  }
  if (failed) out(`\n${failed} messages could not be checked.`);
}

async function main(): Promise<void> {
  const [command, name] = process.argv.slice(2);
  const config = loadConfig();

  if (command === 'token') {
    if (!name) { process.stderr.write('Usage: gmail-mcpl token <client>\n'); process.exit(2); }
    const token = mintToken(name);
    process.stdout.write(`${token}\n`);
    process.stderr.write(`Token for client "${name}" (replaces any earlier one). It is not stored: put it in that agent's host config as "token". Restart the server to apply.\n`);
    return;
  }
  if (command === 'auth') {
    if (!name || !ALIAS.test(name)) { process.stderr.write('Usage: gmail-mcpl auth <alias> [--readonly]   (alias: lower-case letters, digits, "-", "_")\n'); process.exit(2); }
    const file = await signIn(HOME, name, needOAuth(config), process.argv.includes('--readonly'), (line) => process.stderr.write(`${line}\n`));
    process.stderr.write(`Account "${name}" is ${file.address}. A running server picks a renewed sign-in up by itself; a new account needs a restart.\n`);
    return;
  }

  const accounts = loadAccounts(HOME, config);
  if (command === 'check') { await check(config, accounts); return; }
  if (command === 'try') {
    if (!name) { process.stderr.write('Usage: gmail-mcpl try <alias> [days]\n'); process.exit(2); }
    await tryTopics(config, accounts, name, Number(process.argv[4]) || 14);
    return;
  }

  const store = new Store(join(HOME, 'state'));
  const ctx: ToolContext = { config, accounts, store, log };
  const sessions = new Set<Session>();
  const hasTopics = Object.values(config.clients).some((c) => Object.values(c.views).some((v) => v.topic && v.push));
  const watcher = new Watcher(accounts, config, store, log, (client, spec) => {
    log(`push → ${client}: ${spec.eventId} [${spec.tags.join(' ')}]`);
    for (const s of sessions) if (s.client.name === client) s.push(spec);
  }, hasTopics ? makeClassifier(config.classifier) : null);
  if (hasTopics) log(`topic views are decided by ${config.classifier.model}${config.classifier.baseURL ? ` at ${config.classifier.baseURL}` : ''}`);
  const bye = () => { log('shutting down'); watcher.stop(); process.exit(0); };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
  log(`${SERVER_NAME} ${VERSION}: home ${HOME}, accounts ${[...accounts.keys()].join(', ') || 'none'}, clients ${Object.keys(config.clients).join(', ') || 'none'}, poll every ${config.pollSeconds}s`);
  for (const client of Object.values(config.clients)) {
    for (const alias of Object.keys(client.views)) if (!accounts.has(alias)) log(`config: client ${client.name} has a view on "${alias}", which is not signed in (gmail-mcpl auth ${alias}); it is hidden until then`);
  }

  if (process.argv.includes('--stdio')) {
    const client = config.clients[arg('--client') ?? ''];
    if (!client) { process.stderr.write(`--stdio needs --client <name>; clients: ${Object.keys(config.clients).join(', ') || 'none'}\n`); process.exit(2); }
    watcher.start();
    const session = new Session(McplConnection.fromStreams(process.stdin, process.stdout), ctx, client, log);
    sessions.add(session);
    await session.serve();
    bye();
    return;
  }

  const port = Number(arg('--ws'));
  if (!port) {
    process.stderr.write(`${SERVER_NAME} ${VERSION}\nUsage: gmail-mcpl --ws <port> [--host <h>] | --stdio --client <name> | auth <alias> [--readonly] | token <client> | check | try <alias> [days]\nHome: ${HOME}\n`);
    process.exit(2);
  }
  const host = arg('--host') ?? '127.0.0.1';
  const http = createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server: SERVER_NAME, version: VERSION, connections: sessions.size,
        accounts: [...accounts.values()].map((a) => ({ alias: a.alias, up: !a.down, polledAt: a.lastPollAt })) }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    // Browsers always send Origin; agents and hosts do not. Refusing it closes
    // cross-site WebSocket hijacking by any page the user happens to visit.
    if (!wsPathAllowed(path)) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    if (req.headers.origin) { log('ws: refused a connection (browser Origin header)'); socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', (e) => log('ws connection error:', (e as Error).message));
      const client = clientForToken(config, bearerOf(req.headers, req.url ?? '/'));
      if (!client) { log(`ws: refused a connection from ${req.socket.remoteAddress} (unknown token)`); ws.close(4401, 'unauthorized'); return; }
      log(`ws: ${client.name} connected`);
      const conn = McplConnection.fromWebSocket(ws as unknown as Parameters<typeof McplConnection.fromWebSocket>[0]);
      const session = new Session(conn, ctx, client, log);
      sessions.add(session);
      void session.serve().finally(() => { sessions.delete(session); log(`ws: ${client.name} disconnected`); });
    });
  });
  http.on('error', (e) => { log(`http server error on ${host}:${port}:`, e); process.exit(1); });
  http.listen(port, host, () => log(`listening on ws://${host}:${port}/mcpl`));
  watcher.start();
}

function isEntryPoint(): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isEntryPoint()) main().catch((e) => { log('fatal:', (e as Error).message); process.exit(1); });
