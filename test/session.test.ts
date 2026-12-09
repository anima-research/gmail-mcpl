import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McplConnection } from '@animalabs/mcpl-core';
import { clientForToken, loadConfig, mintToken, parseConfig, recipientAllowed } from '../src/config.js';
import { buildMime } from '../src/mime.js';
import { bearerOf, wsPathAllowed } from '../src/index.js';
import { Session } from '../src/session.js';
import { Store } from '../src/store.js';
import type { ToolContext } from '../src/tools.js';
import { FakeGmail, fakeAccount } from './fake.js';

/** The bookkeeper's own folder, as config `files` connects it to mail. */
const FILES = mkdtempSync(join(tmpdir(), 'gmail-mcpl-files-'));

const CLIENTS = {
  bookkeeper: { files: { files: FILES }, views: { work: { scope: 'label:finance', grants: ['read', 'triage', 'draft', 'send'], sendAllow: ['@acme.com', 'lari@example.org'] }, personal: { grants: ['read'] } } },
  reader: { views: { personal: {} } },
};
const ALL = { effectiveCapabilities: ['tools', 'pushEvents'] };

type Result = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };

async function connect(clientName: keyof typeof CLIENTS, policy: Record<string, unknown> | null = ALL) {
  const work = fakeAccount('work');
  const personalGmail = new FakeGmail(); personalGmail.address = 'home@example.net';
  const personal = fakeAccount('personal', personalGmail, true);
  const config = parseConfig({ clients: CLIENTS });
  const store = new Store(join(work.home, 'state'));
  const ctx: ToolContext = { config, accounts: new Map([['work', work.account], ['personal', personal.account]]), store, log: () => {} };
  const c2s = new PassThrough(); const s2c = new PassThrough();
  const session = new Session(McplConnection.fromStreams(c2s, s2c), ctx, config.clients[clientName], () => {});
  const client = McplConnection.fromStreams(s2c, c2s);
  void session.serve();
  const init = await client.sendRequest('initialize', { protocolVersion: '2024-11-05', capabilities: { experimental: { mcpl: { version: '0.5' } } }, clientInfo: { name: 'test', version: '0' } }) as { capabilities: { experimental: { mcpl: { featureSets: Array<{ name: string }> } } } };
  if (policy) await client.sendRequest('featureSets/update', policy);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.sendRequest('tools/call', { name, arguments: args }) as Result;
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? `<${c.type} ${c.mimeType}>`).join('\n'), content: r.content };
  };
  return { client, call, init, session, store, ctx, home: work.home, work: work.gmail, personal: personal.gmail, close: () => { c2s.end(); s2c.end(); } };
}

function thread(gmail: FakeGmail) {
  gmail.arrive({ id: 'm1', threadId: 't1', from: 'Acme Billing <billing@acme.com>', to: 'me@example.org', cc: 'lari@example.org', subject: 'Invoice 42', text: 'Please pay invoice 42 by Friday.', date: Date.UTC(2026, 10, 16, 17, 0), labels: ['INBOX', 'Label_1', 'CATEGORY_UPDATES'],
    attachments: [{ filename: 'inv42.txt', mimeType: 'text/plain', content: 'Invoice 42\nTotal: 100.00 EUR' }] });
  gmail.arrive({ id: 'm2', threadId: 't1', from: 'Acme Billing <billing@acme.com>', subject: 'Re: Invoice 42', date: Date.UTC(2026, 10, 18, 17, 0), labels: ['INBOX', 'UNREAD', 'Label_1'],
    text: 'A reminder.\n\nOn Mon, Nov 16, 2026 at 9:00 AM Acme Billing <billing@acme.com> wrote:\n> Please pay invoice 42 by Friday.', headers: { 'In-Reply-To': '<m1@mail.example>', References: '<m1@mail.example>' } });
}

