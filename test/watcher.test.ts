import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Watcher, type PushSpec } from '../src/watcher.js';
import { header } from '../src/render.js';
import { fakeAccount } from './fake.js';

function setup(clients: Record<string, unknown>) {
  const { account, gmail, home } = fakeAccount('work');
  const config = parseConfig({ clients });
  const store = new Store(join(home, 'state'));
  const pushes: Array<{ client: string; spec: PushSpec }> = [];
  const watcher = new Watcher(new Map([['work', account]]), config, store, () => {}, (client, spec) => pushes.push({ client, spec }));
  // Queries in these tests: "finance" finds subjects with "invoice"; "boss" finds mail from the boss; "in:inbox" finds the inbox.
  gmail.match = (q, m) => (q === 'finance' ? /invoice/i.test(header(m, 'Subject')) : q === 'boss' ? /boss@/.test(header(m, 'From')) : q === 'in:inbox' ? !!m.labelIds?.includes('INBOX') : false);
  return { account, gmail, store, pushes, watcher };
}

test('each client gets only the new mail in its own view, tagged by its own wake filter', async () => {
  const { gmail, store, pushes, watcher } = setup({
    bookkeeper: { views: { work: { scope: 'finance', wake: 'finance' } } },
    assistant: { views: { work: { wake: 'boss' } } },
    stranger: { views: { personal: {} } },
  });
  gmail.arrive({ id: 'old', subject: 'Invoice from before the server started' });
  await watcher.poll('work');
  assert.equal(pushes.length, 0, 'the first poll only records where to start');

  gmail.arrive({ id: 'inv', subject: 'Invoice 42', from: 'billing@acme.com' });
  gmail.arrive({ id: 'chat', subject: 'Lunch?', from: 'Bob <bob@x.com>' });
  gmail.arrive({ id: 'boss', subject: 'Call me', from: 'The Boss <boss@corp.com>' });
  await watcher.poll('work');

  const got = (client: string) => pushes.filter((p) => p.client === client).map((p) => `${p.spec.origin.message}:${p.spec.tags[1]}`).sort();
  assert.deepEqual(got('bookkeeper'), ['inv:gmail:wake']);
  assert.deepEqual(got('assistant'), ['boss:gmail:wake', 'chat:gmail:quiet', 'inv:gmail:quiet']);
  assert.deepEqual(got('stranger'), []);
  assert.deepEqual(store.unseen('bookkeeper', 'work').map((i) => i.id), ['inv']);
  assert.equal(store.unseen('assistant', 'work').length, 3);

  pushes.length = 0;
  await watcher.poll('work'); await watcher.poll('work'); await watcher.poll('work');
  assert.equal(pushes.length, 0, 'nothing is pushed twice');
});

test('drafts, sent mail and spam are not incoming mail', async () => {
  const { gmail, pushes, watcher } = setup({ assistant: { views: { work: { scope: 'finance' } } } });
  await watcher.poll('work');
  gmail.arrive({ id: 'd', subject: 'Invoice draft', labels: ['DRAFT'] });
  gmail.arrive({ id: 's', subject: 'Invoice sent', labels: ['SENT'] });
  gmail.arrive({ id: 'x', subject: 'Invoice!!!', labels: ['SPAM'] });
  gmail.arrive({ id: 'self', subject: 'Invoice to myself', labels: ['SENT', 'INBOX'] });
  await watcher.poll('work');
  assert.deepEqual(pushes.map((p) => p.spec.origin.message), ['self']);
});

test('a message Gmail search has not indexed yet is asked about again, and found once', async () => {
  const { gmail, pushes, watcher } = setup({ bookkeeper: { views: { work: { scope: 'finance' } } } });
  await watcher.poll('work');
  const real = gmail.match;
  gmail.match = () => false; // search lags behind arrival
  gmail.arrive({ id: 'late', subject: 'Invoice 7' });
  await watcher.poll('work');
  assert.equal(pushes.length, 0);
  gmail.match = real;
  await watcher.poll('work');
  await watcher.poll('work');
  assert.deepEqual(pushes.map((p) => p.spec.origin.message), ['late']);
});

