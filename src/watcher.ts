/**
 * Watches each account for new mail and hands every message to the clients
 * whose view it falls in.
 *
 * One cheap call per account per poll (history since the last id) says whether
 * anything arrived. Only then is each view asked about the new messages:
 *   - a view with a `topic`: the message's Gmail category is the pre-filter, and
 *     a model decides whether the message belongs to the topic (classify.ts);
 *   - a view with a `scope`: the query is run by Gmail itself, so it means
 *     exactly what it means in the Gmail search box.
 * A new message is kept for a few polls and asked about again, in case Gmail's
 * search had not indexed it yet, or the model could not be reached.
 */
import { digestOf, type Classifier } from './classify.js';
import { WAKE_ALL, type Config, type View } from './config.js';
import { GmailError, type GmailAccount, type GMessage } from './gmail.js';
import { categoryOf, describeNewMail } from './render.js';
import type { Store } from './store.js';

export interface PushSpec { text: string; tags: string[]; eventId: string; origin: Record<string, unknown> }

/** Polls a new message stays a candidate for. */
const SETTLE_POLLS = 3;
/** Labels that mean "not incoming mail": drafts being written, spam, trash, chat. */
const SKIP_LABELS = ['DRAFT', 'SPAM', 'TRASH', 'CHAT'];

function incoming(m: GMessage): boolean {
  const labels = m.labelIds ?? [];
  return !SKIP_LABELS.some((l) => labels.includes(l)) && (!labels.includes('SENT') || labels.includes('INBOX'));
}

/** `decided`: per client, whether the message was pushed (true) or found not to belong (false). */
interface Pending { message: GMessage; firstSeen: number; polls: number; decided: Map<string, boolean>; full?: GMessage }