test('a client is offered only what its views grant, and other accounts do not exist for it', async () => {
  const full = await connect('bookkeeper');
  assert.deepEqual(full.init.capabilities.experimental.mcpl.featureSets.map((f) => f.name).sort(), ['gmail.draft', 'gmail.events', 'gmail.read', 'gmail.send', 'gmail.triage']);
  assert.equal(((await full.client.sendRequest('tools/list', {})) as { tools: unknown[] }).tools.length, 9);
  full.close();

  const reader = await connect('reader');
  assert.deepEqual(reader.init.capabilities.experimental.mcpl.featureSets.map((f) => f.name).sort(), ['gmail.events', 'gmail.read']);
  const { tools } = await reader.client.sendRequest('tools/list', {}) as { tools: Array<{ name: string }> };
  assert.deepEqual(tools.map((t) => t.name), ['gmail_accounts', 'gmail_inbox', 'gmail_search', 'gmail_read', 'gmail_attachment']);
  assert.match((await reader.call('gmail_draft', { body: 'x', to: 'a@b.com', subject: 's' })).text, /Unknown tool/);
  const other = await reader.call('gmail_read', { id: 'work/m1' });
  assert.equal(other.error, true);
  assert.equal(other.text, 'No account "work". Yours: personal.');
  const accounts = await reader.call('gmail_accounts');
  assert.match(accounts.text, /^personal — home@example\.net\n {2}you may: read\n {2}pushed to you: in:inbox\n {2}wakes you: nothing\n {2}not read yet: 0$/);
  reader.close();
});

test('search lists conversations one line each; read shows each message\'s own text and clears it from the unseen list', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  s.store.addUnseen('bookkeeper', 'work', { id: 'm2', threadId: 't1', at: Date.now(), wake: true, line: 'work/m2 · …' });
  assert.match((await s.call('gmail_inbox')).text, /^work: 1 not read yet\n {2}! work\/m2 · …\npersonal: nothing new$/);

  const found = await s.call('gmail_search', { query: 'invoice', account: 'work' });
  assert.equal(found.text, 'work (me@example.org): 1 conversation\n  work/m2 · Wed 18 Nov 09:00 · Acme Billing <billing@acme.com> · Re: Invoice 42 — A reminder. On Mon, Nov 16, 2026 at 9:00 AM Acme Billing wrote: > Please pay invoice 42 by Friday. · unread · 2 messages');

  const read = await s.call('gmail_read', { id: 'work/m2' });
  assert.match(read.text, /^Invoice 42 — 2 messages, 1 sender — labels: INBOX, finance, UNREAD\n── work\/m1 · Mon 16 Nov 09:00 · from Acme Billing <billing@acme\.com> · to me@example\.org, lari@example\.org\nPlease pay invoice 42 by Friday\.\nAttachments: 1\. inv42\.txt/);
  assert.match(read.text, /── work\/m2 · Wed 18 Nov 09:00 .* · unread\nA reminder\.\n\[quoted earlier message not shown/);
  assert.equal(read.text.match(/Please pay invoice 42/g)?.length, 1, 'the quote of m1 inside m2 is not repeated');
  assert.equal(s.store.unseen('bookkeeper', 'work').length, 0);
  assert.ok(s.work.messages.get('m2')!.labelIds!.includes('UNREAD'), 'reading does not touch Gmail\'s unread flag');

  const att = await s.call('gmail_attachment', { id: 'work/m1', attachment: 'inv42' });
  assert.equal(att.text, 'inv42.txt (text/plain, 28 B)\nInvoice 42\nTotal: 100.00 EUR');
  assert.match((await s.call('gmail_attachment', { id: 'work/m1', attachment: 3 })).text, /No such attachment\. This message has: 1\. inv42\.txt/);
  assert.match((await s.call('gmail_read', { id: 'm2' })).text, /is not a message handle/);
  s.close();
});

