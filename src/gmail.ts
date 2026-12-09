/**
 * One Gmail account over the REST API, with plain fetch.
 *
 * The account's credential is a refresh token in accounts/<alias>.json. The
 * file is read again at every refresh, so `gmail-mcpl auth <alias>` repairs a
 * refused token without restarting the server.
 */
import { readFileSync } from 'node:fs';
import type { OAuthClient } from './config.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';
/** A message up to this size goes to Gmail inside the JSON request; a larger one as an upload. */
const INLINE_MAX = 3_000_000;
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SCOPE_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
export const SCOPE_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';

export class GmailError extends Error {
  constructor(message: string, readonly status: number, readonly reason = '') { super(message); this.name = 'GmailError'; }
}

export interface TokenFile { refreshToken: string; scope: string; address: string }

export interface GHeader { name: string; value: string }
export interface GPart {
  partId?: string; mimeType?: string; filename?: string; headers?: GHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GPart[];
}
export interface GMessage { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: GPart }
export interface GThread { id: string; snippet?: string; messages?: GMessage[] }
export interface GLabel { id: string; name: string; type?: string }
export interface GDraft { id: string; message: GMessage }

type Query = Record<string, string | number | string[] | undefined>;

/**
 * Gmail's interface calls the first inbox tab "Primary", but its search only
 * finds it under that name on some mailboxes: `category:primary` matched nothing
 * on one of four real accounts (11-19), where `category:personal` matched the
 * same mail as on the others. So the reliable name is sent whichever was written.
 */
export function normalizeQuery(q: string): string { return q.replace(/\bcategory:primary\b/gi, 'category:personal'); }
const META_HEADERS = ['From', 'To', 'Cc', 'Bcc', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'References', 'In-Reply-To', 'List-Id'];

export class GmailAccount {
  address = '';
  scope = '';
  /** Why the account cannot be used right now, or null. */
  down: string | null = null;
  lastPollAt: number | null = null;
  private access: { token: string; exp: number } | null = null;
  private labelCache: { at: number; labels: GLabel[] } | null = null;

  constructor(
    readonly alias: string,
    private readonly tokenPath: string,
    private readonly oauth: OAuthClient,
    private readonly fetchImpl: typeof fetch = fetch,
  ) { this.readTokenFile(); }

  /** Labels, drafts and sending need more than gmail.readonly. */
  get canModify(): boolean { return this.scope.split(/\s+/).some((s) => s === SCOPE_MODIFY || s === 'https://mail.google.com/'); }

  private readTokenFile(): string {
    const file = JSON.parse(readFileSync(this.tokenPath, 'utf8')) as TokenFile;
    this.address = file.address; this.scope = file.scope;
    return file.refreshToken;
  }

