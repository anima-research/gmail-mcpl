/**
 * Tool surface. Feature sets, each needing the matching grant on the account's view:
 *   gmail.read    — gmail_accounts, gmail_inbox, gmail_search, gmail_read, gmail_attachment
 *   gmail.triage  — gmail_label
 *   gmail.draft   — gmail_draft, gmail_delete_draft (only a draft the client saved itself)
 *   gmail.send    — gmail_send (a saved draft, to recipients the view's sendAllow lists)
 *   gmail.events  — push events for new mail in the view's scope
 *
 * A message is named by one handle everywhere: "<account>/<message id>". A draft
 * is "<account>/draft:<draft id>". A client only ever sees the accounts it has a
 * view on; any other alias is answered as if it did not exist.
 *
 * Files on disk are read (to attach) and written (to save an attachment) only
 * inside the client's own folders, config `files`, named as the client names them.
 */
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import type { ContentBlock } from '@animalabs/mcpl-core';
import { WAKE_ALL, recipientAllowed, type Client, type Config, type GrantName, type View } from './config.js';
import { GmailError, type GmailAccount, type GMessage } from './gmail.js';
import { buildMime, mimeOfName, type OutFile } from './mime.js';
import { addressesOf, attachmentsOf, fileList, header, lineOf, renderMessage, sizeText, timeOf, type Attachment } from './render.js';
import type { Store } from './store.js';

export type ToolResult = { content: ContentBlock[]; isError?: boolean };

export interface ToolContext {
  config: Config;
  accounts: Map<string, GmailAccount>;
  store: Store;
  log: (...a: unknown[]) => void;
}

export const FS_READ = 'gmail.read';
export const FS_TRIAGE = 'gmail.triage';
export const FS_DRAFT = 'gmail.draft';
export const FS_SEND = 'gmail.send';
export const FS_EVENTS = 'gmail.events';

export const FEATURE_SET_GRANT: Record<string, GrantName> = { [FS_READ]: 'read', [FS_TRIAGE]: 'triage', [FS_DRAFT]: 'draft', [FS_SEND]: 'send', [FS_EVENTS]: 'read' };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, ...(required.length ? { required } : {}) });
const HANDLE = 'A message handle as shown in lists and pushes, e.g. "work/18c2f0a1b2c3d4e5".';
const ACCOUNT = 'Account alias (see gmail_accounts). Not needed when you have only one.';