test('labels change the conversation, only with the triage grant and only on an account connected for changes', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  s.personal.arrive({ id: 'p1', subject: 'Hi' });
  const done = await s.call('gmail_label', { id: 'work/m2', remove: ['unread', 'INBOX'], add: ['Finance'] });
  assert.equal(done.text, 'Done for the whole conversation. Its labels now: finance.');
  assert.deepEqual(s.work.messages.get('m1')!.labelIds, ['Label_1', 'CATEGORY_UPDATES']);
  assert.match((await s.call('gmail_label', { id: 'work/m2', add: ['taxes'] })).text, /No label "taxes" in "work"\. Its labels: finance;/);
  assert.match((await s.call('gmail_label', { id: 'work/m2', add: ['TRASH'] })).text, /not available/);
  assert.equal((await s.call('gmail_label', { id: 'personal/p1', add: ['STARRED'] })).text, 'You may not triage in "personal" (you may: read).');
  s.close();
});

test('a reply draft is threaded and addressed for the agent; sending is held to the allowed recipients', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  const saved = await s.call('gmail_draft', { reply_to: 'work/m1', reply_all: true, body: 'Paid today, reference 123.' });
  assert.match(saved.text, /^Draft saved in work \(me@example\.org\): work\/draft:r-1\n {2}to Acme Billing <billing@acme\.com> · cc lari@example\.org · subject "Re: Invoice 42" · a reply in that conversation\n {2}Nothing was sent\./);
  const draft = s.work.drafts.get('r-1')!;
  const h = (name: string) => draft.message.payload!.headers!.find((x) => x.name === name)?.value;
  assert.equal(draft.message.threadId, 't1');
  assert.equal(h('In-Reply-To'), '<m1@mail.example>');
  assert.equal(h('References'), '<m1@mail.example>');
  assert.equal(h('From'), 'me@example.org');
  assert.equal(draft.body, 'Paid today, reference 123.');

  const sent = await s.call('gmail_send', { draft: 'work/draft:r-1' });
  assert.match(sent.text, /^Sent from me@example\.org to billing@acme\.com, lari@example\.org: work\/sent-r-1$/);
  assert.equal(s.work.sent.length, 1);

  const outside = await s.call('gmail_draft', { account: 'work', to: 'someone@elsewhere.com, billing@acme.com', subject: 'Hello', body: 'Hi' });
  assert.match(outside.text, /work\/draft:r-2/);
  const refused = await s.call('gmail_send', { draft: 'work/draft:r-2' });
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not sent\. You may send from "work" only to: @acme\.com, lari@example\.org\. Not allowed: someone@elsewhere\.com\. The draft is still in Drafts/);
  assert.equal(s.work.sent.length, 1);
  assert.ok(s.work.drafts.has('r-2'));

  assert.equal((await s.call('gmail_draft', { account: 'personal', to: 'a@b.com', subject: 's', body: 'b' })).text, 'You may not draft in "personal" (you may: read).');
  assert.match((await s.call('gmail_draft', { to: 'a@b.com', subject: 's', body: 'b' })).text, /^Which account\? Give account\. Yours: work, personal\.$/);
  assert.match((await s.call('gmail_send', { draft: 'work/m1' })).text, /is not a draft handle/);
  s.ctx.accounts.delete('personal');
  assert.match((await s.call('gmail_accounts')).text, /\npersonal — not connected yet: the operator has to sign this account in$/);
  assert.equal((await s.call('gmail_search', { query: 'x', account: 'personal' })).text, 'Account "personal" is not connected yet: the operator has to sign it in.');
  s.close();
});