export class Watcher {
  private readonly pending = new Map<string, Map<string, Pending>>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly accounts: Map<string, GmailAccount>,
    private readonly config: Config,
    private readonly store: Store,
    private readonly log: (...a: unknown[]) => void,
    /** Deliver a push to one client's connections. */
    private readonly deliver: (client: string, spec: PushSpec) => void,
    /** Decides topic views. Null when no view has a topic. */
    private readonly classify: Classifier | null = null,
  ) {}

  start(): void {
    void this.pollAll();
    this.timer = setInterval(() => void this.pollAll(), this.config.pollSeconds * 1000);
  }

  stop(): void { if (this.timer) clearInterval(this.timer); }

  async pollAll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try { for (const alias of this.accounts.keys()) await this.poll(alias); } finally { this.running = false; }
  }

  /** The clients that have a view on this account. */
  private viewers(alias: string) {
    return Object.values(this.config.clients).filter((c) => c.views[alias]).map((c) => ({ client: c.name, view: c.views[alias] }));
  }

  /** Those of them that are pushed new mail. */
  private pushed(alias: string) { return this.viewers(alias).filter((v) => v.view.push); }

  private setDown(account: GmailAccount, reason: string | null): void {
    if (account.down === reason) return;
    const was = account.down;
    account.down = reason;
    this.log(reason ? `${account.alias}: unavailable: ${reason}` : `${account.alias}: available again`);
    if (reason && was) return; // still down, for a different reason: one notice is enough
    const spec: PushSpec = reason
      ? { text: `[gmail ${account.alias}] This mail account stopped working: ${reason} Until then nothing new from it arrives here and its tools fail.`, tags: ['gmail:account-down', `gmail:account:${account.alias}`], eventId: `down_${account.alias}_${Date.now()}`, origin: { server: 'gmail-mcpl', account: account.alias } }
      : { text: `[gmail ${account.alias}] This mail account works again. Mail that arrived meanwhile is not pushed; gmail_search finds it.`, tags: ['gmail:account-up', `gmail:account:${account.alias}`], eventId: `up_${account.alias}_${Date.now()}`, origin: { server: 'gmail-mcpl', account: account.alias } };
    for (const { client } of this.viewers(account.alias)) this.deliver(client, spec);
  }

  async poll(alias: string): Promise<void> {
    const account = this.accounts.get(alias)!;
    try {
      await this.pollOnce(account);
      account.lastPollAt = Date.now();
      this.setDown(account, null);
    } catch (e) {
      // A refused credential stays refused until the operator signs in again; anything else is retried next poll.
      if (e instanceof GmailError && (e.reason === 'invalid_grant' || e.reason === 'invalid_client')) this.setDown(account, e.message);
      else this.log(`${alias}: poll failed:`, (e as Error).message);
    }
  }

  private async pollOnce(account: GmailAccount): Promise<void> {
    const alias = account.alias;
    const since = this.store.historyId(alias);
    if (!since) { this.store.setHistoryId(alias, (await account.profile()).historyId); return; }
    let hist: { added: GMessage[]; historyId: string };
    try {
      hist = await account.history(since);
    } catch (e) {
      if (!(e instanceof GmailError) || e.status !== 404) throw e;
      // Gmail keeps about a week of history. Start again from now; what arrived in the gap is found by search.
      this.log(`${alias}: history id ${since} is too old; mail that arrived while the server was not polling is not pushed`);
      this.store.setHistoryId(alias, (await account.profile()).historyId);
      return;
    }
    let pending = this.pending.get(alias);
    if (!pending) this.pending.set(alias, pending = new Map());
    for (const m of hist.added) {
      if (!incoming(m)) continue;
      if (!pending.has(m.id)) pending.set(m.id, { message: m, firstSeen: Date.now(), polls: 0, decided: new Map() });
    }
    this.store.setHistoryId(alias, hist.historyId);
    if (!pending.size) return;

    const viewers = this.pushed(alias);
    const after = Math.floor((Math.min(...[...pending.values()].map((p) => p.firstSeen)) - 3_600_000) / 1000);
    const matches = new Map<string, Set<string>>();
    const matching = async (query: string): Promise<Set<string>> => {
      let hit = matches.get(query);
      if (hit) return hit;
      matches.set(query, hit = new Set());
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page++) {
        const r = await account.listMessages(`(${query}) after:${after}`, 100, pageToken);
        for (const m of r.messages) if (pending!.has(m.id)) hit.add(m.id);
        if (!(pageToken = r.nextPageToken)) break;
      }
      return hit;
    };

    const wakes = async (view: View, id: string) => (view.wake === WAKE_ALL ? true : view.wake ? (await matching(view.wake)).has(id) : false);
    const push = (client: string, p: Pending, wake: boolean, unchecked = false) => {
      const full = p.full!;
      const mail = describeNewMail(full, alias, account.address, this.config.timeZone, wake, unchecked);
      p.decided.set(client, true);
      this.store.addUnseen(client, alias, { id: full.id, threadId: full.threadId, at: Date.now(), wake, line: mail.line });
      this.deliver(client, { text: mail.text, tags: mail.tags, eventId: `mail_${alias}_${full.id}`, origin: { server: 'gmail-mcpl', account: alias, message: full.id, thread: full.threadId } });
    };

    // The whole message, or null when Gmail no longer has it: history also lists a message that was deleted
    // since (seen 11-19 on two accounts, within a minute of arrival). It stops being a candidate, so the
    // poll goes on to the others instead of failing on it every time.
    const fullOf = async (id: string, p: Pending): Promise<GMessage | null> => {
      try { return p.full ??= await account.getMessage(id, 'full'); } catch (e) {
        if (!(e instanceof GmailError) || e.status !== 404) throw e;
        this.log(`${alias}/${id}: no longer in the mailbox, dropped`);
        pending!.delete(id);
        return null;
      }
    };

    // Views with a scope: Gmail's own search says which new messages are in it.
    for (const { client, view } of viewers.filter((v) => !v.view.topic)) {
      for (const id of await matching(view.scope)) {
        const p = pending.get(id);
        if (!p || p.decided.has(client)) continue;
        const full = await fullOf(id, p);
        if (!full || !incoming(full)) continue; // the history entry carried no labels; the message itself does
        push(client, p, await wakes(view, id));
      }
    }

    // Views with a topic: the message's category is the only pre-filter, then the model decides.
    const byTopic = viewers.filter((v) => v.view.topic);
    for (const [id, p] of byTopic.length ? pending : []) {
      if (byTopic.every((v) => p.decided.has(v.client))) continue;
      const full = await fullOf(id, p);
      if (!full) continue;
      const category = categoryOf(full.labelIds) ?? 'primary';
      const asking = byTopic.filter((v) => !p.decided.has(v.client));
      for (const v of asking) if (!incoming(full) || !v.view.categories.includes(category)) p.decided.set(v.client, false);
      const open = asking.filter((v) => !p.decided.has(v.client));
      if (!open.length) continue;
      let belongs: Set<string> | null = null;
      try {
        belongs = await this.classify!(digestOf(full), open.map((v) => ({ key: v.client, topic: v.view.topic! })));
      } catch (e) {
        this.log(`${alias}/${id}: topic check failed:`, (e as Error).message);
        // Asked again on the next polls. If it still fails on the last, the message is pushed unchecked rather than lost.
        if (p.polls + 1 < SETTLE_POLLS) continue;
      }
      this.log(`${alias}/${id}: ${open.map((v) => `${v.client}=${belongs ? (belongs.has(v.client) ? 'yes' : 'no') : 'unchecked'}`).join(' ')}`);
      for (const v of open) {
        if (belongs && !belongs.has(v.client)) p.decided.set(v.client, false);
        else push(v.client, p, await wakes(v.view, id), !belongs);
      }
    }
    for (const [id, p] of pending) if (++p.polls >= SETTLE_POLLS) pending.delete(id);
  }
}
