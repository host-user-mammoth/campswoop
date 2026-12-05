-- CampSwoop's D1 database. Apply with: npx wrangler d1 execute campswoop --remote --file schema.sql

-- One row per watch: a person, a campground link and a stay.
CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,                    -- shared with the checker; appears in state.json
  token TEXT NOT NULL,                    -- secret part of the confirm, stop and manage links
  email TEXT NOT NULL,
  link TEXT NOT NULL,                     -- booking link the person picked
  name TEXT NOT NULL,                     -- campground name for emails
  check_in TEXT NOT NULL,                 -- YYYY-MM-DD
  check_out TEXT NOT NULL,                -- YYYY-MM-DD
  camping TEXT NOT NULL DEFAULT 'any',    -- any, tent, trailer, motorhome or rv
  length INTEGER NOT NULL DEFAULT 0,      -- rig length in feet; 0 when not given
  status TEXT NOT NULL DEFAULT 'pending', -- pending (not confirmed yet), active, stopped or ended
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  ip TEXT                                 -- salted hash of the sign-up IP, for rate limits
);
CREATE INDEX IF NOT EXISTS watches_by_email ON watches (email);
CREATE INDEX IF NOT EXISTS watches_by_status ON watches (status);

-- Emails sent per day (Eastern time), to stay under Resend's free daily limit.
CREATE TABLE IF NOT EXISTS sends (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);

-- Your alerts on campswoop.com: logged-in browsers (a cookie, 30 days) and links to set a password (one use, within
-- an hour). Only SHA-256 hashes of their secrets are kept, and the rows go with the address's last watch.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                    -- SHA-256 of the secret in the cookie or the link
  kind TEXT NOT NULL,                     -- browser or setup
  email TEXT NOT NULL,
  created TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_by_email ON sessions (email);

-- Logins for Your alerts. The browser turns the password into a key (PBKDF2, salted with the address) and sends only
-- that; this keeps a SHA-256 of the key with a random salt. Deleted with the address's last watch.
CREATE TABLE IF NOT EXISTS accounts (
  email TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,                     -- SHA-256 of salt:key
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);

-- Wrong passwords for an address, whether or not it has a login; logging in to it pauses after too many.
CREATE TABLE IF NOT EXISTS login_tries (
  id TEXT PRIMARY KEY,                    -- keyed SHA-256 of the address, so the table holds no addresses
  failures INTEGER NOT NULL,
  first TEXT NOT NULL,                    -- the first failure of this run
  paused_until TEXT
);

-- Booking sites people tried that CampSwoop can't watch yet.
CREATE TABLE IF NOT EXISTS requested_sites (
  host TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);

-- A password chosen on campswoop.com with a sign-up, kept as a salted SHA-256 of the browser's key until that watch is
-- confirmed from its email: then it becomes the address's login, unless the address has one (a sign-up never replaces
-- a password). Dropped once the watch isn't waiting to be confirmed.
CREATE TABLE IF NOT EXISTS pending_logins (watch TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, created TEXT NOT NULL);