test('a draft carries files from the agent\'s folder and from mail; a replaced draft keeps them unless told otherwise', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  mkdirSync(join(FILES, 'boat'), { recursive: true });
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255, 254]);
  writeFileSync(join(FILES, 'boat', 'survey.pdf'), pdf);
  const fileParts = (id: string) => s.work.drafts.get(id)!.message.payload!.parts!.slice(1);
  const base = { account: 'work', to: 'billing@acme.com', subject: 'Survey' };

  const saved = await s.call('gmail_draft', { ...base, body: 'Both attached.', attach: ['files/boat/survey.pdf', { id: 'work/m1', attachment: 1 }] });
  assert.match(saved.text, /^Draft saved in work \(me@example\.org\): work\/draft:r-1\n {2}to billing@acme\.com · subject "Survey"\n {2}attached: survey\.pdf \(7 B\), inv42\.txt \(28 B\)\n {2}Nothing was sent\./);
  assert.deepEqual(fileParts('r-1').map((p) => [p.filename, p.mimeType]), [['survey.pdf', 'application/pdf'], ['inv42.txt', 'text/plain']]);
  assert.deepEqual(s.work.attachments.get(fileParts('r-1')[0].body!.attachmentId!), pdf);
  assert.equal(s.work.attachments.get(fileParts('r-1')[1].body!.attachmentId!)!.toString(), 'Invoice 42\nTotal: 100.00 EUR');
  assert.equal(s.work.drafts.get('r-1')!.body, 'Both attached.');

  // New wording, no word about the files: they stay.
  const reworded = await s.call('gmail_draft', { ...base, draft: 'work/draft:r-1', body: 'Both attached, as promised.' });
  assert.match(reworded.text, /^Draft replaced in work .*\n.*\n {2}attached: survey\.pdf \(7 B\), inv42\.txt \(28 B\)\n/);
  assert.equal(s.work.drafts.get('r-1')!.body, 'Both attached, as promised.');
  assert.deepEqual(s.work.attachments.get(fileParts('r-1')[0].body!.attachmentId!), pdf);

  const read = await s.call('gmail_read', { id: `work/${s.work.drafts.get('r-1')!.message.id}` });
  assert.match(read.text, /· from me@example\.org · to billing@acme\.com · DRAFT, not sent · work\/draft:r-1\nBoth attached, as promised\.\nAttachments: 1\. survey\.pdf \(application\/pdf, 7 B\) {2}2\. inv42\.txt \(text\/plain, 28 B\)/);

  const bare = await s.call('gmail_draft', { ...base, draft: 'work/draft:r-1', body: 'Nothing attached.', attach: [] });
  assert.doesNotMatch(bare.text, /attached:/);
  assert.equal(fileParts('r-1').length, 0);
  // One file given without the list around it.
  assert.match((await s.call('gmail_draft', { ...base, draft: 'work/draft:r-1', body: 'One attached.', attach: 'files/boat/survey.pdf' })).text, /\n {2}attached: survey\.pdf \(7 B\)\n/);

  const sent = await s.call('gmail_send', { draft: 'work/draft:r-1' });
  assert.equal(sent.text, 'Sent from me@example.org to billing@acme.com, with 1 attachment (survey.pdf 7 B): work/sent-r-1');
  s.close();
});

