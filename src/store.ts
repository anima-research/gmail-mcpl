/**
 * What the server remembers between restarts, as small JSON files in state/:
 *   accounts.json        where each account's history was last read up to
 *   unseen-<client>.json mail pushed to a client that it has not read yet
 *   drafts-<client>.json the drafts a client saved itself and has neither sent nor deleted
 *
 * "Unseen" is per client and lives only here. Gmail's own unread flag is shared
 * with the mailbox's owner and with other clients, so it is never used for this.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './config.js';

export interface UnseenItem { id: string; threadId: string; at: number; wake: boolean; line: string }

const MAX_UNSEEN = 200;

export class Store {
  private readonly history: Record<string, string>;
  private readonly unseenByClient = new Map<string, Record<string, UnseenItem[]>>();
  private readonly draftsByClient = new Map<string, Record<string, string[]>>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.history = this.read<Record<string, string>>('accounts.json') ?? {};
  }

  private read<T>(name: string): T | null {
    const file = join(this.dir, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : null;
  }

  historyId(alias: string): string | undefined { return this.history[alias]; }

  setHistoryId(alias: string, id: string): void {
    if (this.history[alias] === id) return;
    this.history[alias] = id;
    writePrivate(join(this.dir, 'accounts.json'), JSON.stringify(this.history));
  }

  private clientUnseen(client: string): Record<string, UnseenItem[]> {
    let u = this.unseenByClient.get(client);
    if (!u) { u = this.read<Record<string, UnseenItem[]>>(`unseen-${client}.json`) ?? {}; this.unseenByClient.set(client, u); }
    return u;
  }

  private saveUnseen(client: string): void {
    writePrivate(join(this.dir, `unseen-${client}.json`), JSON.stringify(this.clientUnseen(client)));
  }

  /** Newest first. */
  unseen(client: string, alias: string): UnseenItem[] { return this.clientUnseen(client)[alias] ?? []; }

  addUnseen(client: string, alias: string, item: UnseenItem): void {
    const u = this.clientUnseen(client);
    u[alias] = [item, ...(u[alias] ?? []).filter((i) => i.id !== item.id)].slice(0, MAX_UNSEEN);
    this.saveUnseen(client);
  }

  private clientDrafts(client: string): Record<string, string[]> {
    let d = this.draftsByClient.get(client);
    if (!d) { d = this.read<Record<string, string[]>>(`drafts-${client}.json`) ?? {}; this.draftsByClient.set(client, d); }
    return d;
  }

  /** The ids of the drafts a client saved itself in an account. Only these can it delete. */
  ownDrafts(client: string, alias: string): string[] { return this.clientDrafts(client)[alias] ?? []; }

  /** Remember a draft as the client's own, or forget it (it was sent or deleted). */
  setOwnDraft(client: string, alias: string, id: string, own: boolean): void {
    const d = this.clientDrafts(client);
    if ((d[alias] ?? []).includes(id) === own) return;
    d[alias] = own ? [...(d[alias] ?? []), id] : d[alias].filter((x) => x !== id);
    writePrivate(join(this.dir, `drafts-${client}.json`), JSON.stringify(d));
  }

  /** Forget a thread's items (it was read), or everything for the account when no thread is given. */
  markSeen(client: string, alias: string, threadId?: string): number {
    const u = this.clientUnseen(client);
    const before = u[alias] ?? [];
    u[alias] = threadId ? before.filter((i) => i.threadId !== threadId) : [];
    if (u[alias].length !== before.length) this.saveUnseen(client);
    return before.length - u[alias].length;
  }
}
