// Tests for the Pages Functions (newsletter, unsubscribe, Pro code redemption) against real SQLite databases built from
// the migrations (Node's built-in node:sqlite stands in for D1). The shared "akrot-studio" schema is akrot-site's,
// checked out at ../../Akrot/akrot-site.   node --test tests/functions.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import * as subscribe from '../functions/api/subscribe.js';
import * as unsubscribe from '../functions/unsubscribe.js';
import * as redeem from '../functions/api/redeem.js';

/** A tiny D1 look-alike over node:sqlite: prepare().bind().first()/all()/run(), batch() in one transaction. */
function d1(schemaUrl) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(readFileSync(schemaUrl, 'utf8'));
  const wrap = st => ({
    args: [],
    bind(...a) { this.args = a; return this; },
    async first() { return st.get(...this.args) ?? null; },
    async all() { return { results: st.all(...this.args) }; },
    async run() { const r = st.run(...this.args); return { meta: { changes: Number(r.changes) } }; },
    sync() { return { results: st.all(...this.args) }; },
  });
  return {
    raw,
    prepare: sql => wrap(raw.prepare(sql)),
    async batch(list) {
      raw.exec('BEGIN');
      try { const out = list.map(x => x.sync()); raw.exec('COMMIT'); return out; } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}
const STUDIO_SCHEMA = new URL('../../../Akrot/akrot-site/migrations/0001_init.sql', import.meta.url);
const PENNY_SCHEMA = new URL('../migrations/0001_init.sql', import.meta.url);
const noStudio = existsSync(STUDIO_SCHEMA) ? false : 'needs akrot-site checked out beside penny-site (the shared schema)';

const form = (fields, ip = '1.2.3.4', json = true) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request('https://penny.akrot.app/api/subscribe', { method: 'POST', body, headers: { 'CF-Connecting-IP': ip, ...(json ? { Accept: 'application/json' } : {}) } });
};