test('files are attached only from the agent\'s own folders, and a large message goes to Gmail as an upload', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  const base = { account: 'work', to: 'billing@acme.com', subject: 'Files', body: 'Attached.' };
  const outside = join(mkdtempSync(join(tmpdir(), 'gmail-mcpl-outside-')), 'secret.txt');
  writeFileSync(outside, 'secret');
  if (!existsSync(join(FILES, 'link.txt'))) symlinkSync(outside, join(FILES, 'link.txt'));
  const refused = async (attach: unknown) => { const r = await s.call('gmail_draft', { ...base, attach }); assert.equal(r.error, true); return r.text; };
  assert.equal(await refused(['notes/plan.md']), '"notes/plan.md" is not in a folder you can use with mail. Those are: files/.');
  assert.equal(await refused([`files/../${outside}`]), `"files/../${outside}" leads outside your folder "files".`);
  assert.equal(await refused(['files/link.txt']), '"files/link.txt" leads outside your folder "files".');
  assert.equal(await refused(['files/missing.pdf']), 'No file "files/missing.pdf" on disk.');
  assert.equal(await refused(['files']), 'No file "files" on disk.');
  assert.match(await refused([{ id: 'elsewhere/m1', attachment: 1 }]), /^No account "elsewhere"\./);
  assert.match(await refused([{ id: 'work/m1', attachment: 'nothing-like-it' }]), /^No such attachment\. This message has: 1\. inv42\.txt/);
  assert.equal(s.work.drafts.size, 0);

  const big = Buffer.alloc(4 * 1024 * 1024, 7);
  big[100] = 13; big[101] = 10; big[big.length - 1] = 45;
  writeFileSync(join(FILES, 'scan.pdf'), big);
  assert.match((await s.call('gmail_draft', { ...base, reply_to: 'work/m1', attach: ['files/scan.pdf'] })).text, /a reply in that conversation\n {2}attached: scan\.pdf \(4\.0 MB\)\n/);
  assert.ok(s.work.calls.includes('POST /upload/drafts'));
  const draft = s.work.drafts.get('r-1')!;
  assert.equal(draft.message.threadId, 't1');
  assert.equal(draft.body, 'Attached.');
  assert.ok(s.work.attachments.get(draft.message.payload!.parts![1].body!.attachmentId!)!.equals(big));
  assert.match((await s.call('gmail_draft', { ...base, draft: 'work/draft:r-1', body: 'Attached, again.' })).text, /^Draft replaced .*\n.*\n {2}attached: scan\.pdf \(4\.0 MB\)\n/);
  assert.ok(s.work.calls.includes('PUT /upload/drafts/r-1'));
  assert.ok(s.work.attachments.get(s.work.drafts.get('r-1')!.message.payload!.parts![1].body!.attachmentId!)!.equals(big));

  writeFileSync(join(FILES, 'film.mov'), Buffer.alloc(20 * 1024 * 1024, 1));
  assert.match(await refused(['files/film.mov']), /^With these files the message is 27\.\d MB: more than the 25 MB Gmail takes\. Nothing was saved\.$/);
  assert.equal(s.work.drafts.size, 1);
  s.close();
});

test('an attachment is saved into the agent\'s folder, whatever its type, and nowhere else', async () => {
  const s = await connect('bookkeeper');
  const zip = Buffer.from([0x50, 0x4b, 3, 4, 0, 255]);
  s.work.arrive({ id: 'z1', subject: 'Plans', text: 'See attached.', attachments: [{ filename: 'plans.zip', mimeType: 'application/zip', content: zip }] });
  assert.equal((await s.call('gmail_attachment', { id: 'work/z1', attachment: 1 })).text, 'plans.zip (application/zip, 6 B) cannot be shown as text or as an image. save_to saves it into your workspace.');
  assert.equal((await s.call('gmail_attachment', { id: 'work/z1', attachment: 1, save_to: 'files/in/' })).text, 'Saved plans.zip (application/zip, 6 B) as files/in/plans.zip.');
  assert.deepEqual(readFileSync(join(FILES, 'in', 'plans.zip')), zip);
  assert.equal((await s.call('gmail_attachment', { id: 'work/z1', attachment: 1, save_to: 'files/in' })).text, 'Saved plans.zip (application/zip, 6 B) as files/in/plans.zip, replacing the file that was there.');
  assert.equal((await s.call('gmail_attachment', { id: 'work/z1', attachment: 'plans', save_to: 'files/in/deep/er/p.zip' })).text, 'Saved plans.zip (application/zip, 6 B) as files/in/deep/er/p.zip.');
  assert.deepEqual(readFileSync(join(FILES, 'in', 'deep', 'er', 'p.zip')), zip);

  const elsewhere = mkdtempSync(join(tmpdir(), 'gmail-mcpl-outside-'));
  if (!existsSync(join(FILES, 'out'))) symlinkSync(elsewhere, join(FILES, 'out'));
  for (const [to, why] of [['files/../p.zip', 'leads outside your folder "files"'], ['files/out/p.zip', 'leads outside your folder "files"'], ['files/out/new/p.zip', 'leads outside your folder "files"'], ['elsewhere/p.zip', 'is not in a folder you can use with mail. Those are: files/']] as const) {
    const r = await s.call('gmail_attachment', { id: 'work/z1', attachment: 1, save_to: to });
    assert.equal(r.text, `"${to}" ${why}.`);
  }
  assert.deepEqual(readdirSync(elsewhere), []);
  s.close();

  // A client with no folder connected: nothing is read from disk or written to it.
  const r = await connect('reader');
  r.personal.arrive({ id: 'z2', subject: 'Plans', text: 'See attached.', attachments: [{ filename: 'plans.zip', mimeType: 'application/zip', content: zip }] });
  assert.equal((await r.call('gmail_attachment', { id: 'personal/z2', attachment: 1 })).text, 'plans.zip (application/zip, 6 B) cannot be shown as text or as an image. Its owner can open it in Gmail.');
  assert.equal((await r.call('gmail_attachment', { id: 'personal/z2', attachment: 1, save_to: 'files/p.zip' })).text, 'None of your folders is connected to mail, so a file can be neither attached from one nor saved to one. The operator sets that up.');
  r.close();
});

