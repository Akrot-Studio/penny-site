/* Counts writes per visitor per day without keeping an IP address (tables `salts` and `rate_limits`, in every Akrot
   database that takes writes from the public: starwright and akrot-studio).
   The address (for IPv6 its /64 network, which is what one connection gets) is hashed with a random salt made each
   day and deleted the next, so old counts can't be traced back even by trying every address. */
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
const salts = new WeakMap();   // db -> { day, salt }: read once a day per server instance

async function saltOf(db, day) {
  const kept = salts.get(db);
  if (kept && kept.day === day) return kept.salt;
  await db.prepare('INSERT INTO salts (day, salt) VALUES (?, ?) ON CONFLICT(day) DO NOTHING').bind(day, hex(crypto.getRandomValues(new Uint8Array(16)))).run();
  const { salt } = await db.prepare('SELECT salt FROM salts WHERE day = ?').bind(day).first();
  salts.set(db, { day, salt });
  return salt;
}

/** The part of an address that stands for one visitor. */
export function network(ip) {
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return all.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Adds one to this visitor's count of `what` today and returns it. */
export async function visits(db, request, what) {
  const day = new Date(Date.now()).toISOString().slice(0, 10);
  const k = await sha([await saltOf(db, day), network(request.headers.get('CF-Connecting-IP') || ''), what].join('|'));
  const r = await db.prepare('INSERT INTO rate_limits (k, n, day) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n').bind(k, day).first();
  if (r.n === 1) {   // a new visitor: the days before go (no need to look on every write)
    await db.batch([db.prepare('DELETE FROM rate_limits WHERE day < ?').bind(day), db.prepare('DELETE FROM salts WHERE day < ?').bind(day)]);
  }
  return r.n;
}