export const TOOLS: Array<{ name: string; featureSet: string; description: string; inputSchema: ReturnType<typeof obj> }> = [
  { name: 'gmail_accounts', featureSet: FS_READ,
    description: 'The mail accounts you can use: alias, address, what you may do in each, which new mail is pushed to you and which of it wakes you, and how much pushed mail you have not read yet.',
    inputSchema: obj({}) },
  { name: 'gmail_inbox', featureSet: FS_READ,
    description: 'Mail that was pushed to you and that you have not read yet, newest first, one line each. This is your own list: it does not depend on, or change, Gmail\'s unread flag, which the mailbox owner and other agents share. Reading a thread with gmail_read removes it from the list.',
    inputSchema: obj({
      account: { type: 'string', description: 'Only this account. Default: all of yours.' },
      limit: { type: 'number', description: 'How many lines per account (default 20).' },
      clear: { type: 'boolean', description: 'Empty the list after showing it, without reading the mail.' },
    }) },
  { name: 'gmail_search', featureSet: FS_READ,
    description: 'Search an account with a Gmail query, exactly as in the Gmail search box: from:, to:, subject:, label:, category:primary|updates|promotions|social|forums, has:attachment, filename:pdf, is:unread, newer_than:7d, after:2026/11/01, "exact phrase", OR, -exclude. Searches the whole mailbox, not only what is pushed to you. One line per conversation, newest first.',
    inputSchema: obj({
      query: { type: 'string', description: 'Gmail query. Empty lists the newest conversations.' },
      account: { type: 'string', description: 'Only this account. Default: all of yours.' },
      limit: { type: 'number', description: 'Conversations per account (default 10, max 25).' },
      page: { type: 'string', description: 'Continue a search: the page value its last line gave (needs account).' },
    }) },
  { name: 'gmail_read', featureSet: FS_READ,
    description: 'Read the conversation a message belongs to. Each message shows only its own text: quoted earlier messages, tracking links and layout are left out. In a long conversation the last three messages (and the one you named) are shown in full and the earlier ones as one line each.',
    inputSchema: obj({
      id: { type: 'string', description: HANDLE },
      all: { type: 'boolean', description: 'Show every message of the conversation in full.' },
      single: { type: 'boolean', description: 'Show only the message you named, not its conversation.' },
      full: { type: 'boolean', description: 'Nothing left out: quoted text, complete links, inline images listed, a larger size limit.' },
      offset: { type: 'number', description: 'With single: continue a long message from this character.' },
    }, ['id']) },
  { name: 'gmail_attachment', featureSet: FS_READ,
    description: 'Open an attachment of a message. PDFs and text files come back as text, images as images. With save_to the file is saved into your workspace instead, whatever its type.',
    inputSchema: obj({
      id: { type: 'string', description: HANDLE },
      attachment: { description: 'Its number in the message\'s attachment list, or its file name.', anyOf: [{ type: 'number' }, { type: 'string' }] },
      offset: { type: 'number', description: 'Continue a long text from this character.' },
      save_to: { type: 'string', description: 'Save the file into your workspace at this path, written as you read files there, e.g. "files/boat/survey.pdf". A path ending in "/" keeps the attachment\'s own name. A file already there is replaced.' },
    }, ['id', 'attachment']) },
  { name: 'gmail_label', featureSet: FS_TRIAGE,
    description: 'Add or remove labels on the conversation a message belongs to. This changes the mailbox for its owner and for everyone else who reads it. Archive = remove INBOX. Mark read = remove UNREAD. Star = add STARRED. Other labels by their name in Gmail.',
    inputSchema: obj({
      id: { type: 'string', description: HANDLE },
      add: { type: 'array', items: { type: 'string' }, description: 'Labels to add.' },
      remove: { type: 'array', items: { type: 'string' }, description: 'Labels to remove.' },
    }, ['id']) },
  { name: 'gmail_draft', featureSet: FS_DRAFT,
    description: 'Write a draft into the account\'s Drafts folder, where its owner can read, edit and send it. Nothing is sent. With reply_to the draft is a reply in that conversation: recipients, subject and threading are filled in for you. The text is plain text; attach adds files.',
    inputSchema: obj({
      body: { type: 'string', description: 'The text of the message.' },
      account: { type: 'string', description: `${ACCOUNT} Not needed with reply_to or draft.` },
      reply_to: { type: 'string', description: 'Handle of the message to reply to.' },
      reply_all: { type: 'boolean', description: 'With reply_to: also address everyone else on the message.' },
      to: { type: 'string', description: 'Recipients, comma-separated. Overrides the reply\'s default.' },
      cc: { type: 'string' },
      bcc: { type: 'string' },
      subject: { type: 'string', description: 'Needed for a new message; a reply defaults to "Re: …".' },
      draft: { type: 'string', description: 'Replace this draft (its handle) instead of making a new one.' },
      attach: { type: 'array', description: 'Files to attach. Each is a file in your workspace, by the path you read it with ("files/boat/survey.pdf"), or an attachment of a message you can read: {id:"work/18c2f0a1b2c3d4e5", attachment:1}. Replacing a draft without attach keeps the files it has; [] removes them.',
        items: { anyOf: [{ type: 'string' }, obj({ id: { type: 'string', description: HANDLE }, attachment: { description: 'Its number in the message\'s attachment list, or its file name.', anyOf: [{ type: 'number' }, { type: 'string' }] } }, ['id', 'attachment'])] } },
    }, ['body']) },
  { name: 'gmail_delete_draft', featureSet: FS_DRAFT,
    description: 'Delete a draft that you saved with gmail_draft from the account\'s Drafts folder. It is gone for good: Gmail does not keep a deleted draft in Trash. A draft someone else wrote cannot be deleted here, nor can mail that was sent or received.',
    inputSchema: obj({ draft: { type: 'string', description: 'Draft handle, e.g. "work/draft:r-123". gmail_draft gives it, and gmail_read shows it on a draft of yours.' } }, ['draft']) },
  { name: 'gmail_send', featureSet: FS_SEND,
    description: 'Send a draft saved with gmail_draft. Only to recipients the operator allowed for you on this account; anything else is refused and the draft stays for a person to send. A sent message cannot be taken back.',
    inputSchema: obj({ draft: { type: 'string', description: 'Draft handle, e.g. "work/draft:r-123".' } }, ['draft']) },
];