test('no new mail costs one call per poll, and none of them is a search', async () => {
  const { gmail, watcher } = setup({ bookkeeper: { views: { work: { scope: 'finance', wake: 'boss' } } } });
  await watcher.poll('work');
  gmail.calls.length = 0;
  await watcher.poll('work');
  assert.deepEqual(gmail.calls, ['GET /history']);
});

test('a history position Gmail no longer keeps restarts from now instead of failing forever', async () => {
  const { gmail, store, pushes, watcher } = setup({ bookkeeper: { views: { work: { scope: 'finance' } } } });
  await watcher.poll('work');
  gmail.arrive({ id: 'gap', subject: 'Invoice in the gap' });
  gmail.expiredBelow = gmail.historyId - 1; // the position the server holds is gone
  await watcher.poll('work');
  assert.equal(pushes.length, 0);
  assert.equal(store.historyId('work'), String(gmail.historyId));
  gmail.arrive({ id: 'after', subject: 'Invoice after' });
  await watcher.poll('work');
  assert.deepEqual(pushes.map((p) => p.spec.origin.message), ['after']);
});

test('a refused sign-in is announced once to the clients of that account, and so is its recovery', async () => {
  const { account, gmail, pushes, watcher } = setup({ bookkeeper: { views: { work: {} } }, stranger: { views: { personal: {} } } });
  await watcher.poll('work');
  (account as unknown as { access: null }).access = null; // the cached access token ran out
  gmail.refuse = 'invalid_grant';
  await watcher.poll('work'); await watcher.poll('work');
  assert.deepEqual(pushes.map((p) => `${p.client}:${p.spec.tags[0]}`), ['bookkeeper:gmail:account-down']);
  assert.match(pushes[0].spec.text, /gmail-mcpl auth work/);
  assert.match(account.down ?? '', /invalid_grant/);
  gmail.refuse = null;
  await watcher.poll('work');
  assert.deepEqual(pushes.map((p) => p.spec.tags[0]), ['gmail:account-down', 'gmail:account-up']);
  assert.equal(account.down, null);
});

test('a message that is gone before it is fetched is dropped, and the mail after it still arrives', async () => {
  const { gmail, got, watcher } = topicSetup((_d, keys) => keys.filter((k) => k === 'bosun'));
  await watcher.poll('work');
  gmail.arrive({ id: 'gone', subject: 'Deleted within the minute' });
  gmail.messages.delete('gone'); // history still lists it; fetching it is a 404
  gmail.arrive({ id: 'next', subject: 'Survey report', text: 'Attached.' });
  await watcher.poll('work');
  assert.deepEqual(got('bosun'), ['next:gmail:wake']);
  gmail.arrive({ id: 'later', subject: 'Slip agreement', text: 'Please sign.' });
  await watcher.poll('work');
  assert.deepEqual(got('bosun'), ['later:gmail:wake', 'next:gmail:wake']);
});

function topicSetup(answer: (digest: string, keys: string[]) => string[] | Error) {
  const { account, gmail, home } = fakeAccount('work');
  const config = parseConfig({ clients: {
    bosun: { views: { work: { topic: 'anything about the boat', wake: true, categories: ['primary', 'updates', 'forums'] } } },
    bookkeeper: { views: { work: { topic: 'bills and receipts' } } },
    plain: { views: { work: { scope: 'in:inbox' } } },
    silent: { views: { work: { push: false } } },
  } });
  const store = new Store(join(home, 'state'));
  const pushes: Array<{ client: string; spec: PushSpec }> = [];
  const asked: Array<{ digest: string; keys: string[] }> = [];
  const watcher = new Watcher(new Map([['work', account]]), config, store, () => {}, (client, spec) => pushes.push({ client, spec }), async (digest, topics) => {
    const keys = topics.map((t) => t.key);
    asked.push({ digest, keys });
    const r = answer(digest, keys);
    if (r instanceof Error) throw r;
    return new Set(r);
  });
  gmail.match = (q, m) => q === 'in:inbox' && !!m.labelIds?.includes('INBOX');
  const got = (client: string) => pushes.filter((p) => p.client === client).map((p) => `${p.spec.origin.message}:${p.spec.tags[1]}`).sort();
  return { gmail, pushes, asked, watcher, got };
}

