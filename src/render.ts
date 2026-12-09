/**
 * Gmail messages as compact text for an agent.
 *
 * Pure: no I/O. A message is shown as its own text only: HTML becomes text, a
 * quoted earlier message at the end of a reply is cut (the thread already shows
 * it), long tracking links are shortened and invisible padding is removed.
 * `full` turns all of that off.
 */
import { convert } from 'html-to-text';
import type { GMessage, GPart } from './gmail.js';

// ── headers ──────────────────────────────────────────────────────────────────

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  try { return new TextDecoder(charset || 'utf-8').decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

/** RFC 2047 encoded words ("=?UTF-8?B?…?=") to text. */
export function decodeWords(value: string): string {
  return value.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=(\s+(?==\?[^?\s]+\?[bBqQ]\?))?/g, (_all, charset: string, enc: string, text: string) => {
    const bytes = enc.toLowerCase() === 'b'
      ? Buffer.from(text, 'base64')
      : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
    return decodeBytes(bytes, charset);
  });
}

function rawHeader(part: GPart | undefined, name: string): string {
  const lower = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

export function header(msg: GMessage, name: string): string {
  return decodeWords(rawHeader(msg.payload, name)).replace(/\s+/g, ' ').trim();
}

/** Every address in a header value, lower-cased. */
export function addressesOf(value: string): string[] {
  return [...new Set((value.match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []).map((a) => a.toLowerCase()))];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

// ── parts ────────────────────────────────────────────────────────────────────

export interface Attachment { index: number; filename: string; mimeType: string; size: number; attachmentId?: string; data?: string; inline: boolean }

function walk(part: GPart | undefined, visit: (p: GPart) => void): void {
  if (!part) return;
  visit(part);
  for (const child of part.parts ?? []) walk(child, visit);
}

/** Every part with a file name, numbered from 1 in message order. Images embedded in the text are marked inline. */
export function attachmentsOf(msg: GMessage): Attachment[] {
  const out: Attachment[] = [];
  walk(msg.payload, (p) => {
    if (!p.filename) return;
    const mimeType = (p.mimeType ?? 'application/octet-stream').toLowerCase();
    const inline = mimeType.startsWith('image/') && !!rawHeader(p, 'Content-ID') && !/^\s*attachment/i.test(rawHeader(p, 'Content-Disposition'));
    out.push({ index: out.length + 1, filename: decodeWords(p.filename), mimeType, size: p.body?.size ?? 0, attachmentId: p.body?.attachmentId, data: p.body?.data, inline });
  });
  return out;
}

function partText(part: GPart): string {
  const charset = /charset="?([^";\s]+)/i.exec(rawHeader(part, 'Content-Type'))?.[1];
  return decodeBytes(Buffer.from(part.body?.data ?? '', 'base64url'), charset);
}

export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
    ],
  });
}

/** The message's text: the text/plain part, else the text/html part converted. */
export function bodyOf(msg: GMessage): string {
  let plain: GPart | undefined;
  let html: GPart | undefined;
  walk(msg.payload, (p) => {
    if (p.filename || !p.body?.data) return;
    if (p.mimeType === 'text/plain') plain ??= p;
    else if (p.mimeType === 'text/html') html ??= p;
  });
  const text = plain ? partText(plain) : '';
  if (text.trim()) return text;
  return html ? htmlToText(partText(html)) : '';
}

// ── cleaning ─────────────────────────────────────────────────────────────────

const FORWARD = /^(-+\s*Forwarded message\s*-+|Begin forwarded message:)\s*$/i;
const quoted = (line: string) => line.startsWith('>') || !line.trim();

/**
 * Cut the earlier message a reply quotes at its end. Kept when the quote is a
 * forward (it is the content), when the writer answered inside it, or when
 * nothing of the writer's own would be left.
 */
