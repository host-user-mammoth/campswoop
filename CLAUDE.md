# CampSwoop

Public campsite-cancellation alert service at campswoop.com, separate from the NC State monitor in the
parent folder (its own git repo: host-user-mammoth/campswoop). Nothing may use the owner's personal
email, and Google won't verify another account with the owner's phone, so the design needs no mailbox.

- `docs/` (GitHub Pages) is the site. `index.html` + `assets/site.css`, `app.js` (tabs, hero, sign-up)
  and `map.js` (MapLibre 5.24 globe, loaded on the Map tab from jsDelivr with SRI hashes: a new version
  needs new hashes). The watch sign-up posts to the Worker and asks for no password. The header's Log in
  box becomes the Profile box while this browser is logged in (`campswoop-login` in localStorage, the
  login's end, kept by account.js). `alerts/index.html` + `assets/account.js` is Your alerts, the profile:
  Log in with "No account? Sign Up" just under it, the list, Change password, Log out and Delete account, and
  where the links to verify an email (`#verify=`) and set a password (`#setup=`) open (its own CSP in a meta tag:
  scripts from the site only, data from the API only). Only account.js turns a
  password into a key (PBKDF2, 600,000 rounds, salted with the address); never change it, or saved passwords
  stop working.
  GitHub Pages lets browsers cache files for 10 minutes, so the pages load site.css, app.js and account.js
  with a `?v=` tag (map.js takes app.js's): bump it in both pages whenever any of them changes, or visitors
  get the new page with the old stylesheet.
- Look: warm black `#0b0a09`, ember `#ff4a1c` as the only accent. Noto Serif Display for headlines (title
  case, two lines at most), Archivo for text, buttons and big figures (wide caps), Chivo Mono for short
  labels only; hairline rules, 2 px radii. Keep to this; no extra hues, no rounded cards, no glows.
  Motion tokens are in site.css (`--ease` for entrances, `--ease-out` for presses, `--ease-drawer` for the
  phone sheet); UI changes stay under 300 ms, hover lives only under `(hover: hover) and (pointer: fine)`,
  and everything goes still under `prefers-reduced-motion`. The hero loops are graded in the files.
- The map: OpenFreeMap "dark" style restyled in `restyle()`, globe projection, clusters from
  `docs/data/campgrounds.json` (built by `tools/build_map_data.py`; refs map to booking links in
  `bookingLink()`), OpenStreetMap campsites straight from the vector tiles (poi class `campsite`, only
  present from zoom 14), and a night polygon computed from the sun's position. On phones, details open
  in the bottom sheet, not a popup. MapLibre's stylesheet loads after ours, so its selectors are
  overridden under `.mapview` only.
- `worker/` is a Cloudflare Worker at api.campswoop.com with a D1 database. It holds every email
  address, sends all email through Resend (free plan: 100 a day, so it caps itself at 90, at most 60 of
  them confirm and verify emails), serves the confirm, stop and manage pages, and answers Your alerts' login API
  (`/account`). Deploy with `npx wrangler deploy` from `worker/`. CampSwoop sends three kinds of email only (the
  owner's rule): an alert's confirm link, the link that verifies a Sign Up's email (`verifyEmail`), and the alert;
  everything else, logins and passwords included, happens on the website. Every alert is confirmed from its own
  email, logged in or not (the owner's rule), so Your alerts has no Confirm button, Stop ends a watch that was never
  confirmed (`stopWatch`; Restart needs no email, so it's only for alerts confirmed once), and the main page's sign-up
  works and answers the same for everyone. Security rules to keep: text from a sign-up request never goes into an email
  (names come from the booking site), confirming, stopping and Create a login take a button press (POST; Create a
  login also checks `Sec-Fetch-Site`), the pages run no scripts (the CSP in `secured()` forbids them), stopped or
  ended watches are deleted after 30 days (logins stay until Delete account: people camp a few times a year), the
  password never reaches the Worker (the browser sends a PBKDF2 key, kept as a salted SHA-256; the free plan's 10 ms
  of CPU rules out hashing here), cookies and links are stored only as hashes, `/account` takes only JSON from
  campswoop.com's Origin, and logging in or signing up answers the same whether or not the address has alerts or a
  login. An account is its own thing, apart from any watch, and a password becomes the login only once the address
  is verified: Sign Up waits in `signups` (one per address, the newest; a year; at most 200 a day from everyone, so a
  flood can't fill D1's 500 MB), logs that browser in at once to a pending profile (a `claim` session) that shows a
  Verify your email box and none of the address's alerts, and emails a link (`/alerts/#verify=…`, a `verify` session
  for 24 hours; the secret after `#` reaches no server). The link makes the sign-up the login (`verifyAddress`,
  `turnOnSignup`) in the browser logged in to that sign-up, or in any other once the sign-up's password is typed:
  anyone can sign up with any address, and that is what keeps the owner's tap from turning on a stranger's sign-up.
  A claim names its own sign-up (`sessions.signup`, the sign-up's salt) and counts for nothing once a newer sign-up
  replaces it, so a stranger's Sign Up landing mid-request never inherits the owner's browser.
  Verify emails go at most every 10 minutes and 5 a day to an address and 10 an hour from one internet address
  (`linkAllowed`; `sessions.ip` is a salted hash), within the day's 60; links stay until they expire, even once used,
  so neither deleting nor verifying resets those counts, and any unexpired link works for the address's newest
  sign-up. Watches never belong to a sign-up or a login: once verified, the profile lists every watch on the address,
  and an address never has two watches on for one stay (`turnOn`), so alerts come once. The other way to a login is
  Create a login (or Set a new password) on a page an email opened. Changing it on the site, or Delete account, takes
  the current one (a pending profile's Delete account deletes only its own sign-up). The owner's numbers (accounts
  made, sign-ups, alerts, emails) are at `/stats/<STATS_TOKEN>` on the API: a Worker secret, never in the repo;
  counts only, from `tally`, which nothing deletes. Each sign-up on the site, account made, alert turned on and
  account deleted also posts to the owner's own Discord channel (`tellOwner`, through the webhook in the
  `OWNER_DISCORD_WEBHOOK` secret, which works like a password; the owner wants nothing paid and no ntfy): after the
  answer, at most 100 a day, mentioning nobody, never an email address in a message.
- `alerts.py` (Python stdlib only) runs on GitHub Actions (`.github/workflows/check.yml`, self-chaining
  hourly). It gets active watches from `/api/watches` and emails through `/api/notify` and `/api/end`,
  so it never sees an address. Keep it that way: the repo and its run logs are public.
- Booking systems are classes in `SOURCES` (Recreation.gov, Firefly, Camis); link patterns are repeated
  in the Worker and `app.js`. Firefly's unit search endpoints require reCAPTCHA; use the calendar.
- Test without secrets: `python alerts.py --check <link> <check-in> <check-out>`. For the Worker, see
  "test the Worker locally" in README.md. For the site, `tools/qa` (Playwright) screenshots every size
  and drives the sign-up with a mocked API; its README has the commands. Python 3.12 and Node are
  installed.
- Review agents live in the parent folder's `.claude/agents/` (gis-mapping, web-design-critic,
  motion-reviewer), design skills in its `.claude/skills/` (impeccable, taste-skill, redesign-skill and
  Emil Kowalski's animation and mobile-native skills; don't run impeccable's downloader CLI), and GIS MCP
  servers in its `.mcp.json`.
- The emails (alerts.py and the Worker's `emailHtml`) and the Worker's pages share the site's look; the
  alert preview clip (`docs/assets/alert.mp4`, made with vidIQ motion graphics) shows the real alert email.
- Before sending anything to subscribers as a whole, show the user exactly what will be sent.