test('a draft can be deleted, for good; nothing else can', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  await s.call('gmail_draft', { account: 'work', to: 'billing@acme.com', subject: 'Hello', body: 'Hi' });
  assert.ok(s.work.drafts.has('r-1'));
  assert.equal((await s.call('gmail_delete_draft', { draft: 'work/draft:r-1' })).text, 'Deleted from the Drafts of work: "Hello" to billing@acme.com. It is gone for good.');
  assert.equal(s.work.drafts.size, 0);
  const again = await s.call('gmail_delete_draft', { draft: 'work/draft:r-1' });
  assert.equal(again.error, true);
  assert.equal(again.text, 'No draft work/draft:r-1 in Drafts: it was sent or deleted already.');
  assert.match((await s.call('gmail_delete_draft', { draft: 'work/m1' })).text, /is not a draft handle/);
  assert.equal((await s.call('gmail_delete_draft', { draft: 'personal/draft:r-1' })).text, 'You may not draft in "personal" (you may: read).');
  assert.ok(s.work.messages.has('m1'));
  s.close();
});

test('only a draft the agent saved itself gets a handle and can be deleted; what it saved is remembered across a restart', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  // The mailbox's owner writes a reply in Gmail and leaves it unsent.
  const byHand = buildMime({ from: 'me@example.org', to: 'billing@acme.com', subject: 'Re: Invoice 42', body: 'Half a thought' }).toString('base64url');
  await s.work.fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', { method: 'POST', body: JSON.stringify({ message: { raw: byHand, threadId: 't1' } }) });
  await s.call('gmail_draft', { reply_to: 'work/m2', body: 'Paid today.' });
  const open = (await s.call('gmail_read', { id: 'work/m1', all: true })).text;
  assert.match(open, /\n── work\/draftmsg-1 · .* · DRAFT, not sent\nHalf a thought/);
  assert.match(open, /\n── work\/draftmsg-2 · .* · DRAFT, not sent · work\/draft:r-2\nPaid today\./);

  const refused = await s.call('gmail_delete_draft', { draft: 'work/draft:r-1' });
  assert.equal(refused.error, true);
  assert.equal(refused.text, 'You can delete only a draft you saved yourself with gmail_draft, and work/draft:r-1 is not one. Whoever wrote it deletes it in Gmail.');
  assert.ok(s.work.drafts.has('r-1'));

  // A draft of the agent's that its owner deleted in Gmail is forgotten the next time a draft is looked at.
  await s.call('gmail_draft', { account: 'work', to: 'billing@acme.com', subject: 'Other', body: 'x' });
  assert.deepEqual(s.store.ownDrafts('bookkeeper', 'work'), ['r-2', 'r-3']);
  s.work.messages.delete(s.work.drafts.get('r-3')!.message.id); s.work.drafts.delete('r-3');
  await s.call('gmail_read', { id: 'work/m1' });
  // A server that starts again still knows which draft is the agent's.
  const later = new Store(join(s.home, 'state'));
  assert.deepEqual(later.ownDrafts('bookkeeper', 'work'), ['r-2']);
  assert.deepEqual(later.ownDrafts('reader', 'work'), []);
  // Replacing it keeps it the agent's; sending it ends that.
  await s.call('gmail_draft', { draft: 'work/draft:r-2', reply_to: 'work/m2', body: 'Paid today, reference 9.' });
  assert.deepEqual(s.store.ownDrafts('bookkeeper', 'work'), ['r-2']);
  await s.call('gmail_send', { draft: 'work/draft:r-2' });
  assert.deepEqual(s.store.ownDrafts('bookkeeper', 'work'), []);
  s.close();
});

