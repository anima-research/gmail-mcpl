/**
 * An in-memory Gmail behind the same HTTP calls the server makes: enough of the
 * REST API (and the token endpoint) to run the watcher and every tool without
 * Google. Search is whatever `match` says, so a test states which messages a
 * query finds instead of re-implementing Gmail's query language.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GmailAccount, SCOPE_MODIFY, SCOPE_READONLY, TOKEN_URL, type GLabel, type GMessage, type GPart } from '../src/gmail.js';

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');

export interface MailSpec {
  id: string; threadId?: string; from?: string; to?: string; cc?: string; subject?: string;
  text?: string; html?: string; labels?: string[]; date?: number; headers?: Record<string, string>;
  attachments?: Array<{ filename: string; mimeType: string; content: string | Buffer; contentId?: string }>;
}

export function mail(spec: MailSpec): GMessage {
  const headers = Object.entries({
    From: spec.from ?? 'Alice Example <alice@example.com>', To: spec.to ?? 'me@example.org', ...(spec.cc ? { Cc: spec.cc } : {}),
    Subject: spec.subject ?? 'Hello', 'Message-ID': `<${spec.id}@mail.example>`, ...(spec.headers ?? {}),
  }).map(([name, value]) => ({ name, value }));
  const bodies: GPart[] = [];
  if (spec.text !== undefined) bodies.push({ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { size: spec.text.length, data: b64(spec.text) } });
  if (spec.html !== undefined) bodies.push({ mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset="UTF-8"' }], body: { size: spec.html.length, data: b64(spec.html) } });
  const files: GPart[] = (spec.attachments ?? []).map((a, i) => ({
    mimeType: a.mimeType, filename: a.filename,
    headers: a.contentId ? [{ name: 'Content-ID', value: `<${a.contentId}>` }, { name: 'Content-Disposition', value: 'inline' }] : [{ name: 'Content-Disposition', value: 'attachment' }],
    body: { size: Buffer.byteLength(a.content), attachmentId: `att-${spec.id}-${i}` },
  }));
  return {
    id: spec.id, threadId: spec.threadId ?? spec.id, labelIds: spec.labels ?? ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'],
    snippet: (spec.text ?? spec.html ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120),
    internalDate: String(spec.date ?? Date.UTC(2026, 10, 18, 20, 0, 0)),
    payload: { mimeType: 'multipart/mixed', headers, parts: [...bodies, ...files] },
  };
}

interface Parsed { headers: Array<{ name: string; value: string }>; body: string; files: Array<{ filename: string; mimeType: string; bytes: Buffer }> }

const headersOf = (head: string) => head.split('\r\n').map((l) => ({ name: l.slice(0, l.indexOf(':')), value: l.slice(l.indexOf(':') + 1).trim() }));
const unwrap = (b64: string) => Buffer.from(b64.replace(/\r\n/g, ''), 'base64');

/** The message the server composed: its headers, its text and its attached files. */
function parseMime(mime: Buffer): Parsed {
  const all = mime.toString('utf8');
  const cut = all.indexOf('\r\n\r\n');
  const headers = headersOf(all.slice(0, cut));
  const boundary = /^multipart\/mixed; boundary="([^"]+)"/.exec(headers.find((h) => h.name === 'Content-Type')?.value ?? '')?.[1];
  if (!boundary) return { headers, body: unwrap(all.slice(cut + 4)).toString('utf8'), files: [] };
  const parts = all.slice(cut + 4).split(`--${boundary}`).slice(1, -1).map((p) => {
    const at = p.indexOf('\r\n\r\n');
    return { head: headersOf(p.slice(2, at)), bytes: unwrap(p.slice(at + 4)) };
  });
  const value = (part: (typeof parts)[number], name: string) => part.head.find((h) => h.name === name)?.value ?? '';
  return {
    headers, body: parts[0].bytes.toString('utf8'),
    files: parts.slice(1).map((part) => {
      const disposition = value(part, 'Content-Disposition');
      const star = /filename\*=UTF-8''(\S+)/.exec(disposition)?.[1];
      return { filename: star ? decodeURIComponent(star) : /filename="([^"]*)"/.exec(disposition)?.[1] ?? '', mimeType: value(part, 'Content-Type').split(';')[0], bytes: part.bytes };
    }),
  };
}

