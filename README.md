# CampSwoop

Booked-up campground? CampSwoop emails you the moment a site opens for every night of your stay.

Sign up at **[campswoop.com](https://campswoop.com)**: pick a campground and your dates, enter your email,
then open the confirm link we send and tap Start my alerts. That's the whole sign-up; no account needed.
From then on CampSwoop checks every 5 minutes and emails you a link to each open site whenever one frees
up for your whole stay. Every alert has a link to stop it and one to see all of yours.

To manage them on the site, make an account: **Sign Up** on **[Your alerts](https://campswoop.com/alerts/)**
(right under the login form) with your email and a password, then open the link in the email we send to verify
the address. Your profile then lists every alert on that email, those you started before signing up included, and
you can stop or restart each one, change the password, or delete the account and every alert on it. An alert you
start while logged in is confirmed from its email just the same. **Log in** from the header's box, which becomes
**Profile** once you're logged in. The page any CampSwoop email opens also has **Create a login**, or **Set a new
password** if you forget it. CampSwoop only ever emails you three things: the link to confirm an alert, the link to
verify your email when you sign up, and the alert itself.

## Booking systems it can watch

| System | Covers | What counts as open |
| --- | --- | --- |
| Recreation.gov | US national parks, national forests, Army Corps lakes | one site free every night; tent/trailer/motorhome and length filters |
| Camis (GoingToCamp) | Parks Canada, BC Parks, Ontario Parks, Washington State Parks | one site free every night |
| Firefly Reservations | private campgrounds and RV parks | every night has an open site (Firefly only gives counts per night) |

Not supported: ReserveAmerica's main site (captcha) and Hipcamp (its terms forbid automated access).
Candidates for next: UseDirect/Tyler state parks (California, Florida, Ohio, Minnesota), NC State Parks and
Campspot. Booking sites people paste that aren't supported are counted in the `requested_sites` table.

## How it works

| Part | Where it runs | What it does |
| --- | --- | --- |
| `docs/` | GitHub Pages, campswoop.com | the site: a Watch tab (sign-up) and a Map tab (globe of every campground CampSwoop can watch, every OpenStreetMap campsite at street level, and where it's night right now), plus Your alerts (`alerts/`, the password login); installable on phones and tablets |
| `worker/` | Cloudflare Workers, api.campswoop.com | takes sign-ups, emails confirm and verify links, serves the confirm/stop/manage pages and the login API for Your alerts, holds everyone's address in its D1 database, sends all email through Resend |
| `alerts.py` | GitHub Actions, every 5 minutes | asks the Worker for active watches, checks availability, asks the Worker to email watchers |
| `tools/build_map_data.py` | run by hand | builds `docs/data/campgrounds.json`, the map's list of watchable campgrounds (Recreation.gov's API plus the four Camis sites, geocoded with Photon and cached in `tools/geocode_cache.json`) |
| `tools/qa/` | run by hand | headless-browser screenshots and sign-up tests at phone, tablet and desktop sizes (see its README) |

`alerts.py` never sees an email address, so neither do its public run logs or this public repo.
`state.json` only remembers which sites were open at each watch's last check (by watch id).
GitHub's own schedule fires unreliably, so each Actions run checks 12 times, 5 minutes apart, then starts
the next run itself.

The site's look: warm black, one ember accent, a serif for headlines (Noto Serif Display), Archivo for text
and big figures, Chivo Mono for labels, hairline rules. The hero plays a day or night campsite loop
depending on the visitor's local hour (`docs/assets/hero-day.mp4`, `hero-night.mp4`, from Mixkit's free
license, re-cut at their native frame rates), and the sign-up section previews the real alert email with a
short motion-graphics clip (`docs/assets/alert.mp4`). The alert and confirm emails and the Worker's
pages use the same look. Everything respects `prefers-reduced-motion`, and phones get a
draggable map sheet, safe-area padding for the installed app, and no sticky hover.

Limits: 3 watches per person, 50 active in total, stays up to 14 nights up to about a year ahead,
10 sign-ups per hour and 30 requests a minute from one internet address, 6 alerts per watch per day, and
90 emails a day overall (Resend's free plan allows 100), of which at most 60 are confirm and verify emails, so a
flood of sign-ups can't stop alerts. Sign Up on the site takes at most 200 a day from everyone, so a flood of
those can't fill the database in the year they're kept, and emails a link to verify an address at most every
10 minutes and 5 times a day to that address, and 10 an hour from one internet address; each link works for
24 hours. Ten wrong passwords for one address within 15 minutes, whether logging in, verifying on another device,
changing it or deleting the account, pause that login for 15 minutes; a browser stays logged in for 30 days, and at
most 10 at once per address.
Watch sign-ups that aren't confirmed within 7 days are dropped, as are Sign Ups on the site not verified within
a year; watches end on their check-in date, and stopped or ended watches are deleted, email address and all,
30 days later. Logins stay even with no alerts left, since people camp a few times a year, until Delete account on
Your alerts deletes the login and every alert on it at once.

Security: the confirm and stop links open a page with a button, so email scanners that open links can't
confirm or stop anything. The campground name in an email always comes from the booking site, never from
the sign-up request. The API redirects http to https, and its pages run no scripts (a content security
policy says so). The map's library loads from a CDN with integrity hashes. A DMARC record tells mail providers to
junk mail that claims to come from campswoop.com but wasn't sent through CampSwoop's Resend account.
Your alerts' password never leaves the browser: it becomes a key (PBKDF2, 600,000 rounds of SHA-256,
salted with the address), and the Worker keeps only a SHA-256 of that key with a random salt (`accounts`).
A password counts only once the address is verified, and an account is its own thing, apart from any watch.
Sign Up keeps the password waiting, as the same kind of hash, for a year (`signups`, one per address, the newest),
logs that browser in at once, for 30 days, to a pending profile (a `claim` in `sessions`) that shows the address
and a Verify your email box but none of its alerts, and emails a link to verify the address. The link opens Your
alerts with its secret after `#`, so no server sees it, and works for 24 hours (a `verify` in `sessions`). The
sign-up's password logs in to the same pending profile in any browser, where Send the link again sends another
within the limits. Opened in a browser logged in to the sign-up, the link turns it on at once; anywhere else it
first asks for the password chosen at Sign Up. So a stranger who signs up with someone else's address sees nothing
of theirs and can't verify it, and the owner's taps never turn on a sign-up made in another browser. A browser's
claim names its own sign-up, so once a newer sign-up for the address replaces that one, the claim counts for
nothing, even if the newer one came in while the first was still being saved. Turning one on
makes its password the address's login, replacing an older one and logging out the browsers logged in with that;
those logged in to the sign-up stay logged in, now to the full profile. Signing up again replaces a sign-up still
waiting and logs out its browsers, and a link already out for the address works for the new one. Watches never
belong to a login: each is the address's and is confirmed from its own email, and the profile lists them all once
the address is verified. An address never has two watches on for the same stay, so each opening is one email.
The other way in is Create a login (or Set a new password) on a page opened from a CampSwoop email: it leads to the
login page with a link that works once, within an hour, whose secret also travels after `#`. Changing the password
on the site takes the current one, as does Delete account: it deletes the login, every alert on the address, a
sign-up waiting for it and every browser's login, or, from a pending profile, only that sign-up, so a stranger
can't delete the owner's alerts. Logging in sets a random cookie for 30 days (`__Host-`, HttpOnly, Secure,
SameSite=Lax), and a new password logs out every other browser. Only hashes of cookies and links are stored
(`sessions`; a verify link also keeps a salted hash of the internet address that asked for it, for the limits), and
`login_tries` counts wrong passwords by a keyed hash of the address, so it names nobody. The login API takes only
JSON from campswoop.com (its Origin, with credentialed CORS for that origin alone); logging in with a wrong password
or an unknown address, and Sign Up, get the same answers whether or not the address uses CampSwoop or has a login.
The login page has its own content security policy (scripts from the site, data from the API, forms posted
nowhere) and won't run inside another site's frame.

## Running it

```sh
python alerts.py --check https://www.recreation.gov/camping/campgrounds/232447 2027-06-12 2027-06-14
python alerts.py --check <link> <check-in> <check-out> --camping trailer --length 25
python alerts.py --preview                                    # sample alert email
python tools/build_map_data.py                                # refresh the map's campground list
gh run list -R host-user-mammoth/campswoop -L 5               # is it running?
gh workflow run check.yml -R host-user-mammoth/campswoop      # start it again
gh workflow disable check.yml -R host-user-mammoth/campswoop  # stop everything
```

To see who's watching what, from `worker/`:

```sh
npx wrangler d1 execute campswoop --remote --command "SELECT name, check_in, check_out, status, email FROM watches ORDER BY created DESC LIMIT 20"
npx wrangler d1 execute campswoop --remote --command "SELECT * FROM requested_sites ORDER BY count DESC"
```

## Setup

1. **Site:** Cloudflare DNS has `CNAME @` and `CNAME www` → `host-user-mammoth.github.io`, both DNS only.
   GitHub Pages serves `docs/`; `docs/CNAME` holds the domain.
2. **Worker:** from `worker/`: `npm install`, `npx wrangler login`, `npx wrangler d1 create campswoop` (put the id
   in `wrangler.toml`), `npx wrangler d1 execute campswoop --remote --file schema.sql`, `npx wrangler deploy`.
3. **Email:** in Resend (free; log in with GitHub), add and verify the domain campswoop.com and create a
   sending key; then `npx wrangler secret put RESEND_API_KEY` from `worker/`. In Cloudflare DNS, add a TXT record
   `_dmarc` with `v=DMARC1; p=quarantine; adkim=r; aspf=r` (no report address: nothing may use a personal mailbox).
4. **Checker:** make a long random token and store it twice: `npx wrangler secret put API_TOKEN` (Worker) and
   `gh secret set CAMPSWOOP_API_TOKEN -R host-user-mammoth/campswoop` (GitHub). Then
   `gh workflow run check.yml -R host-user-mammoth/campswoop`.
5. **Replies (optional):** Cloudflare Email Routing can forward `alerts@campswoop.com` to any inbox you read.
6. **Owner's numbers (optional):** make another long random token and `npx wrangler secret put STATS_TOKEN`
   from `worker/`. `https://api.campswoop.com/stats/<that token>` then shows how many accounts have been made
   and how many people signed up on the site (all time, this week, today and the last 14 days), plus accounts,
   logged-in browsers, alerts and emails now. Counts only, never an address; the daily counts (`tally`) are
   never deleted. A new token makes a new link and retires the old one.
7. **Owner's Discord messages (optional, free):** in a Discord server of your own, open Server Settings →
   Integrations → Webhooks → New Webhook, pick a channel and copy the webhook URL (anyone who has it can post
   there), then `npx wrangler secret put OWNER_DISCORD_WEBHOOK` from `worker/` and paste it. Every sign-up on the
   site, account made, alert turned on and account deleted posts a message there, at most 100 a day, mentioning
   nobody and never with an email address. Set that server's notifications to All Messages to get them on a phone.

To test the Worker locally, put `RESEND_API_KEY=log` and an `API_TOKEN` in `worker/.dev.vars` (emails are
printed instead of sent), run `npx wrangler d1 execute campswoop --local --file schema.sql` and
`npx wrangler dev`, and point the checker at it with `CAMPSWOOP_API_URL=http://localhost:8787`.

## Adding a booking system

Write a class in the "Booking systems" section of `alerts.py` with `place_in(text)` (booking link →
campground id), `name(place)`, `booking_url(place)` and `openings(stay)`, and add it to `SOURCES`. Add its
link pattern to `SOURCES` in `worker/src/index.js` and `docs/assets/app.js`, and its places to
`tools/build_map_data.py` so they appear on the map.

CampSwoop is not affiliated with Recreation.gov, Parks Canada, any state or provincial park system,
Firefly Reservations or any campground. Map data © OpenStreetMap contributors, tiles by OpenFreeMap and
OpenMapTiles.