export function featureSetForTool(name: string): string | undefined { return TOOLS.find((t) => t.name === name)?.featureSet; }

/** Does the client hold this grant on at least one account? */
export function hasGrant(client: Client, grant: GrantName): boolean {
  return Object.values(client.views).some((v) => v.grants.includes(grant));
}

// ── helpers ──────────────────────────────────────────────────────────────────

class ToolFault extends Error {}

const text = (t: string, isError?: boolean): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

interface Access { alias: string; account: GmailAccount; view: View }

function yours(client: Client): string {
  const names = Object.keys(client.views);
  return names.length ? `Yours: ${names.join(', ')}.` : 'You have no mail accounts here.';
}

/** The client's view on an account, with the grant it needs. */
function access(ctx: ToolContext, client: Client, alias: string, need: GrantName): Access {
  const view = client.views[alias];
  const account = ctx.accounts.get(alias);
  if (!view) throw new ToolFault(`No account "${alias}". ${yours(client)}`);
  if (!account) throw new ToolFault(`Account "${alias}" is not connected yet: the operator has to sign it in.`);
  if (!view.grants.includes(need)) throw new ToolFault(`You may not ${need} in "${alias}" (you may: ${view.grants.join(', ')}).`);
  if (need !== 'read' && !account.canModify) throw new ToolFault(`Account "${alias}" was connected read-only, so nothing can be changed, drafted or sent in it.`);
  return { alias, account, view };
}

/** The accounts a tool acts on when `account` is optional. */
function readable(ctx: ToolContext, client: Client, alias: unknown): Access[] {
  if (typeof alias === 'string' && alias) return [access(ctx, client, alias, 'read')];
  return Object.keys(client.views).filter((a) => client.views[a].grants.includes('read') && ctx.accounts.has(a)).map((a) => access(ctx, client, a, 'read'));
}

function parseHandle(value: unknown, kind: 'message' | 'draft'): { alias: string; id: string } {
  const m = /^([a-z0-9][a-z0-9_-]*)\/(draft:)?([A-Za-z0-9_-]+)$/.exec(String(value ?? '').trim());
  if (!m || !!m[2] !== (kind === 'draft')) throw new ToolFault(kind === 'draft' ? `"${String(value)}" is not a draft handle (like "work/draft:r-123", from gmail_draft).` : `"${String(value)}" is not a message handle (like "work/18c2f0a1b2c3d4e5", from a list or a push).`);
  return { alias: m[1], id: m[3] };
}

