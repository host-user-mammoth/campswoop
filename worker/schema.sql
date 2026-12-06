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

-- Emails sent per day (Eastern time), to stay under Resend's free daily limit. Under '<day> sign-ups' the day's
-- confirm and verify emails, and under '<day> owner' its messages to the owner's Discord.
CREATE TABLE IF NOT EXISTS sends (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);

-- Your alerts on campswoop.com: logged-in browsers (a cookie, 30 days), browsers logged in to a sign-up whose email
-- isn't verified yet (claim: the same cookie, while the sign-up waits), links to set a password (setup: one use, within
-- an hour) and links that verify a sign-up's email (verify: a day, kept that long even once used, as they count toward
-- the limits on sending them). Only SHA-256 hashes of their secrets are kept; rows go when they expire.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                    -- SHA-256 of the secret in the cookie or the link
  kind TEXT NOT NULL,                     -- browser, claim, setup or verify
  email TEXT NOT NULL,
  created TEXT NOT NULL,
  expires TEXT NOT NULL,
  ip TEXT,                                -- verify: salted hash of the internet address that asked for it, for rate limits
  signup TEXT                             -- claim: the salt of the sign-up it's logged in to; a newer sign-up voids it
);
CREATE INDEX IF NOT EXISTS sessions_by_email ON sessions (email);

-- Logins for Your alerts. The browser turns the password into a key (PBKDF2, salted with the address) and sends only
-- that; this keeps a SHA-256 of the key with a random salt. Kept when the address's last watch is gone: people
-- camp a few times a year. Delete account on Your alerts deletes it, with every watch on the address.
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

-- Sign Up on campswoop.com: the password, as a salted SHA-256 of the browser's key. Signing up logs the browser in
-- to it (a claim session) without the address's alerts and emails a link to verify the address, which makes it the
-- login. One per address, the newest; kept a year.
CREATE TABLE IF NOT EXISTS signups (
  email TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,                     -- SHA-256 of salt:key
  created TEXT NOT NULL
);

-- Running counts for the owner's stats page (/stats/<STATS_TOKEN>), by name and day (Eastern time): signups (Sign Up
-- on the site; today's also caps Sign Up at MAX_SITE_SIGNUPS_PER_DAY) and logins (an address's first login). Never
-- deleted, so they count everything ever made.
CREATE TABLE IF NOT EXISTS tally (
  name TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (name, day)
);
