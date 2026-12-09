import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressesOf, attachmentsOf, bodyOf, clean, decodeWords, describeNewMail, renderMessage, trimQuoted } from '../src/render.js';
import { buildMime, encodeWord, mimeOfName } from '../src/mime.js';
import { normalizeQuery } from '../src/gmail.js';
import { mail } from './fake.js';

const TZ = 'America/Los_Angeles';

test('encoded header words decode, including two adjacent ones', () => {
  assert.equal(decodeWords('=?UTF-8?B?WsO2w6s=?= <z@x.com>'), 'Zöë <z@x.com>');
  assert.equal(decodeWords('=?UTF-8?Q?Rechnung_f=C3=BCr?= =?UTF-8?Q?_Oktober?='), 'Rechnung für Oktober');
  assert.equal(decodeWords('plain subject'), 'plain subject');
});

test('the text part wins; an HTML-only message is converted, without images or repeated link targets', () => {
  assert.equal(bodyOf(mail({ id: 'a', text: 'plain version', html: '<p>html version</p>' })).trim(), 'plain version');
  const html = bodyOf(mail({ id: 'b', html: '<div><p>Your invoice is ready.</p><img src="https://x/pixel.gif"><p><a href="https://pay.example/i/1">Pay now</a> or visit <a href="https://pay.example">https://pay.example</a></p></div>' }));
  assert.match(html, /Your invoice is ready\./);
  assert.match(html, /Pay now \[https:\/\/pay\.example\/i\/1\]/);
  assert.doesNotMatch(html, /pixel\.gif/);
  assert.equal(html.match(/https:\/\/pay\.example(?!\/)/g)?.length, 1);
});

test('a quoted earlier message at the end of a reply is cut', () => {
  const gmailStyle = 'Sounds good, Thursday works.\n\nOn Tue, Nov 17, 2026 at 2:02 PM Bob <bob@x.com> wrote:\n> Can we meet Thursday?\n> \n> Bob';
  assert.deepEqual(trimQuoted(gmailStyle), { text: 'Sounds good, Thursday works.\n', trimmed: true });
  const wrapped = 'Yes.\n\nOn Tue, Nov 17, 2026 at 2:02 PM Bob Example <bob@x.com>\nwrote:\n\n> Can we?';
  assert.equal(trimQuoted(wrapped).text.trim(), 'Yes.');
  const outlook = 'Approved.\n\n________________________________\nFrom: Bob <bob@x.com>\nSent: Tuesday, November 17, 2026 2:02 PM\nTo: Alice\nSubject: Budget\n\nPlease approve.';
  assert.equal(trimQuoted(outlook).text.trim(), 'Approved.');
  const bare = 'Thanks!\n\n> earlier line\n> another';
  assert.equal(trimQuoted(bare).text.trim(), 'Thanks!');
});

test('a quote is kept when it is the content', () => {
  const forward = 'FYI\n\n---------- Forwarded message ---------\nFrom: Bob <bob@x.com>\nDate: Tue, Nov 17, 2026\nSubject: Invoice\n\nThe invoice text.';
  assert.equal(trimQuoted(forward).trimmed, false);
  const interleaved = 'On Tue, Nov 17, 2026 at 2:02 PM Bob <bob@x.com> wrote:\n> Can we meet Thursday?\nYes.\n> And Friday?\nNo.';
  assert.equal(trimQuoted(interleaved).trimmed, false);
  const onlyQuote = '> everything here is quoted\n> nothing of the writer';
  assert.equal(trimQuoted(onlyQuote).trimmed, false);
  assert.equal(trimQuoted('On the other hand, I disagree.\nOn reflection we wrote:\nnothing quoted here').trimmed, false);
});

test('clean removes invisible padding and shortens very long links unless asked not to', () => {
  const long = `https://click.example.com/track/${'a'.repeat(150)}?u=1`;
  const out = clean(`Hi‌‌­ there friend\n\n\n\n${long}\n`);
  assert.match(out, /^Hi there friend\n\nhttps:\/\/click\.example\.com\/track\/a+…$/);
  assert.ok(out.length < 120);
  assert.ok(clean(long, true).includes(long));
});

test('a message is rendered as its own text, with files listed and embedded images left out', () => {
  const m = mail({
    id: 'm2', threadId: 't1', subject: 'Re: Invoice', text: 'Paid today.\n\nOn Mon, Nov 16, 2026 at 9:00 AM Me <me@example.org> wrote:\n> Please pay.',
    headers: { 'In-Reply-To': '<m1@mail.example>' },
    attachments: [{ filename: 'receipt.pdf', mimeType: 'application/pdf', content: 'x'.repeat(2048) }, { filename: 'logo.png', mimeType: 'image/png', content: 'png', contentId: 'logo' }],
  });
  const out = renderMessage(m, { alias: 'work', timeZone: TZ });
  assert.match(out, /^── work\/m2 · Wed 18 Nov 12:00 · from Alice Example <alice@example\.com> · to me@example\.org · unread\nPaid today\./);
  assert.match(out, /quoted earlier message not shown/);
  assert.doesNotMatch(out, /Please pay/);
  assert.match(out, /Attachments: 1\. receipt\.pdf \(application\/pdf, 2 KB\) — gmail_attachment/);
  assert.doesNotMatch(out, /logo\.png/);
  const full = renderMessage(m, { alias: 'work', timeZone: TZ, full: true });
  assert.match(full, /> Please pay\./);
  assert.match(full, /2\. logo\.png/);
  assert.equal(attachmentsOf(m).map((a) => a.inline).join(), 'false,true');
});