function clampInt(value: unknown, fallback: number, max: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

/** A path in one of the client's own folders ("files/boat/survey.pdf") as a path on disk, never outside that folder. */
function locate(client: Client, path: string): string {
  const [folder, ...rest] = path.split('/').filter(Boolean);
  const names = Object.keys(client.files);
  const root = client.files[folder ?? ''];
  if (!root) throw new ToolFault(names.length ? `"${path}" is not in a folder you can use with mail. Those are: ${names.map((n) => `${n}/`).join(', ')}.` : 'None of your folders is connected to mail, so a file can be neither attached from one nor saved to one. The operator sets that up.');
  const abs = resolve(root, ...rest);
  const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
  let there = abs;
  while (!exists(there)) there = dirname(there);
  // Both as written and as the disk resolves it: a link inside the folder must not lead out of it.
  if (!`${abs}${sep}`.startsWith(`${resolve(root)}${sep}`) || !`${realpathSync(there)}${sep}`.startsWith(`${realpathSync(root)}${sep}`)) throw new ToolFault(`"${path}" leads outside your folder "${folder}".`);
  return abs;
}

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** Gmail's limit for one message, attachments included, as it is sent. */
const MESSAGE_MAX = 25 * 1024 * 1024;

/** The attachment of a message that a number or a name picks. */
function pickAttachment(msg: GMessage, want: unknown): Attachment {
  const atts = attachmentsOf(msg);
  if (!atts.length) throw new ToolFault('That message has no attachments.');
  const byName = (n: string) => { const exact = atts.filter((a) => a.filename.toLowerCase() === n); return exact.length ? exact : atts.filter((a) => a.filename.toLowerCase().includes(n)); };
  const found = typeof want === 'number' || /^\d+$/.test(String(want)) ? atts.filter((a) => a.index === Number(want)) : byName(String(want ?? '').toLowerCase());
  if (found.length !== 1) throw new ToolFault(`${found.length ? 'More than one attachment matches' : 'No such attachment'}. This message has: ${atts.map((a) => `${a.index}. ${a.filename} (${a.mimeType}, ${sizeText(a.size)})`).join('  ')}`);
  return found[0];
}

function bytesOf(account: GmailAccount, messageId: string, att: Attachment): Promise<Buffer> | Buffer {
  return att.data ? Buffer.from(att.data, 'base64url') : account.attachment(messageId, att.attachmentId!);
}

function downNote(account: GmailAccount): string { return account.down ? ` — NOT WORKING: ${account.down}` : ''; }

// ── tools ────────────────────────────────────────────────────────────────────

function accountsTool(ctx: ToolContext, client: Client): ToolResult {
  const lines = Object.entries(client.views).map(([alias, view]) => {
    const account = ctx.accounts.get(alias);
    if (!account) return `${alias} — not connected yet: the operator has to sign this account in`;
    const unseen = ctx.store.unseen(client.name, alias).length;
    return [
      `${alias} — ${account.address}${downNote(account)}`,
      `  you may: ${view.grants.join(', ')}${account.canModify || view.grants.every((g) => g === 'read') ? '' : ' (the account is connected read-only: only read works)'}`,
      `  pushed to you: ${!view.push ? 'nothing (you search and read when you need to)' : view.topic ? `mail about: ${view.topic} (decided per message by a model; only from the categories ${view.categories.join(', ')})` : view.scope}`,
      `  wakes you: ${!view.push ? 'nothing' : view.wake === WAKE_ALL ? 'all of it' : view.wake ?? 'nothing'}`,
      ...(view.grants.includes('send') ? [`  you may send to: ${view.sendAllow.join(', ') || 'nobody'}`] : []),
      `  not read yet: ${unseen}`,
    ].join('\n');
  });
  return text(lines.length ? lines.join('\n') : yours(client));
}

function inboxTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): ToolResult {
  const limit = clampInt(args.limit, 20, 200);
  const out: string[] = [];
  for (const { alias } of readable(ctx, client, args.account)) {
    const items = ctx.store.unseen(client.name, alias);
    out.push(`${alias}: ${items.length ? `${items.length} not read yet` : 'nothing new'}`);
    for (const item of items.slice(0, limit)) out.push(`  ${item.wake ? '! ' : ''}${item.line}`);
    if (items.length > limit) out.push(`  … and ${items.length - limit} older`);
    if (args.clear === true && items.length) { ctx.store.markSeen(client.name, alias); out.push('  (list emptied)'); }
  }
  return text(out.length ? out.join('\n') : yours(client));
}

async function searchTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const query = String(args.query ?? '').trim();
  const limit = clampInt(args.limit, 10, 25);
  const page = typeof args.page === 'string' && args.page ? args.page : undefined;
  const targets = readable(ctx, client, args.account);
  if (page && targets.length !== 1) throw new ToolFault('page continues a search in one account: give account too.');
  const out: string[] = [];
  for (const { alias, account } of targets) {
    const r = await account.listThreads(query, limit, page);
    const threads = await Promise.all(r.threads.map((t) => account.getThread(t.id, 'metadata')));
    out.push(`${alias} (${account.address}): ${threads.length ? `${threads.length}${r.nextPageToken ? '+' : ''} conversation${threads.length === 1 && !r.nextPageToken ? '' : 's'}` : 'nothing found'}`);
    for (const t of threads) {
      const messages = (t.messages ?? []).slice().sort((a, b) => timeOf(a) - timeOf(b));
      const last = messages[messages.length - 1];
      if (!last) continue;
      const unread = messages.some((m) => m.labelIds?.includes('UNREAD'));
      // The line is the newest message, with the subject of the conversation.
      const shown: GMessage = { ...last, labelIds: [...(unread ? ['UNREAD'] : []), ...(last.labelIds ?? []).filter((l) => l === 'DRAFT' || l === 'SENT')] };
      const draftInside = !last.labelIds?.includes('DRAFT') && messages.some((m) => m.labelIds?.includes('DRAFT'));
      out.push(`  ${lineOf(shown, alias, ctx.config.timeZone, [...(messages.length > 1 ? [`${messages.length} messages`] : []), ...(draftInside ? ['holds a DRAFT, not sent'] : [])])}`);
    }
    if (r.nextPageToken) out.push(`  more: gmail_search {query:${JSON.stringify(query)}, account:"${alias}", page:"${r.nextPageToken}"}`);
  }
  return text(out.length ? out.join('\n') : yours(client));
}