export class FakeGmail {
  address = 'me@example.org';
  messages = new Map<string, GMessage>();
  attachments = new Map<string, Buffer>();
  /** history id → message id, in arrival order */
  log: Array<{ historyId: number; id: string }> = [];
  historyId = 1000;
  /** history ids at or below this are "too old" (404) */
  expiredBelow = 0;
  drafts = new Map<string, { id: string; message: GMessage; body: string }>();
  labels: GLabel[] = [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'UNREAD', name: 'UNREAD', type: 'system' }, { id: 'Label_1', name: 'finance', type: 'user' }];
  match: (query: string, m: GMessage) => boolean = () => true;
  /** Set to an OAuth error code to make the token endpoint refuse. */
  refuse: string | null = null;
  calls: string[] = [];
  sent: Array<{ to: string; id: string }> = [];
  private nextDraft = 1;
  private nextDraftMessage = 1;

  /** Save a composed message as a draft, new or over the one with this id. As at Gmail, a replaced draft is a new message. */
  private saveDraft(id: string | undefined, mime: Buffer, threadId: string | undefined) {
    const old = id ? this.drafts.get(id) : undefined;
    if (id && !old) return null;
    if (old) this.messages.delete(old.message.id);
    const draftId = id ?? `r-${this.nextDraft++}`;
    const parsed = parseMime(mime);
    const messageId = `draftmsg-${this.nextDraftMessage++}`;
    const files: GPart[] = parsed.files.map((f, i) => {
      this.attachments.set(`att-${messageId}-${i}`, f.bytes);
      return { mimeType: f.mimeType, filename: f.filename, headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { size: f.bytes.length, attachmentId: `att-${messageId}-${i}` } };
    });
    const message: GMessage = {
      id: messageId, threadId: threadId ?? messageId, labelIds: ['DRAFT'], internalDate: String(Date.UTC(2026, 10, 19, 20, 0, 0)), snippet: parsed.body.slice(0, 120),
      payload: { mimeType: 'multipart/mixed', headers: parsed.headers, parts: [{ mimeType: 'text/plain', body: { size: parsed.body.length, data: b64(parsed.body) } }, ...files] },
    };
    this.messages.set(messageId, message);
    this.drafts.set(draftId, { id: draftId, message, body: parsed.body });
    return { id: draftId, message };
  }

  /** A message arrives (or is otherwise added to the mailbox). */
  arrive(spec: MailSpec): GMessage {
    const m = mail(spec);
    this.messages.set(m.id, m);
    for (const [i, a] of (spec.attachments ?? []).entries()) this.attachments.set(`att-${spec.id}-${i}`, Buffer.from(a.content));
    this.log.push({ historyId: ++this.historyId, id: m.id });
    return m;
  }

  private thread(id: string) {
    const messages = [...this.messages.values()].filter((m) => m.threadId === id);
    return messages.length ? { id, messages } : null;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const notFound = () => json({ error: { message: 'Requested entity was not found.', status: 'NOT_FOUND' } }, 404);
    if (String(input) === TOKEN_URL) return this.refuse ? json({ error: this.refuse, error_description: 'Token has been expired or revoked.' }, 400) : json({ access_token: 'access', expires_in: 3600 });
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    const q = url.searchParams;
    this.calls.push(`${method} ${path}${q.has('q') ? ` q=${q.get('q')}` : ''}`);
    let m: RegExpExecArray | null;
    // A message too large for a JSON request arrives as an upload: the draft's details, then the message itself.
    if ((m = /^\/upload\/drafts(?:\/([^/]+))?$/.exec(path))) {
      const boundary = /boundary=(\S+)/.exec(new Headers(init?.headers).get('content-type') ?? '')![1];
      const [, meta, message] = (init!.body as Buffer).toString('latin1').split(`--${boundary}`);
      const details = JSON.parse(meta.slice(meta.indexOf('\r\n\r\n') + 4)) as { message: { threadId?: string } };
      const saved = this.saveDraft(m[1], Buffer.from(message.slice(message.indexOf('\r\n\r\n') + 4, -2), 'latin1'), details.message.threadId);
      return saved ? json(saved) : notFound();
    }
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    const queryOf = () => (q.get('q') ?? '').replace(/^\((.*)\) after:\d+$/, '$1');
    const found = () => [...this.messages.values()].filter((m) => !['DRAFT', 'SPAM', 'TRASH'].some((l) => m.labelIds?.includes(l)) && this.match(queryOf(), m)).sort((a, b) => Number(b.internalDate) - Number(a.internalDate));

    if (path === '/profile') return json({ emailAddress: this.address, historyId: String(this.historyId) });
    if (path === '/history') {
      const start = Number(q.get('startHistoryId'));
      if (start <= this.expiredBelow) return notFound();
      // A message deleted since it was added is still listed, by id alone.
      const added = this.log.filter((e) => e.historyId > start).map((e) => this.messages.get(e.id) ?? { id: e.id, threadId: e.id });
      return json({ history: added.map((msg) => ({ messagesAdded: [{ message: { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds } }] })), historyId: String(this.historyId) });
    }
    if (path === '/labels') return json({ labels: this.labels });
    if (path === '/messages') return json({ messages: found().slice(0, Number(q.get('maxResults') ?? 100)).map((msg) => ({ id: msg.id, threadId: msg.threadId })) });
    if (path === '/threads') return json({ threads: [...new Set(found().map((msg) => msg.threadId))].slice(0, Number(q.get('maxResults') ?? 100)).map((id) => ({ id })) });
    if ((m = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path))) { const a = this.attachments.get(m[2]); return a ? json({ data: b64(a), size: a.length }) : notFound(); }
    if ((m = /^\/messages\/([^/]+)$/.exec(path))) { const msg = this.messages.get(m[1]); return msg ? json(msg) : notFound(); }
    if ((m = /^\/threads\/([^/]+)\/modify$/.exec(path))) {
      const t = this.thread(m[1]);
      if (!t) return notFound();
      for (const msg of t.messages) msg.labelIds = [...new Set([...(msg.labelIds ?? []).filter((l) => !body.removeLabelIds.includes(l)), ...body.addLabelIds])];
      return json(t);
    }
    if ((m = /^\/threads\/([^/]+)$/.exec(path))) { const t = this.thread(m[1]); return t ? json(t) : notFound(); }
    if (path === '/drafts/send') {
      const d = this.drafts.get(body.id);
      if (!d) return notFound();
      this.drafts.delete(body.id);
      this.messages.delete(d.message.id);
      const sentMsg = { ...d.message, id: `sent-${d.id}`, labelIds: ['SENT'] };
      this.messages.set(sentMsg.id, sentMsg);
      this.sent.push({ to: d.message.payload!.headers!.find((h) => h.name === 'To')?.value ?? '', id: sentMsg.id });
      return json(sentMsg);
    }
    if (path === '/drafts' || (m = /^\/drafts\/([^/]+)$/.exec(path))) {
      if (method === 'GET') { const d = this.drafts.get(m![1]); return d ? json({ id: d.id, message: d.message }) : notFound(); }
      if (method === 'DELETE') {
        const d = this.drafts.get(m![1]);
        if (!d) return notFound();
        this.drafts.delete(d.id); this.messages.delete(d.message.id);
        return new Response(null, { status: 204 });
      }
      const saved = this.saveDraft(m?.[1], Buffer.from(body.message.raw, 'base64url'), body.message.threadId);
      return saved ? json(saved) : notFound();
    }
    return notFound();
  };
}

/** A GmailAccount wired to a FakeGmail, with its token file in a temporary home. */
export function fakeAccount(alias: string, gmail = new FakeGmail(), readonly = false): { account: GmailAccount; gmail: FakeGmail; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'gmail-mcpl-'));
  mkdirSync(join(home, 'accounts'));
  const file = join(home, 'accounts', `${alias}.json`);
  writeFileSync(file, JSON.stringify({ refreshToken: 'refresh', scope: readonly ? SCOPE_READONLY : SCOPE_MODIFY, address: gmail.address }));
  return { account: new GmailAccount(alias, file, { clientId: 'id', clientSecret: 'secret' }, gmail.fetch), gmail, home };
}