  private async accessToken(): Promise<string> {
    if (this.access && this.access.exp > Date.now() + 60_000) return this.access.token;
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.oauth.clientId, client_secret: this.oauth.clientSecret, refresh_token: this.readTokenFile(), grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json().catch(() => null) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    if (!res.ok || !body?.access_token) {
      throw new GmailError(`Google refused the stored credential for account "${this.alias}" (${body?.error ?? res.status}${body?.error_description ? `: ${body.error_description}` : ''}). The operator has to run: gmail-mcpl auth ${this.alias}`, res.status, body?.error ?? '');
    }
    this.access = { token: body.access_token, exp: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return this.access.token;
  }

  private async api<T>(method: string, path: string, opts: { query?: Query; body?: unknown; upload?: { type: string; bytes: Buffer } } = {}): Promise<T> {
    const url = new URL((opts.upload ? UPLOAD : API) + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined) continue;
      for (const item of Array.isArray(v) ? v : [String(v)]) url.searchParams.append(k, item);
    }
    const send = async () => this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, ...(opts.upload ? { 'content-type': opts.upload.type } : opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(opts.upload ? { body: opts.upload.bytes } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(opts.upload ? 300_000 : 60_000),
    });
    let res = await send();
    if (res.status === 401) { this.access = null; res = await send(); }
    // Gmail's per-minute quota (seen 11-19 while replaying a few hundred messages): wait and ask again.
    for (let wait = 5_000; (res.status === 429 || (res.status === 403 && /quota|rate limit/i.test(await res.clone().text()))) && wait <= 40_000; wait *= 2) {
      await new Promise((r) => setTimeout(r, wait));
      res = await send();
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => null) as { error?: { message?: string; status?: string } } | null)?.error;
      throw new GmailError(`Gmail (${this.alias}) ${method} ${path}: ${err?.message ?? `HTTP ${res.status}`}`, res.status, err?.status ?? '');
    }
    const answer = await res.text();
    return (answer ? JSON.parse(answer) : undefined) as T;
  }

  profile(): Promise<{ emailAddress: string; historyId: string }> { return this.api('GET', '/profile'); }

  /** Messages added since a history id, and the id to continue from. Throws GmailError 404 when the id is too old. */
  async history(startHistoryId: string): Promise<{ added: GMessage[]; historyId: string }> {
    const added = new Map<string, GMessage>();
    let historyId = startHistoryId;
    let pageToken: string | undefined;
    do {
      const r = await this.api<{ history?: Array<{ messagesAdded?: Array<{ message: GMessage }> }>; historyId?: string; nextPageToken?: string }>(
        'GET', '/history', { query: { startHistoryId, historyTypes: 'messageAdded', maxResults: 500, pageToken } });
      for (const h of r.history ?? []) for (const a of h.messagesAdded ?? []) added.set(a.message.id, a.message);
      historyId = r.historyId ?? historyId;
      pageToken = r.nextPageToken;
    } while (pageToken);
    return { added: [...added.values()], historyId };
  }

  async listMessages(q: string, maxResults: number, pageToken?: string): Promise<{ messages: Array<{ id: string; threadId: string }>; nextPageToken?: string }> {
    const r = await this.api<{ messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string }>('GET', '/messages', { query: { q: normalizeQuery(q), maxResults, pageToken } });
    return { messages: r.messages ?? [], nextPageToken: r.nextPageToken };
  }

  async listThreads(q: string, maxResults: number, pageToken?: string): Promise<{ threads: Array<{ id: string }>; nextPageToken?: string; estimate: number }> {
    const r = await this.api<{ threads?: Array<{ id: string }>; nextPageToken?: string; resultSizeEstimate?: number }>('GET', '/threads', { query: { q: normalizeQuery(q), maxResults, pageToken } });
    return { threads: r.threads ?? [], nextPageToken: r.nextPageToken, estimate: r.resultSizeEstimate ?? 0 };
  }

  getMessage(id: string, format: 'minimal' | 'metadata' | 'full'): Promise<GMessage> {
    return this.api('GET', `/messages/${id}`, { query: { format, ...(format === 'metadata' ? { metadataHeaders: META_HEADERS } : {}) } });
  }

  getThread(id: string, format: 'metadata' | 'full'): Promise<GThread> {
    return this.api('GET', `/threads/${id}`, { query: { format, ...(format === 'metadata' ? { metadataHeaders: META_HEADERS } : {}) } });
  }

  async attachment(messageId: string, attachmentId: string): Promise<Buffer> {
    const r = await this.api<{ data: string }>('GET', `/messages/${messageId}/attachments/${attachmentId}`);
    return Buffer.from(r.data, 'base64url');
  }

  async labels(): Promise<GLabel[]> {
    if (!this.labelCache || Date.now() - this.labelCache.at > 600_000) {
      this.labelCache = { at: Date.now(), labels: (await this.api<{ labels?: GLabel[] }>('GET', '/labels')).labels ?? [] };
    }
    return this.labelCache.labels;
  }

  modifyThread(id: string, addLabelIds: string[], removeLabelIds: string[]): Promise<GThread> {
    return this.api('POST', `/threads/${id}/modify`, { body: { addLabelIds, removeLabelIds } });
  }

  /** Save a message (RFC 822 bytes) as a new draft, or over an existing one. */
  saveDraft(mime: Buffer, threadId: string | undefined, draftId?: string): Promise<GDraft> {
    const [method, path] = draftId ? ['PUT', `/drafts/${draftId}`] : ['POST', '/drafts'];
    const message = threadId ? { threadId } : {};
    if (mime.length <= INLINE_MAX) return this.api(method, path, { body: { message: { ...message, raw: mime.toString('base64url') } } });
    const boundary = `gmail-mcpl-${Date.now().toString(36)}`;
    const bytes = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ message })}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      mime,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.api(method, path, { query: { uploadType: 'multipart' }, upload: { type: `multipart/related; boundary=${boundary}`, bytes } });
  }

  /** A draft with its message; `minimal` when only the message's id and labels are wanted. Throws GmailError 404 once it was sent or deleted. */
  getDraft(id: string, format: 'minimal' | 'full' = 'full'): Promise<GDraft> {
    return this.api('GET', `/drafts/${id}`, { query: { format } });
  }

  sendDraft(id: string): Promise<GMessage> { return this.api('POST', '/drafts/send', { body: { id } }); }

  /** Gone for good: Gmail does not move a deleted draft to Trash. */
  deleteDraft(id: string): Promise<void> { return this.api('DELETE', `/drafts/${id}`); }
}