async function labelNames(account: GmailAccount, ids: Iterable<string>): Promise<string[]> {
  const byId = new Map((await account.labels()).map((l) => [l.id, l.name]));
  return [...new Set(ids)].filter((id) => !id.startsWith('CATEGORY_')).map((id) => byId.get(id) ?? id);
}

/**
 * The draft handle of each of these messages that is a draft the client saved itself, by message id.
 * Each of the client's drafts is asked for by its id (a mailbox can hold more drafts than one list
 * call returns), and one that is gone, sent or deleted in Gmail, is forgotten.
 */
async function draftHandles(ctx: ToolContext, client: Client, account: GmailAccount, alias: string, messages: GMessage[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!messages.some((m) => m.labelIds?.includes('DRAFT'))) return out;
  await Promise.all(ctx.store.ownDrafts(client.name, alias).map(async (draftId) => {
    const draft = await account.getDraft(draftId, 'minimal').catch((e) => { if (e instanceof GmailError && e.status === 404) return null; throw e; });
    if (draft) out.set(draft.message.id, `${alias}/draft:${draftId}`);
    else ctx.store.setOwnDraft(client.name, alias, draftId, false);
  }));
  return out;
}

async function readTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const { alias, id } = parseHandle(args.id, 'message');
  const { account } = access(ctx, client, alias, 'read');
  const tz = ctx.config.timeZone;
  const full = args.full === true;
  if (args.single === true) {
    const msg = await account.getMessage(id, 'full');
    ctx.store.markSeen(client.name, alias, msg.threadId);
    return text(`${header(msg, 'Subject') || '(no subject)'}\n${renderMessage(msg, { alias, timeZone: tz, full, offset: clampInt(args.offset, 0, 10_000_000), draft: (await draftHandles(ctx, client, account, alias, [msg])).get(msg.id) })}`);
  }
  const { threadId } = await account.getMessage(id, 'minimal');
  const thread = await account.getThread(threadId, 'full');
  const messages = (thread.messages ?? []).slice().sort((a, b) => timeOf(a) - timeOf(b));
  ctx.store.markSeen(client.name, alias, threadId);
  const people = new Set(messages.flatMap((m) => addressesOf(header(m, 'From'))));
  const labels = await labelNames(account, messages.flatMap((m) => m.labelIds ?? []));
  const out = [`${header(messages[0], 'Subject') || '(no subject)'} — ${messages.length} message${messages.length > 1 ? 's' : ''}, ${people.size} sender${people.size > 1 ? 's' : ''}${labels.length ? ` — labels: ${labels.join(', ')}` : ''}`];
  const showAll = args.all === true || messages.length <= 4;
  const drafts = await draftHandles(ctx, client, account, alias, messages);
  let budget = full ? 60_000 : 16_000;
  messages.forEach((m, i) => {
    const wanted = showAll || i >= messages.length - 3 || m.id === id;
    if (!wanted || budget <= 0) { out.push(lineOf(m, alias, tz)); return; }
    const rendered = renderMessage(m, { alias, timeZone: tz, full, isReply: i > 0 && !!header(m, 'In-Reply-To'), draft: drafts.get(m.id) });
    budget -= rendered.length;
    out.push(rendered);
  });
  if (!showAll) out.push(`[earlier messages are one line each; gmail_read {id:"<handle>", single:true} opens one, all:true opens every message]`);
  return text(out.join('\n'));
}