test('a draft and a sent message are told apart wherever they are listed', async () => {
  const s = await connect('bookkeeper');
  thread(s.work);
  await s.call('gmail_draft', { reply_to: 'work/m2', body: 'Paid today.' });
  const listed = async () => (await s.call('gmail_search', { query: 'invoice', account: 'work' })).text.split('\n')[1];
  assert.match(await listed(), /^ {2}work\/draftmsg-1 · .* · me@example\.org · Re: Invoice 42 — Paid today\. · unread · DRAFT, not sent · 3 messages$/);
  const open = (await s.call('gmail_read', { id: 'work/m1' })).text;
  assert.match(open, /\n── work\/draftmsg-1 · .* · from me@example\.org · to billing@acme\.com · DRAFT, not sent · work\/draft:r-1\nPaid today\./);
  assert.doesNotMatch(open, /── work\/m[12] .*(DRAFT|sent)/);
  assert.match((await s.call('gmail_read', { id: 'work/draftmsg-1', single: true })).text, /· DRAFT, not sent · work\/draft:r-1\n/);

  // Mail that arrives after the draft was written: the conversation still says it holds one.
  s.work.arrive({ id: 'm3', threadId: 't1', from: 'Acme Billing <billing@acme.com>', subject: 'Re: Invoice 42', text: 'Second reminder.', date: Date.UTC(2026, 10, 20, 17, 0), labels: ['INBOX'] });
  assert.match(await listed(), /^ {2}work\/m3 · .* · 4 messages · holds a DRAFT, not sent$/);

  await s.call('gmail_send', { draft: 'work/draft:r-1' });
  const after = (await s.call('gmail_read', { id: 'work/m1', all: true })).text;
  assert.match(after, /\n── work\/sent-r-1 · .* · from me@example\.org · to billing@acme\.com · sent\nPaid today\./);
  assert.doesNotMatch(after, /DRAFT/);
  assert.doesNotMatch(await listed(), /DRAFT/);
  s.close();
});

test('send allow-list: exact address, whole domain, or everyone', () => {
  assert.equal(recipientAllowed(['@acme.com'], 'Billing@Acme.com'), true);
  assert.equal(recipientAllowed(['@acme.com'], 'x@notacme.com'), false);
  assert.equal(recipientAllowed(['@acme.com'], 'x@acme.com.evil.org'), false);
  assert.equal(recipientAllowed(['lari@example.org'], 'lari@example.org'), true);
  assert.equal(recipientAllowed([], 'lari@example.org'), false);
  assert.equal(recipientAllowed(['*'], 'anyone@anywhere.io'), true);
});

