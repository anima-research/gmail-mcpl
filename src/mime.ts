/** Compose a plain-text message, with or without attached files, as the RFC 822 bytes Gmail takes. */
import { randomBytes } from 'node:crypto';

const ASCII = /^[\x20-\x7e]*$/;

/** An RFC 2047 encoded word (or several) for a header value that is not plain ASCII. */
export function encodeWord(text: string): string {
  if (ASCII.test(text)) return text;
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > 45) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ');
}

/** "Zoë <z@x.com>, a@b.com" with any non-ASCII display name encoded. */
export function encodeAddresses(value: string): string {
  return value.split(',').map((piece) => {
    const p = piece.trim();
    if (ASCII.test(p)) return p;
    const m = /^(.*)<([^>]+)>$/.exec(p);
    return m ? `${encodeWord(m[1].trim().replace(/^"|"$/g, ''))} <${m[2].trim()}>` : p;
  }).filter(Boolean).join(', ');
}

export interface OutFile { filename: string; mimeType: string; bytes: Buffer }
export interface Outgoing { from: string; to?: string; cc?: string; bcc?: string; subject: string; body: string; inReplyTo?: string; references?: string; files?: OutFile[] }

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json', xml: 'application/xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', svg: 'image/svg+xml',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', ics: 'text/calendar', eml: 'message/rfc822', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime',
};

export function mimeOfName(filename: string): string {
  return MIME_BY_EXT[/\.([a-z0-9]+)$/i.exec(filename)?.[1].toLowerCase() ?? ''] ?? 'application/octet-stream';
}

const wrap = (bytes: Buffer) => bytes.toString('base64').replace(/(.{76})/g, '$1\r\n');

function filePart(f: OutFile): string {
  const plain = f.filename.replace(/["\\\r\n]/g, '_');
  const ascii = ASCII.test(plain);
  // A name that is not plain ASCII: an encoded word for Content-Type, RFC 2231 for Content-Disposition.
  const star = encodeURIComponent(f.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return [
    `Content-Type: ${f.mimeType}; name="${ascii ? plain : encodeWord(plain)}"`,
    `Content-Disposition: attachment; ${ascii ? `filename="${plain}"` : `filename*=UTF-8''${star}`}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap(f.bytes),
  ].join('\r\n');
}

export function buildMime(m: Outgoing): Buffer {
  const headers = [
    `From: ${m.from}`,
    ...(m.to ? [`To: ${encodeAddresses(m.to)}`] : []),
    ...(m.cc ? [`Cc: ${encodeAddresses(m.cc)}`] : []),
    ...(m.bcc ? [`Bcc: ${encodeAddresses(m.bcc)}`] : []),
    `Subject: ${encodeWord(m.subject.replace(/[\r\n]+/g, ' '))}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references ? [`References: ${m.references}`] : []),
    'MIME-Version: 1.0',
  ];
  const text = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(Buffer.from(m.body.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n')))].join('\r\n');
  if (!m.files?.length) return Buffer.from(`${headers.join('\r\n')}\r\n${text}`);
  const boundary = `=_gmail-mcpl_${randomBytes(12).toString('hex')}`;
  const parts = [text, ...m.files.map(filePart)].map((p) => `--${boundary}\r\n${p}\r\n`).join('');
  return Buffer.from(`${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts}--${boundary}--\r\n`);
}