function pdfText(pdf: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('pdftotext', ['-layout', '-', '-']);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', (e) => reject(new ToolFault(`PDF text needs pdftotext (poppler) on the mail server: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new ToolFault(`pdftotext could not read this PDF (exit ${code}).`))));
    child.stdin.on('error', () => {});
    child.stdin.end(pdf);
  });
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|csv|x-ndjson|x-yaml|yaml)$)/;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;

async function attachmentTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const { alias, id } = parseHandle(args.id, 'message');
  const { account } = access(ctx, client, alias, 'read');
  const msg = await account.getMessage(id, 'full');
  const att = pickAttachment(msg, args.attachment);
  const bytes = await bytesOf(account, id, att);
  const title = `${att.filename} (${att.mimeType}, ${sizeText(bytes.length)})`;
  if (typeof args.save_to === 'string' && args.save_to.trim()) {
    let path = args.save_to.trim();
    if (path.endsWith('/') || isDir(locate(client, path))) path = `${path.replace(/\/+$/, '')}/${att.filename.replace(/[/\\]/g, '_')}`;
    const abs = locate(client, path);
    const replaced = isFile(abs);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
    ctx.log(`[${client.name}] saved ${alias}/${id} attachment ${att.index} to ${abs}`);
    return text(`Saved ${title} as ${path}${replaced ? ', replacing the file that was there' : ''}.`);
  }
  if (IMAGE_TYPES.test(att.mimeType)) {
    if (bytes.length > 5 * 1024 * 1024) throw new ToolFault(`${title} is too large to show (limit 5 MB).`);
    return { content: [{ type: 'text', text: title }, { type: 'image', data: bytes.toString('base64'), mimeType: att.mimeType }] };
  }
  const isPdf = att.mimeType === 'application/pdf' || att.filename.toLowerCase().endsWith('.pdf');
  if (!isPdf && !TEXT_TYPES.test(att.mimeType)) throw new ToolFault(`${title} cannot be shown as text or as an image. ${Object.keys(client.files).length ? 'save_to saves it into your workspace.' : 'Its owner can open it in Gmail.'}`);
  const whole = (isPdf ? await pdfText(bytes) : bytes.toString('utf8')).replace(/\n{3,}/g, '\n\n').trim();
  if (!whole) return text(`${title}\n(no text in it${isPdf ? ': probably a scan' : ''})`);
  const offset = clampInt(args.offset, 0, 100_000_000);
  const shown = whole.slice(offset, offset + 20_000);
  const left = whole.length - offset - shown.length;
  return text(`${title}\n${shown}${left > 0 ? `\n[${left} more characters: gmail_attachment {id:"${alias}/${id}", attachment:${att.index}, offset:${offset + shown.length}}]` : ''}`);
}

const SYSTEM_LABELS = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT'];

async function labelTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const { alias, id } = parseHandle(args.id, 'message');
  const { account } = access(ctx, client, alias, 'triage');
  const names = (v: unknown) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : []);
  const add = names(args.add); const remove = names(args.remove);
  if (!add.length && !remove.length) throw new ToolFault('Give add and/or remove: lists of label names.');
  const user = (await account.labels()).filter((l) => l.type === 'user');
  const resolve = (name: string): string => {
    const upper = name.toUpperCase();
    if (SYSTEM_LABELS.includes(upper)) return upper;
    if (upper === 'TRASH' || upper === 'SPAM') throw new ToolFault('Moving mail to Trash or Spam is not available here.');
    const label = user.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (!label) throw new ToolFault(`No label "${name}" in "${alias}". Its labels: ${user.map((l) => l.name).sort().join(', ') || '(none)'}; plus INBOX, UNREAD, STARRED, IMPORTANT. New labels are made by the mailbox owner in Gmail.`);
    return label.id;
  };
  const addIds = add.map(resolve); const removeIds = remove.map(resolve);
  const { threadId } = await account.getMessage(id, 'minimal');
  const thread = await account.modifyThread(threadId, addIds, removeIds);
  const now = await labelNames(account, (thread.messages ?? []).flatMap((m) => m.labelIds ?? []));
  ctx.log(`[${client.name}] label ${alias}/${threadId}: +[${add.join(', ')}] -[${remove.join(', ')}]`);
  return text(`Done for the whole conversation. Its labels now: ${now.join(', ') || '(none: archived)'}.`);
}