test('pushes need the host to have granted gmail.events; tools refuse a feature set the host turned off', async () => {
  const spec = { text: '[gmail work] x', tags: ['gmail:new-mail'], eventId: 'e1', origin: {} };
  const none = await connect('bookkeeper', null);
  none.session.push(spec);
  const off = await connect('bookkeeper', { effectiveCapabilities: ['tools'], disabled: ['gmail.send'] });
  off.session.push(spec);
  thread(off.work);
  assert.match((await off.call('gmail_send', { draft: 'work/draft:r-1' })).text, /feature set gmail\.send is not enabled/);
  assert.equal((await off.call('gmail_accounts')).error, false);
  const on = await connect('bookkeeper');
  on.session.push(spec);
  const msg = await on.client.nextMessage();
  assert.equal(msg.type === 'request' && msg.request.method, 'push/event');
  assert.deepEqual((msg.type === 'request' ? msg.request.params as { featureSet: string; tags: string[] } : null)?.tags, ['gmail:new-mail']);
  // Nothing was queued for the other two: their next message would be this ping's answer, not a push.
  for (const s of [none, off]) assert.deepEqual(await s.client.sendRequest('ping', {}), {});
  none.close(); off.close(); on.close();
});

test('a client token is stored as a hash, in a private file, and only the real token opens the door', () => {
  const home = mkdtempSync(join(tmpdir(), 'gmail-mcpl-cfg-'));
  const token = mintToken('bookkeeper', home);
  const file = join(home, 'config.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes(token));
  const config = loadConfig(home);
  assert.equal(clientForToken(config, token)?.name, 'bookkeeper');
  assert.equal(clientForToken(config, `${token}x`), null);
  assert.equal(clientForToken(config, ''), null);
  const second = mintToken('bookkeeper', home);
  assert.equal(clientForToken(loadConfig(home), token), null, 'a new token replaces the old one');
  assert.equal(clientForToken(loadConfig(home), second)?.name, 'bookkeeper');
  assert.equal(bearerOf({ authorization: `Bearer ${token}` }, '/mcpl'), token);
  assert.equal(bearerOf({}, `/mcpl?token=${token}`), token);
  assert.equal(wsPathAllowed('/mcpl/'), true);
  assert.equal(wsPathAllowed('/admin'), false);
});

test('a config that names an unknown grant or a bad alias is refused with its place', () => {
  assert.throws(() => parseConfig({ clients: { a: { views: { work: { grants: ['read', 'delete'] } } } } }), /clients\.a\.views\.work\.grants: only read, triage, draft, send/);
  assert.throws(() => parseConfig({ clients: { a: { files: { files: 'relative/dir' } } } }), /clients\.a\.files\.files: a folder name/);
  assert.deepEqual(parseConfig({ clients: { a: { files: { notes: '/srv/a/notes' } } } }).clients.a.files, { notes: '/srv/a/notes' });
  assert.throws(() => parseConfig({ clients: { a: { views: { 'My Mail': {} } } } }), /clients\.a\.views\.My Mail: an account alias/);
  const c = parseConfig({ clients: { a: { views: { work: {} } } } });
  assert.deepEqual(c.clients.a.views.work, { push: true, scope: 'in:inbox', topic: null, categories: ['primary', 'updates'], wake: null, grants: ['read'], sendAllow: [] });
  const t = parseConfig({ clients: { a: { views: { work: { topic: ' the boat ', wake: true, categories: ['primary'] } } } } });
  assert.deepEqual([t.clients.a.views.work.topic, t.clients.a.views.work.wake, t.clients.a.views.work.categories], ['the boat', '*', ['primary']]);
  assert.equal(t.classifier.model, 'claude-opus-5-5');
  assert.throws(() => parseConfig({ clients: { a: { views: { work: { topic: 'x', scope: 'in:inbox' } } } } }), /give topic \(a model decides\) or scope \(a Gmail query decides\), not both/);
  assert.throws(() => parseConfig({ clients: { a: { views: { work: { topic: 'x', categories: ['spam'] } } } } }), /categories: only primary, updates, forums, promotions, social/);
});