test('a long message is cut with the call that continues it', () => {
  const out = renderMessage(mail({ id: 'big', text: 'word '.repeat(3000) }), { alias: 'work', timeZone: TZ });
  assert.match(out, /\[\d+ more characters: gmail_read \{id:"work\/big", single:true, offset:6000\}\]/);
});

test('a new message becomes a three-line push with tags a wake policy can route on', () => {
  const m = mail({ id: 'n1', from: '"Acme Billing" <billing@acme.com>', subject: 'Invoice 42', text: 'Your invoice for October is attached.',
    labels: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'], headers: { 'List-Id': '<billing.acme.com>' },
    attachments: [{ filename: 'inv42.pdf', mimeType: 'application/pdf', content: 'pdf' }] });
  const push = describeNewMail(m, 'work', 'me@example.org', TZ, true);
  assert.equal(push.text, '[gmail work] Acme Billing <billing@acme.com>: Invoice 42\n  "Your invoice for October is attached."\n  1 attachment (inv42.pdf 3 B) · category updates · mailing list · gmail_read {id:"work/n1"}');
  assert.deepEqual(push.tags, ['gmail:new-mail', 'gmail:wake', 'gmail:account:work', 'gmail:category:updates', 'gmail:has-attachment', 'gmail:direct', 'gmail:list']);
  assert.ok(describeNewMail(m, 'work', 'someone-else@example.org', TZ, false).tags.includes('gmail:quiet'));
});

test('addresses are found in any header form', () => {
  assert.deepEqual(addressesOf('"Doe, Jane" <Jane@X.com>, bob@y.org, Bob <bob@y.org>'), ['jane@x.com', 'bob@y.org']);
});

test('a composed message carries encoded headers and its text', () => {
  const raw = buildMime({ from: 'me@example.org', to: 'Zoë <z@x.com>, a@b.com', subject: 'Rechnung für Oktober', body: 'Grüße,\nme', inReplyTo: '<m1@mail.example>', references: '<m0@mail.example> <m1@mail.example>' }).toString('utf8');
  const [head, body] = raw.split('\r\n\r\n');
  assert.match(head, /^From: me@example\.org\r\nTo: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <z@x\.com>, a@b\.com\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(head, /In-Reply-To: <m1@mail\.example>\r\nReferences: <m0@mail\.example> <m1@mail\.example>/);
  assert.equal(decodeWords(/Subject: (.*)/.exec(head)![1].trim()), 'Rechnung für Oktober');
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), 'Grüße,\r\nme');
  assert.equal(decodeWords(encodeWord('ж'.repeat(60))), 'ж'.repeat(60));
});

test('a composed message with files is multipart: the text first, then each file under its name', () => {
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255, 254, 10, 13]);
  const raw = buildMime({ from: 'me@example.org', to: 'a@b.com', subject: 'Survey', body: 'Attached.', files: [
    { filename: 'survey "final".pdf', mimeType: mimeOfName('survey.PDF'), bytes: pdf },
    { filename: 'Übersicht (März).xlsx', mimeType: mimeOfName('Übersicht (März).xlsx'), bytes: Buffer.from('x') },
  ] }).toString('utf8');
  const boundary = /\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/mixed; boundary="([^"]+)"\r\n\r\n/.exec(raw)![1];
  const parts = raw.split(`--${boundary}`);
  assert.equal(parts.length, 5);
  assert.equal(parts[4], '--\r\n');
  assert.match(parts[1], /^\r\nContent-Type: text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\nQXR0YWNoZWQu\r\n$/);
  assert.match(parts[2], /^\r\nContent-Type: application\/pdf; name="survey _final_\.pdf"\r\nContent-Disposition: attachment; filename="survey _final_\.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n/);
  assert.deepEqual(Buffer.from(parts[2].split('\r\n\r\n')[1], 'base64'), pdf);
  assert.match(parts[3], /Content-Type: application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet; name="=\?UTF-8\?B\?/);
  assert.equal(decodeURIComponent(/filename\*=UTF-8''(\S+)/.exec(parts[3])![1]), 'Übersicht (März).xlsx');
  assert.doesNotMatch(/filename\*=UTF-8''(\S+)/.exec(parts[3])![1], /[()]/);
  assert.equal(mimeOfName('notes'), 'application/octet-stream');
});

test('"category:primary" is sent to Gmail under the name its search always knows', () => {
  assert.equal(normalizeQuery('in:inbox (category:primary OR Category:Primary) -category:promotions'), 'in:inbox (category:personal OR category:personal) -category:promotions');
  assert.equal(normalizeQuery('subject:"category:primarys" label:primary'), 'subject:"category:primarys" label:primary');
});