async function draftTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const str = (k: string) => (typeof args[k] === 'string' && (args[k] as string).trim() ? (args[k] as string).trim() : undefined);
  const body = typeof args.body === 'string' ? args.body : '';
  if (!body.trim()) throw new ToolFault('body is required: the text of the message.');
  const replyTo = args.reply_to ? parseHandle(args.reply_to, 'message') : null;
  const existing = args.draft ? parseHandle(args.draft, 'draft') : null;
  const alias = str('account') ?? replyTo?.alias ?? existing?.alias ?? (Object.keys(client.views).length === 1 ? Object.keys(client.views)[0] : undefined);
  if (!alias) throw new ToolFault(`Which account? Give account. ${yours(client)}`);
  if ((replyTo && replyTo.alias !== alias) || (existing && existing.alias !== alias)) throw new ToolFault('reply_to, draft and account must all be the same account.');
  const { account, view } = access(ctx, client, alias, 'draft');

  let to = str('to'); let cc = str('cc'); let subject = str('subject');
  let threadId: string | undefined; let inReplyTo: string | undefined; let references: string | undefined;
  if (replyTo) {
    const orig = await account.getMessage(replyTo.id, 'metadata');
    const own = account.address.toLowerCase();
    const mine = addressesOf(header(orig, 'From')).includes(own);
    // Replying to a message the account itself sent continues to the same people.
    to ??= mine ? header(orig, 'To') : header(orig, 'Reply-To') || header(orig, 'From');
    if (args.reply_all === true && !cc) {
      const taken = new Set([own, ...addressesOf(to)]);
      cc = addressesOf(`${mine ? '' : header(orig, 'To')}, ${header(orig, 'Cc')}`).filter((a) => !taken.has(a)).join(', ') || undefined;
    }
    const origSubject = header(orig, 'Subject');
    subject ??= /^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`;
    inReplyTo = header(orig, 'Message-ID') || undefined;
    references = [header(orig, 'References'), inReplyTo].filter(Boolean).join(' ') || undefined;
    threadId = orig.threadId;
  }
  if (!to) throw new ToolFault('to is required for a new message (or give reply_to).');
  if (!subject) throw new ToolFault('subject is required for a new message.');
  const files: OutFile[] = [];
  const attach = args.attach === undefined || args.attach === null ? null : Array.isArray(args.attach) ? args.attach : [args.attach];
  for (const item of attach ?? []) {
    if (typeof item === 'string') {
      const abs = locate(client, item);
      if (!isFile(abs)) throw new ToolFault(`No file "${item}" on disk.`);
      if (statSync(abs).size > MESSAGE_MAX) throw new ToolFault(`"${item}" is ${sizeText(statSync(abs).size)}: more than the 25 MB Gmail takes in one message.`);
      files.push({ filename: basename(abs), mimeType: mimeOfName(abs), bytes: readFileSync(abs) });
    } else {
      const from = parseHandle((item as Record<string, unknown> | null)?.id, 'message');
      const source = access(ctx, client, from.alias, 'read').account;
      const att = pickAttachment(await source.getMessage(from.id, 'full'), (item as Record<string, unknown>).attachment);
      files.push({ filename: att.filename, mimeType: att.mimeType, bytes: await bytesOf(source, from.id, att) });
    }
  }
  // A draft replaced without a word about its files keeps them.
  if (existing && !attach) {
    const old = (await account.getDraft(existing.id)).message;
    for (const att of attachmentsOf(old)) files.push({ filename: att.filename, mimeType: att.mimeType, bytes: await bytesOf(account, old.id, att) });
  }
  const mime = buildMime({ from: account.address, to, cc, bcc: str('bcc'), subject, body, inReplyTo, references, files });
  if (mime.length > MESSAGE_MAX) throw new ToolFault(`With these files the message is ${sizeText(mime.length)}: more than the 25 MB Gmail takes. Nothing was saved.`);
  const draft = await account.saveDraft(mime, threadId, existing?.id);
  if (!existing) ctx.store.setOwnDraft(client.name, alias, draft.id, true);
  const handle = `${alias}/draft:${draft.id}`;
  ctx.log(`[${client.name}] draft ${handle} ${existing ? 'replaced' : 'saved'}`);
  const canSend = view.grants.includes('send');
  return text([
    `Draft ${existing ? 'replaced' : 'saved'} in ${alias} (${account.address}): ${handle}`,
    `  to ${to}${cc ? ` · cc ${cc}` : ''} · subject "${subject}"${replyTo ? ' · a reply in that conversation' : ''}`,
    ...(files.length ? [`  attached: ${files.map((f) => `${f.filename} (${sizeText(f.bytes.length)})`).join(', ')}`] : []),
    `  Nothing was sent. It is in the account's Drafts for its owner to review and send${canSend ? `, or gmail_send {draft:"${handle}"}` : ''}. To change it: gmail_draft {draft:"${handle}", …} with the whole message again.`,
  ].join('\n'));
}