test('a topic view is decided by the model, for a sender nobody listed, with one question per message', async () => {
  const { gmail, asked, watcher, got } = topicSetup((digest, keys) => keys.filter((k) => (k === 'bosun' ? /haul-?out/i.test(digest) : /\$\d/.test(digest))));
  await watcher.poll('work');
  gmail.arrive({ id: 'yard', from: 'New Yard <office@never-seen-before.example>', subject: 'Your quote', text: 'Haul-out and bottom job: $4200. Valid 30 days.', labels: ['INBOX', 'CATEGORY_UPDATES'] });
  gmail.arrive({ id: 'chat', from: 'Bob <bob@x.com>', subject: 'Lunch?', text: 'Thursday?' });
  gmail.arrive({ id: 'promo', subject: 'Boat show haul-out deals $99', text: 'Haul-out sale', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] });
  gmail.arrive({ id: 'list', subject: 'Re: haul-out tips', text: 'In my experience a haul-out…', labels: ['INBOX', 'CATEGORY_FORUMS'] });
  await watcher.poll('work');
  assert.deepEqual(got('bosun'), ['list:gmail:wake', 'yard:gmail:wake']);
  assert.deepEqual(got('bookkeeper'), ['yard:gmail:quiet']);
  assert.deepEqual(got('silent'), [], 'a view with push off gets nothing');
  assert.deepEqual(got('plain'), ['chat:gmail:quiet', 'list:gmail:quiet', 'promo:gmail:quiet', 'yard:gmail:quiet'], 'a scope view beside them is unaffected');
  assert.deepEqual(asked.map((a) => a.keys.join('+')).sort(), ['bosun', 'bosun+bookkeeper', 'bosun+bookkeeper'], 'promotions are never shown to the model; forums only for the view that includes them');
  assert.match(asked.find((a) => /never-seen-before/.test(a.digest))!.digest, /^From: New Yard <office@never-seen-before\.example>\nTo: me@example\.org\nSubject: Your quote\nGmail category: updates\n\nHaul-out and bottom job/);
  await watcher.poll('work'); await watcher.poll('work');
  assert.equal(asked.length, 3, 'a decided message is not asked about again');
});

test('when the model cannot be reached the message is asked about again, and pushed unchecked rather than lost', async () => {
  let down = true;
  const { gmail, pushes, asked, watcher, got } = topicSetup((_d, keys) => (down ? new Error('overloaded') : keys.filter((k) => k === 'bosun')));
  await watcher.poll('work');
  gmail.arrive({ id: 'a', subject: 'Survey report', text: 'Attached.' });
  await watcher.poll('work');
  assert.deepEqual(got('bosun'), []);
  down = false;
  await watcher.poll('work');
  assert.deepEqual(got('bosun'), ['a:gmail:wake']);
  assert.deepEqual(got('bookkeeper'), []);

  down = true;
  gmail.arrive({ id: 'b', subject: 'Slip agreement', text: 'Please sign.' });
  await watcher.poll('work'); await watcher.poll('work');
  assert.equal(pushes.filter((p) => p.spec.origin.message === 'b' && p.client !== 'plain').length, 0);
  await watcher.poll('work');
  const unchecked = pushes.filter((p) => p.spec.origin.message === 'b' && p.client === 'bookkeeper');
  assert.equal(unchecked.length, 1);
  assert.ok(unchecked[0].spec.tags.includes('gmail:unchecked'));
  assert.match(unchecked[0].spec.text, /not checked against your topic/);
  assert.equal(asked.length, 5);
});
