/* POST /api/subscribe: adds an address to the Penny newsletter (database "akrot-studio", binding STUDIO: a contact plus
   a subscription to the list 'penny-news').
   Fields: email, source (the page), lang, and "website", a hidden trap field only bots fill in.
   Replies JSON to the site's script, or a small page when the form is sent without JavaScript.
   No IP address is stored: at most 5 sign-ups a day per visitor, counted under a salted hash that changes daily. */
import { CONSENT, page } from '../_lib.js';
import { visits } from '../_visits.js';

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i, PER_DAY = 5;


export async function onRequestPost({ request, env }) {
  const json = (request.headers.get('Accept') || '').includes('application/json');
  const reply = (ok, msg, status = 200) => json
    ? Response.json({ ok, msg }, { status, headers: { 'Cache-Control': 'no-store' } })
    : page(ok ? "You're on the list" : 'That didn\'t work', `<p class="sub">${msg}</p><div class="cta"><a class="btn copper" href="/">Back to Penny</a></div>`, status);

  let f; try { f = await request.formData(); } catch { return reply(false, 'Please try again.', 400); }
  const email = String(f.get('email') || '').trim().toLowerCase();
  if (f.get('website')) return reply(true, 'Thanks! The next newsletter will find you.');   // a bot: pretend it worked
  if (email.length > 254 || !EMAIL.test(email)) return reply(false, 'Please check your email address.', 400);

  const db = env.STUDIO, now = Date.now();
  if (await visits(db, request, 'penny-newsletter') > PER_DAY) return reply(false, 'Too many sign-ups from here today. Please try again tomorrow.', 429);

  const source = String(f.get('source') || '').slice(0, 80), lang = String(f.get('lang') || '').slice(0, 16);
  await db.batch([
    db.prepare('INSERT INTO contacts (email, created_at, lang, unsubscribe_token) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING')
      .bind(email, now, lang || null, crypto.randomUUID()),
    // A new subscription, or one that had been left: joined again with today's consent.
    db.prepare(`INSERT INTO subscriptions (email, list, source, consent, created_at) VALUES (?, 'penny-news', ?, ?, ?)
      ON CONFLICT(email, list) DO UPDATE SET source = excluded.source, consent = excluded.consent, created_at = excluded.created_at, left_at = NULL
      WHERE subscriptions.left_at IS NOT NULL`).bind(email, source, CONSENT, now)]);
  return reply(true, "Thanks! You're on the list. We'll only write when there's something worth reading.");
}