test('newsletter: sign up, no duplicates, unsubscribe ends every list, rejoin', { skip: noStudio }, async () => {
  const STUDIO = d1(STUDIO_SCHEMA), env = { STUDIO };
  let r = await subscribe.onRequestPost({ request: form({ email: ' Anna@Example.com ', source: '/changelog', lang: 'de' }), env });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
  await subscribe.onRequestPost({ request: form({ email: 'anna@example.com' }), env });   // again: still one contact, one subscription
  const contact = STUDIO.raw.prepare('SELECT * FROM contacts').all();
  assert.equal(contact.length, 1);
  assert.equal(contact[0].email, 'anna@example.com');
  assert.equal(contact[0].lang, 'de');
  let subs = STUDIO.raw.prepare('SELECT * FROM subscriptions').all();
  assert.deepEqual(subs.map(s => [s.list, s.source, s.left_at]), [['penny-news', '/changelog', null]]);
  assert.equal(subs[0].consent, (await import('../functions/_lib.js')).CONSENT, 'the exact words agreed to');

  // Another Akrot list for the same person (as akrot.app's early access writes it).
  STUDIO.raw.prepare("INSERT INTO subscriptions (email, list, consent, created_at) VALUES ('anna@example.com', 'akrot-early', 'x', 1)").run();
  const t = contact[0].unsubscribe_token;
  const body = new FormData(); body.set('t', t);
  r = await unsubscribe.onRequestPost({ request: new Request('https://penny.akrot.app/unsubscribe', { method: 'POST', body }), env });
  assert.equal(r.status, 200);
  subs = STUDIO.raw.prepare('SELECT list, left_at FROM subscriptions ORDER BY list').all();
  assert.ok(subs.every(s => s.left_at > 0), 'one link ends every list');

  // Joining again reopens the subscription with today's consent.
  await subscribe.onRequestPost({ request: form({ email: 'anna@example.com', source: '/' }), env });
  assert.equal(STUDIO.raw.prepare("SELECT left_at FROM subscriptions WHERE list = 'penny-news'").get().left_at, null);

  // A bot (hidden field) is told it worked and nothing is saved; a bad address is refused.
  await subscribe.onRequestPost({ request: form({ email: 'bot@example.com', website: 'x' }), env });
  assert.equal(STUDIO.raw.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = 'bot@example.com'").get().n, 0);
  assert.equal((await subscribe.onRequestPost({ request: form({ email: 'nope' }), env })).status, 400);
  // An unknown token changes nothing.
  const b2 = new FormData(); b2.set('t', 'not-a-token');
  await unsubscribe.onRequestPost({ request: new Request('https://penny.akrot.app/unsubscribe', { method: 'POST', body: b2 }), env });
  assert.equal(STUDIO.raw.prepare("SELECT left_at FROM subscriptions WHERE list = 'penny-news'").get().left_at, null);
});

test('newsletter: at most 5 sign-ups a day per visitor, and no address stored', { skip: noStudio }, async () => {
  const STUDIO = d1(STUDIO_SCHEMA), env = { STUDIO };
  for (let i = 0; i < 5; i++) assert.equal((await subscribe.onRequestPost({ request: form({ email: `p${i}@example.com` }, '9.9.9.9'), env })).status, 200);
  assert.equal((await subscribe.onRequestPost({ request: form({ email: 'p6@example.com' }, '9.9.9.9'), env })).status, 429);
  assert.equal((await subscribe.onRequestPost({ request: form({ email: 'p7@example.com' }, '8.8.8.8'), env })).status, 200, 'another visitor is fine');
  const all = JSON.stringify([STUDIO.raw.prepare('SELECT * FROM rate_limits').all(), STUDIO.raw.prepare('SELECT * FROM salts').all()]);
  assert.equal(all.includes('9.9.9.9'), false);
});

test('redeem: promo codes count uses, end, and run out; keys are signed', async () => {
  const PENNY = d1(PENNY_SCHEMA);
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pem = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
  const env = { PENNY, LICENSE_KEY: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----` };
  const now = Date.now();
  PENNY.raw.prepare("INSERT INTO license_codes (code, kind, max_uses, days, created_at) VALUES ('GIFT-1', 'single', 1, 30, ?)").run(now);
  PENNY.raw.prepare("INSERT INTO license_codes (code, kind, max_uses, created_at) VALUES ('LAUNCH', 'campaign', NULL, ?)").run(now);
  PENNY.raw.prepare("INSERT INTO license_codes (code, kind, valid_until_at, created_at) VALUES ('OLD', 'campaign', ?, ?)").run(now - 1000, now);
  const ask = (code, ip = '1.2.3.4') => redeem.onRequestPost({ request: new Request('https://penny.akrot.app/api/redeem', { method: 'POST', body: JSON.stringify({ code }), headers: { 'CF-Connecting-IP': ip } }), env });

  let r = await ask('gift-1');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.plan, 'until');
  const [data, sig] = j.key.slice('PENNY-'.length).split('.');
  const bytes = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.ok(await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, bytes(sig), bytes(data)), 'signed with the license key');
  assert.equal(JSON.parse(bytes(data)).code, 'GIFT-1');
  assert.equal((await ask('GIFT-1')).status, 410, 'a single-use code works once');
  assert.equal((await ask('LAUNCH')).status, 200);
  assert.equal((await ask('LAUNCH', '5.5.5.5')).status, 200, 'a campaign code works for many');
  assert.equal((await ask('OLD')).status, 410, 'an ended code');
  assert.equal((await ask('NOPE')).status, 404);
  assert.deepEqual(PENNY.raw.prepare('SELECT code, uses FROM license_codes ORDER BY code').all().map(c => [c.code, c.uses]), [['GIFT-1', 1], ['LAUNCH', 2], ['OLD', 0]]);
  assert.deepEqual(PENNY.raw.prepare('SELECT code FROM redemptions ORDER BY id').all().map(x => x.code), ['GIFT-1', 'LAUNCH', 'LAUNCH']);
  // 10 tries a day per visitor (1.2.3.4 used 5 above).
  for (let i = 0; i < 5; i++) await ask('NOPE');
  assert.equal((await ask('NOPE')).status, 429);
  assert.equal(JSON.stringify(PENNY.raw.prepare('SELECT * FROM rate_limits').all()).includes('1.2.3.4'), false, 'no address stored');
});