export function trimQuoted(text: string): { text: string; trimmed: boolean } {
  const lines = text.split('\n');
  let cut = -1;
  for (let i = 0; i < lines.length && cut < 0; i++) {
    const line = lines[i].trim();
    if (FORWARD.test(line)) return { text, trimmed: false };
    // Outlook: a rule or "Original Message", then a From/Sent/Subject block; the rest is the quote.
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(line)) cut = i;
    else if (/^From:\s/.test(line) && lines.slice(i + 1, i + 6).some((l) => /^(Sent|Date):\s/.test(l.trim())) && lines.slice(i + 1, i + 8).some((l) => /^Subject:\s/.test(l.trim()))) cut = i > 0 && /^_{5,}$/.test(lines[i - 1].trim()) ? i - 1 : i;
    // Gmail and most others: "On <date> <who> wrote:" (sometimes wrapped onto two lines), then only ">" lines.
    else if (/^On\s.+/.test(line)) {
      const introEnd = /wrote:$/.test(line) ? i : /wrote:$/.test((lines[i + 1] ?? '').trim()) ? i + 1 : -1;
      if (introEnd >= 0 && lines.slice(introEnd + 1).some((l) => l.startsWith('>')) && lines.slice(introEnd + 1).every(quoted)) cut = i;
    }
  }
  if (cut < 0) {
    // A block of ">" lines at the very end with no introduction.
    let last = lines.length - 1;
    while (last >= 0 && !lines[last].trim()) last--;
    if (last >= 0 && lines[last].startsWith('>')) {
      let start = last;
      while (start > 0 && quoted(lines[start - 1])) start--;
      cut = start;
    }
  }
  if (cut < 0) return { text, trimmed: false };
  const own = lines.slice(0, cut).join('\n');
  return own.trim() ? { text: own, trimmed: true } : { text, trimmed: false };
}

