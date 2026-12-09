-- Penny's database "penny" (akrotstudio Cloudflare account), binding PENNY: license codes only, kept apart from the
-- mailing lists because they unlock paid features. The newsletter lives in the shared database "akrot-studio"
-- (binding STUDIO, akrot-site's migrations). Design approved by the owner on 9 Dec 2026.
-- Apply (only with the owner's OK), from this repo:  npx wrangler d1 migrations apply penny --remote
-- Times are milliseconds since 1970, UTC. No IP address, device ID or name is ever stored.

-- Promo codes (functions/api/redeem.js): single-use gift codes or shared campaign codes.
CREATE TABLE license_codes (
  code           TEXT PRIMARY KEY CHECK (code = upper(code)),
  kind           TEXT NOT NULL CHECK (kind IN ('single', 'campaign')),
  max_uses       INTEGER CHECK (max_uses IS NULL OR max_uses > 0),   -- NULL = no limit
  uses           INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  valid_until_at INTEGER,          -- last moment the code works; NULL = no end date
  days           INTEGER CHECK (days IS NULL OR days > 0),            -- Pro length; NULL = Pro for good
  note           TEXT,             -- for the owner: who or what it was for
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at     INTEGER NOT NULL
) WITHOUT ROWID;

-- One row per successful redemption of a promo code: only when, never who.
CREATE TABLE redemptions (
  id          INTEGER PRIMARY KEY,
  code        TEXT NOT NULL REFERENCES license_codes (code),
  redeemed_at INTEGER NOT NULL
);
CREATE INDEX redemptions_code ON redemptions (code, redeemed_at);

-- Tries of one visitor today: a salted hash, never an address (functions/_visits.js). Days before today go.
CREATE TABLE rate_limits (
  k   TEXT PRIMARY KEY,
  n   INTEGER NOT NULL,
  day TEXT NOT NULL                -- YYYY-MM-DD (UTC)
) WITHOUT ROWID;
CREATE INDEX rate_limits_day ON rate_limits (day);

-- Each day's random salt for those hashes; the days before today are deleted.
CREATE TABLE salts (
  day  TEXT PRIMARY KEY,
  salt TEXT NOT NULL
) WITHOUT ROWID;