async function sendTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const { alias, id } = parseHandle(args.draft, 'draft');
  const { account, view } = access(ctx, client, alias, 'send');
  const draft = await account.getDraft(id);
  const recipients = addressesOf(['To', 'Cc', 'Bcc'].map((h) => header(draft.message, h)).join(', '));
  if (!recipients.length) throw new ToolFault('That draft has no recipients.');
  const refused = recipients.filter((r) => !recipientAllowed(view.sendAllow, r));
  if (refused.length) {
    throw new ToolFault(`Not sent. You may send from "${alias}" only to: ${view.sendAllow.join(', ') || 'nobody (the operator has listed no recipients)'}. Not allowed: ${refused.join(', ')}. The draft is still in Drafts for the account's owner to send.`);
  }
  const sent = await account.sendDraft(id);
  ctx.store.setOwnDraft(client.name, alias, id, false);
  ctx.log(`[${client.name}] SENT ${alias}/${sent.id} to ${recipients.join(', ')}`);
  const files = fileList(attachmentsOf(draft.message));
  return text(`Sent from ${account.address} to ${recipients.join(', ')}${files ? `, with ${files}` : ''}: ${alias}/${sent.id}`);
}

async function deleteDraftTool(ctx: ToolContext, client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  const { alias, id } = parseHandle(args.draft, 'draft');
  const { account } = access(ctx, client, alias, 'draft');
  // A draft that is gone is said to be gone, whoever wrote it; one that is there is deleted only for the client that saved it.
  const draft = await account.getDraft(id).catch((e) => {
    if (!(e instanceof GmailError && e.status === 404)) throw e;
    ctx.store.setOwnDraft(client.name, alias, id, false);
    throw new ToolFault(`No draft ${alias}/draft:${id} in Drafts: it was sent or deleted already.`);
  });
  if (!ctx.store.ownDrafts(client.name, alias).includes(id)) throw new ToolFault(`You can delete only a draft you saved yourself with gmail_draft, and ${alias}/draft:${id} is not one. Whoever wrote it deletes it in Gmail.`);
  await account.deleteDraft(id);
  ctx.store.setOwnDraft(client.name, alias, id, false);
  ctx.log(`[${client.name}] draft ${alias}/draft:${id} deleted`);
  return text(`Deleted from the Drafts of ${alias}: "${header(draft.message, 'Subject') || '(no subject)'}" to ${header(draft.message, 'To') || '(nobody)'}. It is gone for good.`);
}

/** Run a tool for a client. Every refusal and every Gmail failure comes back as an error result, never a throw. */
export async function callTool(ctx: ToolContext, client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    switch (name) {
      case 'gmail_accounts': return accountsTool(ctx, client);
      case 'gmail_inbox': return inboxTool(ctx, client, args);
      case 'gmail_search': return await searchTool(ctx, client, args);
      case 'gmail_read': return await readTool(ctx, client, args);
      case 'gmail_attachment': return await attachmentTool(ctx, client, args);
      case 'gmail_label': return await labelTool(ctx, client, args);
      case 'gmail_draft': return await draftTool(ctx, client, args);
      case 'gmail_send': return await sendTool(ctx, client, args);
      case 'gmail_delete_draft': return await deleteDraftTool(ctx, client, args);
      default: return text(`Unknown tool: ${name}`, true);
    }
  } catch (e) {
    if (!(e instanceof ToolFault)) ctx.log(`[${client.name}] ${name} failed:`, (e as Error).message);
    return text((e as Error).message, true);
  }
}