/** Remove invisible padding, collapse blank runs and (unless keepUrls) shorten very long links. */
export function clean(text: string, keepUrls = false): string {
  let out = text.replace(/\r\n?/g, '\n').replace(/[​-‏­͏﻿⁠]/g, '').replace(/ /g, ' ');
  if (!keepUrls) {
    out = out.replace(/https?:\/\/[^\s<>()[\]"']{100,}/g, (url) => {
      try { const u = new URL(url); return `${u.origin}${u.pathname.slice(0, 40)}…`; } catch { return `${url.slice(0, 60)}…`; }
    });
  }
  return out.split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── summaries ────────────────────────────────────────────────────────────────

const CATEGORY: Record<string, string> = { CATEGORY_PERSONAL: 'primary', CATEGORY_SOCIAL: 'social', CATEGORY_PROMOTIONS: 'promotions', CATEGORY_UPDATES: 'updates', CATEGORY_FORUMS: 'forums' };

export function categoryOf(labelIds: readonly string[] | undefined): string | null {
  for (const id of labelIds ?? []) if (CATEGORY[id]) return CATEGORY[id];
  return null;
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function dateText(ms: number, timeZone: string, now = Date.now()): string {
  const year = (t: number) => new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric' }).format(t);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, ...(year(ms) !== year(now) ? { year: 'numeric' } : {}) }).format(ms);
  return parts.replace(/,/g, '');
}

export function timeOf(msg: GMessage): number {
  return Number(msg.internalDate) || Date.parse(header(msg, 'Date')) || 0;
}

function clip(s: string, max: number): string { return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s; }

/** "Alice Example <alice@x.com>" → "Alice Example <alice@x.com>", tidied; a bare address stays bare. */
function who(value: string): string { return value.replace(/"/g, '').trim() || '(unknown sender)'; }

export function fileList(atts: Attachment[]): string {
  const files = atts.filter((a) => !a.inline);
  if (!files.length) return '';
  return `${files.length} attachment${files.length > 1 ? 's' : ''} (${files.slice(0, 3).map((a) => `${a.filename} ${sizeText(a.size)}`).join(', ')}${files.length > 3 ? ', …' : ''})`;
}

/** Whether the account wrote this message and has, or has not, sent it. Empty for mail that came in. */
export function stateOf(msg: GMessage): string {
  return msg.labelIds?.includes('DRAFT') ? 'DRAFT, not sent' : msg.labelIds?.includes('SENT') ? 'sent' : '';
}

/** One line for lists: handle, date, sender, subject, start of the text. */
export function lineOf(msg: GMessage, alias: string, timeZone: string, extra: string[] = []): string {
  const snippet = clip(decodeEntities(msg.snippet ?? '').replace(/\s+/g, ' ').trim(), 100);
  const flags = [...(msg.labelIds?.includes('UNREAD') ? ['unread'] : []), ...(stateOf(msg) ? [stateOf(msg)] : []), ...extra];
  return [`${alias}/${msg.id}`, dateText(timeOf(msg), timeZone), who(header(msg, 'From')), `${header(msg, 'Subject') || '(no subject)'}${snippet ? ` — ${snippet}` : ''}`, ...flags].join(' · ');
}

export interface NewMail { text: string; tags: string[]; line: string }

/** A newly arrived message as a push: three short lines, and the tags a wake policy can route on. */
export function describeNewMail(msg: GMessage, alias: string, ownAddress: string, timeZone: string, wake: boolean, unchecked = false): NewMail {
  const atts = attachmentsOf(msg);
  const files = fileList(atts);
  const category = categoryOf(msg.labelIds);
  const snippet = clip(decodeEntities(msg.snippet ?? '').replace(/\s+/g, ' ').trim(), 200);
  const direct = addressesOf(header(msg, 'To')).includes(ownAddress.toLowerCase());
  const list = !!header(msg, 'List-Id');
  const handle = `${alias}/${msg.id}`;
  const details = [files, category ? `category ${category}` : '', list ? 'mailing list' : ''].filter(Boolean).join(' · ');
  const text = [
    `[gmail ${alias}] ${who(header(msg, 'From'))}: ${header(msg, 'Subject') || '(no subject)'}`,
    ...(snippet ? [`  "${snippet}"`] : []),
    `  ${details ? `${details} · ` : ''}gmail_read {id:"${handle}"}`,
    ...(unchecked ? ['  (not checked against your topic: the check could not be run, so this may not be yours)'] : []),
  ].join('\n');
  const tags = ['gmail:new-mail', wake ? 'gmail:wake' : 'gmail:quiet', `gmail:account:${alias}`,
    ...(category ? [`gmail:category:${category}`] : []), ...(files ? ['gmail:has-attachment'] : []), ...(direct ? ['gmail:direct'] : []), ...(list ? ['gmail:list'] : []), ...(unchecked ? ['gmail:unchecked'] : [])];
  return { text, tags, line: lineOf(msg, alias, timeZone, files ? [files] : []) };
}

export interface RenderOptions { alias: string; timeZone: string; full?: boolean; offset?: number; cap?: number; isReply?: boolean; /** The message is a draft with this handle. */ draft?: string }

/** One message in full: a header line, its own text, its attachments. */
export function renderMessage(msg: GMessage, o: RenderOptions): string {
  const handle = `${o.alias}/${msg.id}`;
  const to = addressesOf(`${header(msg, 'To')}, ${header(msg, 'Cc')}`);
  const head = `── ${handle} · ${dateText(timeOf(msg), o.timeZone)} · from ${who(header(msg, 'From'))}${to.length ? ` · to ${to.slice(0, 4).join(', ')}${to.length > 4 ? ` (+${to.length - 4})` : ''}` : ''}${msg.labelIds?.includes('UNREAD') ? ' · unread' : ''}${stateOf(msg) ? ` · ${stateOf(msg)}` : ''}${o.draft ? ` · ${o.draft}` : ''}`;
  let body = clean(bodyOf(msg), o.full);
  let trimmed = false;
  if (!o.full && (o.isReply ?? !!header(msg, 'In-Reply-To'))) {
    const t = trimQuoted(body);
    body = t.text.trim(); trimmed = t.trimmed;
  }
  const cap = o.cap ?? (o.full ? 30_000 : 6_000);
  const offset = o.offset ?? 0;
  const shown = body.slice(offset, offset + cap);
  const left = body.length - offset - shown.length;
  const atts = attachmentsOf(msg).filter((a) => o.full || !a.inline);
  return [
    head,
    shown || '(no text)',
    ...(left > 0 ? [`[${left} more characters: gmail_read {id:"${handle}", single:true, offset:${offset + shown.length}}]`] : []),
    ...(trimmed ? [`[quoted earlier message not shown; gmail_read {id:"${handle}", single:true, full:true} shows it]`] : []),
    ...(atts.length ? [`Attachments: ${atts.map((a) => `${a.index}. ${a.filename} (${a.mimeType}, ${sizeText(a.size)})`).join('  ')} — gmail_attachment {id:"${handle}", attachment:N}`] : []),
  ].join('\n');
}
