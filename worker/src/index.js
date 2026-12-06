// CampSwoop API at api.campswoop.com (Cloudflare Workers).
//
// The sign-up page posts here; this Worker stores the watch in D1 (binding DB), emails a confirm link,
// and serves the confirm, stop and manage pages. Your alerts on campswoop.com (docs/alerts/) logs in here
// with an email and a password (/account). The checker (alerts.py on GitHub Actions) calls the
// /api/ endpoints with API_TOKEN to list active watches and to email a watcher. Only this Worker sees
// email addresses; it sends all email through Resend (RESEND_API_KEY). New sign-ups, accounts and alerts, and deleted
// accounts, go to the owner's own Discord channel by webhook (OWNER_DISCORD_WEBHOOK), never with an address.

const MAX_WATCHES_PER_PERSON = 3;
const MAX_ACTIVE_WATCHES = 50;
const MAX_NIGHTS = 14;
const MAX_DAYS_AHEAD = 400;
const MAX_SIGNUPS_PER_IP_PER_HOUR = 10;
const MAX_SIGNUPS_PER_EMAIL_PER_DAY = 6;
const DAILY_EMAIL_LIMIT = 90; // Resend's free plan stops at 100 a day
const SIGNUP_EMAIL_LIMIT = 60; // confirmation emails a day; the rest of the 90 is kept for alerts
const UNCONFIRMED_DAYS = 7; // sign-ups never confirmed are dropped after this
const FORGET_DAYS = 30; // stopped and ended watches, email address and all, are deleted this long after they end
const SETUP_LINK_MINUTES = 60; // a link to set a password works once, within this long
const LOGGED_IN_DAYS = 30; // how long a browser stays logged in to Your alerts (docs/assets/account.js says the same)
const MAX_LOGIN_FAILURES = 10; // wrong passwords for one address within LOGIN_PAUSE_MINUTES before its logins pause
const LOGIN_PAUSE_MINUTES = 15;
const SESSION_COOKIE = "__Host-campswoop"; // the __Host- prefix: only ever sent to this host, over https
const SIGNUP_DAYS = 365; // a sign-up on the site waits this long for an email to confirm its address, unless it starts a watch
const MAX_SITE_SIGNUPS_PER_DAY = 200; // Sign Ups on the site a day, from everyone: kept a year, a flood of them could fill the database
const OWNER_MESSAGES_PER_DAY = 100; // messages to the owner's Discord a day, so a flood of sign-ups can't flood the phone
const PASSWORD_KEY = /^[0-9a-f]{64}$/; // what the browser sends instead of the password (account.js)

// Booking links CampSwoop can watch. Keep in sync with SOURCES in alerts.py and docs/index.html.
const SOURCES = [
  { key: "recgov", title: "Recreation.gov", pattern: /recreation\.gov\/camping\/(campgrounds|campsites)\/(\d+)/i },
  { key: "firefly", title: "Firefly Reservations", pattern: /fireflyreservations\.com\/reserve\/property\/([A-Za-z0-9_-]+)/i },
  { key: "camis", title: "GoingToCamp",
    pattern: /https?:\/\/(?:[\w-]+\.)*(?:goingtocamp\.com|pc\.gc\.ca|bcparks\.ca|ontarioparks\.ca)\/\S*?[?&]resourceLocationId=-?\d+/i },
];
const CAMPING = { any: "any site", tent: "a tent", trailer: "a trailer", motorhome: "a motorhome or van", rv: "an RV" };
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36";

class NotFound extends Error {}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Links carry each watch's secret token, so plain http is only ever sent on to https.
    if (url.protocol === "http:") return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301);
    // Messages to the owner's Discord (tellOwner) finish after the answer goes out.
    env = { ...env, later: promise => ctx.waitUntil(promise) };
    return secured(await respond(request, url, env), env);
  },
};

async function respond(request, url, env) {
  const { pathname } = url;
  const method = request.method;
  // Your alerts on campswoop.com: answers it reads with the login cookie, so their CORS headers differ.
  const account = pathname === "/account" || pathname.startsWith("/account/");
  const cors = (response, request, env) => account ? withAccountCors(response, request, env) : withCors(response, request, env);
  try {
    // Each internet address gets the LIMITER's requests a minute (wrangler.toml); the checker's /api/ calls are exempt.
    if (env.LIMITER && method !== "OPTIONS" && !pathname.startsWith("/api/")) {
      const { success } = await env.LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
      if (!success) {
        const message = "That's a lot of requests in a short time. Wait a minute, then try again.";
        return pathname === "/signup" || pathname === "/requested" || account
          ? cors(json({ error: message }, 429), request, env)
          : page(env, "Slow Down", `<p class="lead">${message}</p>`, { kicker: "Too many requests", status: 429 });
      }
    }
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...(account ? accountCors(request, env) : corsHeaders(request, env)),
        "Access-Control-Allow-Methods": account ? "GET, POST" : "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    if (account) return withAccountCors(await accountApi(request, url, env), request, env);
    if (pathname === "/signup" && method === "POST") return withCors(await signup(request, env), request, env);
    if (pathname === "/requested" && method === "POST") return withCors(await requested(request, env), request, env);
    if (pathname === "/confirm" && (method === "GET" || method === "POST")) return confirm(request, url, env);
    if (pathname === "/stop" && (method === "GET" || method === "POST")) return stop(request, url, env);
    if (pathname === "/unsubscribe" && method === "POST") return unsubscribe(url, env);
    if (pathname === "/manage" && method === "GET") return manage(request, url, env);
    if (pathname === "/restart" && method === "POST") return restart(request, env);
    if (pathname === "/create-login" && method === "POST") return createLogin(request, env);
    if (pathname.startsWith("/stats/") && method === "GET") return stats(url, env);
    // Your alerts moved to campswoop.com: its old address here, and sign-in links already emailed, lead there.
    if (pathname === "/alerts" || pathname === "/signin" || pathname === "/signout") return seeOther(`${env.SITE}/alerts/`);
    if (pathname.startsWith("/api/")) {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      if (pathname === "/api/watches" && method === "GET") return activeWatches(env);
      if (pathname === "/api/notify" && method === "POST") return notify(request, env);
      if (pathname === "/api/end" && method === "POST") return end(request, env);
    }
    if (pathname === "/") return Response.redirect(env.SITE, 302);
    return json({ error: "not found" }, 404);
  } catch (error) {
    console.log(error && error.stack || String(error));
    return cors(json({ error: "Something went wrong on our side. Try again in a minute." }, 500), request, env);
  }
}

// On every response. The pages run no scripts, so the policy allows none: only their own <style>, Google Fonts,
// the site's icon, and forms that post back here (Create a login then goes on to the site). Nothing may frame
// them, and browsers stay on https.
function secured(response, env) {
  const result = new Response(response.body, response);
  const site = new URL(env.SITE).origin;
  result.headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
    `font-src https://fonts.gstatic.com; img-src ${site}; form-action 'self' ${site}; frame-ancestors 'none'; base-uri 'none'`);
  result.headers.set("Strict-Transport-Security", "max-age=31536000");
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("X-Frame-Options", "DENY");
  return result;
}

// --- Sign-up -----------------------------------------------------------------

async function signup(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Something went wrong. Reload the page and try again." }, 400);
  }
  if (body.website) return json({ ok: true, message: "Check your inbox." }); // a form field only bots fill in

  const email = String(body.email || "").trim().toLowerCase();
  if (!validEmail(email)) return json({ error: "That email address doesn't look right." }, 400);
  const link = String(body.link || "").trim().slice(0, 600);
  const source = SOURCES.find(s => s.pattern.test(link));
  if (!source) return json({ error: "We can't watch that booking site yet." }, 400);

  const checkIn = String(body.check_in || ""), checkOut = String(body.check_out || "");
  const start = parseDay(checkIn), finish = parseDay(checkOut), today = parseDay(todayEastern());
  if (!start || !finish) return json({ error: "Pick your check-in and check-out dates." }, 400);
  const nights = daysBetween(start, finish);
  if (start < today) return json({ error: "Your check-in date has already passed." }, 400);
  if (nights < 1) return json({ error: "Check-out must be after check-in." }, 400);
  if (nights > MAX_NIGHTS) return json({ error: `Stays can be up to ${MAX_NIGHTS} nights.` }, 400);
  if (daysBetween(today, start) > MAX_DAYS_AHEAD) return json({ error: "We can watch dates up to about a year ahead." }, 400);

  // Camis sites don't say which sites fit a tent or RV, so those watches cover any site.
  let camping = Object.hasOwn(CAMPING, body.camping) && source.key !== "camis" ? body.camping : "any";
  const length = ["trailer", "motorhome", "rv"].includes(camping) ? clamp(parseInt(body.length, 10) || 0, 0, 60) : 0;
  // The name comes from the booking site, never from the request: the confirmation email can go to any address,
  // so it must not carry words a stranger typed. If the booking site doesn't answer, a plain name stands in.
  let name = `${source.title} campground`;
  try {
    const found = await lookUp(source.key, link, camping);
    if (found) name = String(found).replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120) || name;
  } catch (error) {
    if (error instanceof NotFound) return json({ error: error.message || "We couldn't find that campground. Check the link and try again." }, 400);
    console.log(`Looking up ${source.key} failed: ${error}`);
  }

  const ip = (await sha256(`${request.headers.get("CF-Connecting-IP") || ""}|${env.API_TOKEN}`)).slice(0, 24);
  const now = new Date().toISOString();
  const ago = ms => new Date(Date.now() - ms).toISOString();
  const { results: mine } = await env.DB.prepare(
    "SELECT * FROM watches WHERE email = ? AND status IN ('pending', 'active')").bind(email).all();
  const same = mine.find(w => w.link === link && w.check_in === checkIn && w.check_out === checkOut
                           && w.camping === camping && w.length === length);
  if (same && same.status === "active") {
    return json({ ok: true, message: `You're already watching ${same.name} for those dates.` });
  }
  const [byIp, byEmail, active] = (await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE ip = ? AND created > ?").bind(ip, ago(3600e3)),
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ? AND created > ?").bind(email, ago(86400e3)),
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE status = 'active'"),
  ])).map(result => result.results[0].n);
  if (byIp >= MAX_SIGNUPS_PER_IP_PER_HOUR || byEmail >= MAX_SIGNUPS_PER_EMAIL_PER_DAY) {
    return json({ error: "That's a lot of sign-ups in a short time. Try again later." }, 429);
  }
  if (!same && mine.length >= MAX_WATCHES_PER_PERSON) {
    return json({ error: `You can watch up to ${MAX_WATCHES_PER_PERSON} stays at a time. Stop one first: log in to Your alerts, or use the link in any CampSwoop email.` }, 400);
  }
  if (active >= MAX_ACTIVE_WATCHES) return json({ error: "CampSwoop is full right now. Please try again in a few days." }, 503);

  let watch = same;
  const lastSent = same && same.updated;
  // Started on campswoop.com in a browser logged in to this address's account (app.js sends the login cookie): the
  // account proved the address already, so the watch goes on at once and its email only confirms it. Accounts don't
  // confirm; without one, the email's confirm link is what starts the alert. Only from the site's own Origin, as
  // /account takes nothing else (the login cookie is SameSite=Lax as well).
  const account = request.headers.get("Origin") === env.SITE && (await session(request, env))?.email === email;
  // Logged in to a sign-up for the address instead: a new watch is that sign-up's, so its profile shows it before the
  // address is confirmed, and the confirm link opened in this browser verifies the address too, so the answer says
  // where to open it.
  const starter = account ? null : await signupHere(request, env, email);
  const here = "Open it in this browser and tap Start my alerts: that also verifies your email and turns your account on.";
  // Otherwise an address with an account confirms in the app: its email has no confirm link, only the way to Your
  // alerts, where its owner logs in and taps Confirm. The answer here is the same either way, so it never tells anyone
  // whether an address has an account.
  const inApp = !account && !starter && Boolean(await env.DB.prepare("SELECT 1 AS ok FROM accounts WHERE email = ?").bind(email).first("ok"));
  // Same pending sign-up again: resend the confirm email, but not more than every 10 minutes. An account's goes on.
  if (watch && !account && watch.updated > ago(600e3)) {
    return json({ ok: true, message: starter ? `We just sent a confirm link to ${email}. Check your inbox and spam folder. ${here}`
      : `We just emailed ${email} to confirm this alert. Check your inbox and spam folder.` });
  }
  // Confirmation emails stop at SIGNUP_EMAIL_LIMIT a day, so a flood of sign-ups can't use up the alerts' share.
  // Counted in sends under its own key beside the day's total.
  const signupEmails = await env.DB.prepare(
    "INSERT INTO sends (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1 RETURNING count")
    .bind(`${todayEastern()} sign-ups`).first("count");
  if (signupEmails > SIGNUP_EMAIL_LIMIT) {
    console.log(`Daily sign-up email limit reached (${SIGNUP_EMAIL_LIMIT})`);
    return json({ error: "CampSwoop has sent all the sign-up emails it can today. Please try again tomorrow." }, 429);
  }
  if (watch) {
    await env.DB.prepare("UPDATE watches SET updated = ? WHERE id = ?").bind(now, watch.id).run();
  } else {
    watch = { id: randomId(9), token: randomId(24), email, link, name, check_in: checkIn, check_out: checkOut,
              camping, length, status: "pending", created: now, updated: now, ip };
    await env.DB.prepare(
      "INSERT INTO watches (id, token, email, link, name, check_in, check_out, camping, length, status, created, updated, ip, signup) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(watch.id, watch.token, email, link, name, checkIn, checkOut, camping, length, "pending", now, now, ip, starter?.salt ?? null).run();
  }
  const sent = account
    ? await sendEmail(env, email, alertOnEmail(env, watch), unsubscribeHeaders(env, watch))
    : await sendEmail(env, email, inApp ? confirmInAppEmail(env, watch) : confirmationEmail(env, watch));
  if (!sent.ok) {
    // Don't let a failed send count as sent: drop a new sign-up, or let a repeat one try again right away.
    await (lastSent
      ? env.DB.prepare("UPDATE watches SET updated = ? WHERE id = ?").bind(lastSent, watch.id)
      : env.DB.prepare("DELETE FROM watches WHERE id = ?").bind(watch.id)).run();
    return json({ error: sent.error }, 503);
  }
  if (account) {
    const problem = await turnOn(env, watch); // which tells the owner, as a confirm link's tap does
    if (problem) return json({ error: TURN_ON_PROBLEMS[problem] }, 409);
    return json({ ok: true, on: true, message: `You're all set: your alert for ${displayName(watch.name)} is on, and we emailed you a confirmation.` });
  }
  return json({ ok: true, message: starter ? `Almost done: we emailed a confirm link to ${email}. ${here}`
    : `Almost done: check your email at ${email} to confirm your alert.` });
}

// Counts links people paste from booking sites CampSwoop doesn't support yet, to decide what to add next.
async function requested(request, env) {
  let host = "";
  try {
    host = String((await request.json()).host || "").toLowerCase().replace(/^www\./, "");
  } catch { /* ignore */ }
  if (/^[a-z0-9.-]{3,100}$/.test(host)) {
    await env.DB.prepare("INSERT INTO requested_sites (host, count) VALUES (?, 1) ON CONFLICT(host) DO UPDATE SET count = count + 1")
      .bind(host).run();
  }
  return json({ ok: true });
}

// The campground's real name, where that's one quick request; throws NotFound for a bad link.
async function lookUp(source, link, camping) {
  const get = url => fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
  if (source === "recgov") {
    let [, kind, id] = link.match(SOURCES[0].pattern);
    if (kind.toLowerCase() === "campsites") {
      const site = await get(`https://www.recreation.gov/api/camps/campsites/${id}`);
      if (site.status === 404) throw new NotFound();
      if (!site.ok) return null;
      id = (await site.json()).campsite.facility_id;
    }
    const response = await get(`https://www.recreation.gov/api/camps/campgrounds/${id}`);
    if (response.status === 404) throw new NotFound();
    if (!response.ok) return null;
    const campground = (await response.json()).campground;
    const states = [...new Set((campground.addresses || []).map(a => a.state_code).filter(Boolean))];
    return campground.facility_name + (states.length === 1 ? `, ${states[0]}` : "");
  }
  if (source === "firefly") {
    const slug = link.match(SOURCES[1].pattern)[1];
    const response = await get(`https://app.fireflyreservations.com/reserve/property/${slug}`);
    if (!response.ok) return null;
    const page = await response.text();
    if (!/name="PropertyGUID" value="[0-9a-fA-F-]{36}"/.test(page)) throw new NotFound();
    const units = [...((page.match(/<select name="UnitType"[^>]*>([\s\S]*?)<\/select>/) || [])[1] || "")
      .matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
    if (camping === "tent" && units.length && !units.some(unit => /tent/i.test(unit))) {
      throw new NotFound("That campground doesn't take tent bookings online. Choose \"Any site\" instead.");
    }
    const title = page.match(/<title>\s*Reserve \|\s*([^<]+?)\s*<\/title>/);
    return title ? decodeEntities(title[1]) : null;
  }
  if (source === "camis") {
    // The park's name from its own booking site's list of parks, as alerts.py's Camis.name() does.
    const [, host, location] = link.match(
      /https?:\/\/((?:[\w-]+\.)*(?:goingtocamp\.com|pc\.gc\.ca|bcparks\.ca|ontarioparks\.ca))\/\S*?[?&]resourceLocationId=(-?\d+)/i);
    const response = await get(`https://${host.toLowerCase()}/api/resourceLocation`);
    if (!response.ok) return null;
    const park = (await response.json()).find(p => String(p.resourceLocationId) === location);
    if (!park) throw new NotFound();
    return park.localizedValues?.[0]?.fullName || null;
  }
  return null;
}

// --- Links in emails -----------------------------------------------------------

async function confirm(request, url, env) {
  const params = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
  const watch = await findWatch(env, params);
  if (!watch) return notFoundPage(env);
  if (watch.status === "pending" && request.method === "GET") {
    // A button rather than confirming on the visit itself, so an email scanner that opens links can't start
    // alerts for a sign-up someone else made. In the browser that signed up on campswoop.com, it says the tap also
    // turns that login on.
    const here = await signupHere(request, env, watch.email);
    return page(env, "One More Tap", `<p class="lead">Start your alerts and we'll email you the moment one site is free for every night of your stay.</p>
      ${facts(watch)}
      ${here ? `<p class="note">This also turns on the login you signed up for on campswoop.com in this browser.</p>` : ""}
      <div class="actions">${postForm("/confirm", watch, "Start my alerts")}</div>`, { kicker: "Confirm your alert" });
  }
  const fromList = request.method === "POST" && params.get("back");
  let cookies = [];
  if (watch.status === "pending") {
    if (await turnOn(env, watch)) return fullPage(env);
    // The email proves the address and the sign-up cookie the browser, when the press comes from this page itself.
    if (fromHere(request)) cookies = await turnOnSignup(request, env, watch.email);
  } else if (watch.status !== "active" && !fromList) {
    return page(env, "This Alert Has Ended", `<p class="lead">Alerts for this stay have ended.</p>${facts(watch)}
      <div class="actions">${pageButton(env.SITE, "Sign up again")}</div>`, { kicker: "Alert ended" });
  }
  if (fromList) return withCookies(goBack(watch), cookies);
  return withCookies(page(env, "You're All Set", `
    <p class="lead">We'll email you the moment one site is free for every night of your stay.</p>
    ${facts(watch)}
    <p class="note">If a site is open right now, you'll hear from us within about 5 minutes. Sites go fast, so keep an eye on your email.</p>
    ${inboxTip(env)}
    <div class="actions">${pageButton(env.SITE, "Watch another campground")}${pageLink(manageLink(watch), "Manage your alerts")}</div>
    ${await loginBox(request, env, watch, { on: cookies.length > 0 })}`,
    { kicker: "Alert confirmed" }), cookies);
}

async function stop(request, url, env) {
  const params = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
  const watch = await findWatch(env, params);
  if (!watch) return notFoundPage(env);
  const live = watch.status === "active" || watch.status === "pending";
  if (request.method === "POST" && params.get("back")) { // the Stop button on the list of alerts
    if (live) await setStatus(env, watch.id, "stopped");
    return goBack(watch);
  }
  if (!live) {
    return page(env, "Already Stopped", `<p class="lead">You're not getting alerts for this stay.</p>${facts(watch)}
      <div class="actions">${pageButton(env.SITE, "Sign up again")}</div>`, { kicker: "Nothing to stop" });
  }
  if (request.method === "GET") {
    // A button rather than stopping on the visit itself, so email link scanners can't stop alerts.
    return page(env, "Stop This Alert?", `<p class="lead">You won't get any more emails for this stay.</p>${facts(watch)}
      <div class="actions">${stopForm(watch, "Stop these alerts")}</div>`, { kicker: "Stop alerts" });
  }
  await setStatus(env, watch.id, "stopped");
  return page(env, "Alert Stopped", `<p class="lead">You won't get more alerts for this stay.</p>${facts(watch)}
    <div class="actions">${pageButton(env.SITE, "Watch another campground")}</div>`, { kicker: "Stopped" });
}

// One-click unsubscribe from the email app's own button (RFC 8058).
async function unsubscribe(url, env) {
  const watch = await findWatch(env, url.searchParams);
  if (watch && (watch.status === "active" || watch.status === "pending")) await setStatus(env, watch.id, "stopped");
  return new Response("Unsubscribed", { status: 200 });
}

// --- Your alerts -------------------------------------------------------------------
//
// Every alert for one address, in two places. /manage lists them for anyone holding a link from an alert email.
// Your alerts on campswoop.com (docs/alerts/) lists them after logging in with an email and a password, through
// the JSON API under /account. The browser turns the password into a key (PBKDF2, 600,000 rounds of SHA-256,
// salted with the address), so this Worker never sees a password and spends next to no time on one; it keeps a
// SHA-256 of the key with a random salt (accounts). Logging in sets a random cookie for LOGGED_IN_DAYS, stored only
// as a hash (sessions). CampSwoop sends only two kinds of email, the confirm link and the alerts, and those prove an
// address. Sign Up on the site logs the browser in at once (a claim session; the password waits in signups), to a
// profile with the alerts started from it on campswoop.com and none of the address's others, until a page opened from
// one of those emails, in a browser logged in that way, confirms the address and makes the password its login. Any of
// those pages also offers Create a login or Set a new password. Logged in, the password can be changed on the site
// with the current one, and Delete account (the password again) deletes the login and every alert on it. Otherwise
// logins stay when the address's last watch is gone: people camp a few times a year.

async function manage(request, url, env) {
  const watch = await findWatch(env, url.searchParams);
  if (!watch) return notFoundPage(env);
  return alertList(request, env, watch);
}

// Where a watch stands on a list of alerts, and the buttons it gets there.
function watchState(watch, today = todayEastern()) {
  const live = watch.status === "active" || watch.status === "pending";
  const restartable = watch.status === "stopped" && watch.check_in >= today;
  return {
    live,
    label: watch.status === "pending" ? "Waiting for you to confirm" : live ? "" : restartable ? "Stopped" : "Ended",
    actions: watch.status === "active" ? ["stop"] : watch.status === "pending" ? ["confirm", "stop"] : restartable ? ["restart"] : [],
  };
}

const ACTION_LABELS = { confirm: "Confirm", stop: "Stop", restart: "Restart" };

// The list behind the link in alert emails. Its buttons post each watch's own link details, as the email links do,
// then come back here ("back").
async function alertList(request, env, watch) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM watches WHERE email = ? ORDER BY status IN ('stopped', 'ended'), check_in, created").bind(watch.email).all();
  const today = todayEastern();
  const items = results.map(w => {
    const { live, label, actions } = watchState(w, today);
    const buttons = actions.map(action => postForm(`/${action}`, w, ACTION_LABELS[action], action === "confirm" ? "btn" : "btn btn-ghost", "manage"));
    return `<li${live ? "" : ' class="past"'}><div><strong>${esc(displayName(w.name))}</strong>
      <span>${esc(describeStay(w))} · ${esc(rig(w))}</span>${label ? `<em>${label}</em>` : ""}</div>
      ${buttons.length ? `<div class="row-actions">${buttons.join("")}</div>` : ""}</li>`;
  }).join("");
  // In a browser logged in to a sign-up for the address, turning that login on is what the page was opened for: first.
  const here = await signupHere(request, env, watch.email);
  const box = await loginBox(request, env, watch, { here });
  return page(env, "Your Alerts", `<p class="lead">For ${esc(watch.email)}</p>
    ${here ? box : ""}
    ${items ? `<ul class="alerts">${items}</ul>` : `<p class="note">No alerts right now.</p>`}
    <div class="actions">${pageButton(env.SITE, "Watch another campground")}</div>
    ${here ? "" : box}`, { kicker: "Your alerts" });
}

// Restart a stopped alert from the list, if its stay hasn't begun. The checker forgot it when it stopped, so it
// starts fresh, like a new sign-up.
async function restart(request, env) {
  const watch = await findWatch(env, new URLSearchParams(await request.text()));
  if (!watch) return notFoundPage(env);
  if (watchState(watch).actions.includes("restart")) {
    const problem = await turnOn(env, watch);
    if (problem === "yours") {
      return page(env, "Stop One First", `<p class="lead">${TURN_ON_PROBLEMS.yours}</p>
        ${facts(watch)}<div class="actions">${pageButton(manageLink(watch), "Back to your alerts")}</div>`, { kicker: "Too many alerts", status: 409 });
    }
    if (problem) return fullPage(env);
  }
  return goBack(watch);
}

// Starts a pending or stopped watch, within the limits: everyone's total, and for a stopped one the person's own
// (a pending one already counts toward that). Names the limit in the way ("yours" or "full"), or "" once it's on.
async function turnOn(env, watch) {
  const [mine, active] = (await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ? AND status IN ('pending', 'active')").bind(watch.email),
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE status = 'active'"),
  ])).map(result => result.results[0].n);
  if (watch.status !== "pending" && mine >= MAX_WATCHES_PER_PERSON) return "yours";
  if (active >= MAX_ACTIVE_WATCHES) return "full";
  await setStatus(env, watch.id, "active");
  if (watch.status === "pending") {
    tellOwner(env, "New alert", async () =>
      `${displayName(watch.name)}\n${describeStay(watch)}\n${active + 1} of ${MAX_ACTIVE_WATCHES} alerts on now`);
  }
  return "";
}

const TURN_ON_PROBLEMS = {
  yours: `You can watch up to ${MAX_WATCHES_PER_PERSON} stays at a time. Stop one, then restart this one.`,
  full: "Sorry, CampSwoop is watching as many campgrounds as it can right now. Please try again in a few days.",
};

// Under the pages opened from an email, which prove the address already. In the browser that signed up on
// campswoop.com, a tap turns that login on (or it just did: `on`); a browser logged in to the address goes to its
// profile. Otherwise a button makes a login for Your alerts without another email, or sets a new password for one.
async function loginBox(request, env, watch, { on = false, here: known } = {}) {
  const site = esc(env.SITE);
  const [has, here, login] = on ? [] : await Promise.all([
    env.DB.prepare("SELECT 1 AS ok FROM accounts WHERE email = ?").bind(watch.email).first("ok"),
    known === undefined ? signupHere(request, env, watch.email) : known,
    session(request, env),
  ]);
  if (here) {
    return `<div class="tip login"><p class="tip-label">Your sign-up</p>
      <p class="tip-text">You signed up on campswoop.com in this browser. Turn your login on to see and manage all your
      alerts there${has ? "; its password replaces the one this address had" : ""}.</p>
      <div class="actions">${postForm("/create-login", watch, "Turn on my login", "btn btn-ghost")}</div></div>`;
  }
  if (on || login?.email === watch.email) {
    return `<div class="tip login"><p class="tip-label">${on ? "Your login is on" : "Logged in"}</p>
      <p class="tip-text">This browser is logged in on campswoop.com, where you can see and manage all your alerts.</p>
      <div class="actions"><a class="btn btn-ghost" href="${site}/alerts/">Go to your profile</a>${on ? ""
        : postForm("/create-login", watch, "Set a new password", "link")}</div></div>`;
  }
  return `<div class="tip login"><p class="tip-label">${has ? "Your login" : "Optional"}</p>
    <p class="tip-text">${has ? "Log in on campswoop.com any time to see and manage all your alerts."
      : "Make a password to see and manage all your alerts on campswoop.com, any time, without finding an email first."}</p>
    <div class="actions">${has ? `<a class="btn btn-ghost" href="${site}/alerts/">Log in</a>${postForm("/create-login", watch, "Set a new password", "link")}`
      : postForm("/create-login", watch, "Create a login", "btn btn-ghost")}</div></div>`;
}

// The button in that box. In the browser that signed up, it turns that login on and logs in, with nothing to type.
// Otherwise (Create a login, Set a new password) it makes a link to set a password and opens it on campswoop.com,
// rather than emailing it.
async function createLogin(request, env) {
  if (!fromHere(request)) return elsewherePage(env);
  const watch = await findWatch(env, new URLSearchParams(await request.text()));
  if (!watch) return notFoundPage(env);
  const cookies = await turnOnSignup(request, env, watch.email);
  if (cookies.length) return withCookies(seeOther(`${env.SITE}/alerts/`), cookies);
  return seeOther(`${env.SITE}/alerts/#setup=${await newSetupLink(env, watch.email)}`);
}

// A sign-up waits SIGNUP_DAYS for an email to confirm its address, or for as long as a watch started from it is kept
// (activeWatches drops it after that). For a signups row `u`, bound to signupCutoff().
const KEPT_SIGNUP = "(u.created > ? OR EXISTS (SELECT 1 FROM watches w WHERE w.email = u.email AND w.signup = u.salt))";

// The sign-up this browser is logged in to, if any: its login cookie names a claim session (from signing up, or
// logging in with that sign-up's password). Its address, when the login ends, and the sign-up's salt and hash.
async function claimHere(request, env) {
  const secret = cookieValue(request, SESSION_COOKIE);
  if (!/^[\w-]{20,64}$/.test(secret)) return null;
  return env.DB.prepare("SELECT s.email, s.expires, u.salt, u.hash FROM sessions s JOIN signups u ON u.email = s.email " +
    `WHERE s.id = ? AND s.kind = 'claim' AND s.expires > ? AND ${KEPT_SIGNUP}`)
    .bind(await sha256(secret), new Date().toISOString(), signupCutoff()).first();
}

// The sign-up waiting for this address, when this browser is logged in to it.
async function signupHere(request, env, email) {
  const claim = await claimHere(request, env);
  return claim && claim.email === email ? claim : null;
}

// A page opened from a CampSwoop email proves the address, and the cookie proves this browser is logged in to that
// address's sign-up: the sign-up's password becomes the address's login (replacing an old one, which logs every other
// browser out) and this browser is logged in to it in full. Returns the cookies to set; none when this browser isn't
// logged in to a sign-up for the address. Only whoever knows a sign-up's password can be logged in to it, so the
// owner's taps never turn on a stranger's sign-up for their address.
async function turnOnSignup(request, env, email) {
  const chosen = await signupHere(request, env, email);
  if (!chosen) return [];
  const now = new Date().toISOString();
  const first = !(await env.DB.prepare("SELECT 1 FROM accounts WHERE email = ?").bind(email).first());
  await env.DB.batch([
    tallyFirstLogin(env, email),
    env.DB.prepare("INSERT INTO accounts (email, salt, hash, created, updated) VALUES (?1, ?2, ?3, ?4, ?4) " +
      "ON CONFLICT(email) DO UPDATE SET salt = ?2, hash = ?3, updated = ?4").bind(email, chosen.salt, chosen.hash, now),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND kind IN ('browser', 'claim', 'setup')").bind(email),
    env.DB.prepare("DELETE FROM signups WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM login_tries WHERE id = ?").bind(await triesId(env, email)),
  ]);
  if (first) accountMade(env);
  // An account's watches need no confirming, so the ones started from this sign-up that still wait for their confirm
  // links go on now too: this browser started them, and the email just proved it's the address's.
  const { results: waiting } = await env.DB.prepare("SELECT * FROM watches WHERE email = ? AND signup = ? AND status = 'pending'")
    .bind(email, chosen.salt).all();
  for (const watch of waiting) await turnOn(env, watch);
  const { secret } = await newSession(env, email);
  return [sessionCookie(secret, LOGGED_IN_DAYS * 86400)];
}

function withCookies(response, cookies) {
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

// A link to set a password: a random secret, kept only as its hash, that works once within SETUP_LINK_MINUTES.
// Only an address's newest link works.
async function newSetupLink(env, email) {
  const secret = randomId(24), now = new Date();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE kind = 'setup' AND email = ?").bind(email),
    env.DB.prepare("INSERT INTO sessions (id, kind, email, created, expires) VALUES (?, 'setup', ?, ?, ?)")
      .bind(await sha256(secret), email, now.toISOString(), new Date(+now + SETUP_LINK_MINUTES * 60e3).toISOString()),
  ]);
  return secret;
}

// Browsers say where a request came from (Sec-Fetch-Site). Create a login must come from these pages, so another
// website can't do it in someone's browser. Browsers too old to say are let through. (Checking Origin wouldn't work:
// with these pages' no-referrer policy, browsers send "null".)
function fromHere(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  return !site || site === "same-origin" || site === "none";
}

// --- Your alerts on campswoop.com: the login API ---------------------------------------

async function accountApi(request, url, env) {
  const { pathname } = url, method = request.method;
  // Only campswoop.com may use these. Browsers send Origin with every request a page's script makes to another host,
  // and no page can fake it; posts must also be JSON, which a form on another website can't send.
  if (!siteOrigins(env).includes(request.headers.get("Origin"))) return json({ error: "Open Your alerts on campswoop.com." }, 403);
  let body = {};
  if (method === "POST") {
    if (!/^application\/json\b/i.test(request.headers.get("Content-Type") || "")) return json({ error: RELOAD }, 415);
    try { body = await request.json(); } catch { body = null; }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: RELOAD }, 400);
  }
  if (method === "GET" && pathname === "/account") return currentAccount(request, env);
  if (method === "POST" && pathname === "/account/login") return logIn(env, body);
  if (method === "POST" && pathname === "/account/signup") return signUp(env, body);
  if (method === "POST" && pathname === "/account/logout") return logOut(request, env);
  if (method === "POST" && pathname === "/account/alert") return changeAlert(request, env, body);
  if (method === "POST" && pathname === "/account/setup") return checkSetup(env, body);
  if (method === "POST" && pathname === "/account/password") return setPassword(env, body);
  if (method === "POST" && pathname === "/account/change") return changePassword(request, env, body);
  if (method === "POST" && pathname === "/account/delete") return deleteAccount(request, env, body);
  return json({ error: "not found" }, 404);
}

const RELOAD = "Something went wrong. Reload the page and try again.";
const PAUSED = `Too many wrong passwords for this address. Wait ${LOGIN_PAUSE_MINUTES} minutes, or set a new one from the link in any CampSwoop email.`;
const EXPIRED_LINK = "That link has expired. Open the link in any CampSwoop email and choose Create a login (or Set a new password) again.";

// The logged-in address and when its login ends, from a cookie that matches an unexpired session of the address's
// login. A browser logged in to a sign-up (claim) isn't, here: it can't see or change the address's alerts.
async function session(request, env) {
  const secret = cookieValue(request, SESSION_COOKIE);
  if (!/^[\w-]{20,64}$/.test(secret)) return null;
  return env.DB.prepare("SELECT email, expires FROM sessions WHERE id = ? AND kind = 'browser' AND expires > ?")
    .bind(await sha256(secret), new Date().toISOString()).first();
}

// Not being logged in is an ordinary answer here (the page shows the login form), not an error. A browser logged in to
// a sign-up whose address isn't confirmed yet gets its address and the alerts started from it (pending).
async function currentAccount(request, env) {
  const login = await session(request, env);
  if (login) return json(await accountData(env, login));
  const claim = await claimHere(request, env);
  return json(claim ? await pendingData(env, claim) : { email: null });
}

// What Your alerts shows: the address, when its login ends, and each alert as the list on /manage has it.
async function accountData(env, { email, expires }) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM watches WHERE email = ? ORDER BY status IN ('stopped', 'ended'), check_in, created").bind(email).all();
  const today = todayEastern();
  return { email, expires, alerts: results.map(w => alertItem(w, today)) };
}

// Logged in to a sign-up (pending): only the alerts started from it on campswoop.com, none of the address's others,
// until an email confirms the address. A stranger who signs up with someone's address sees only what they started.
async function pendingData(env, { email, expires, salt }) {
  const { results } = await env.DB.prepare("SELECT * FROM watches WHERE email = ? AND signup = ? " +
    "ORDER BY status IN ('stopped', 'ended'), check_in, created").bind(email, salt).all();
  const today = todayEastern();
  // For the profile's Verify your email: a confirm link is out for an alert started from the sign-up (waiting), or one
  // went on from its email in another browser (on), which leaves this one still to open a CampSwoop email.
  const has = status => results.some(w => w.status === status);
  return { email, expires, pending: true, waiting: has("pending"), on: has("active"), alerts: results.map(w => alertItem(w, today, true)) };
}

// One alert on Your alerts. Before the address is confirmed (pending) the only button is Stop: confirming takes the
// email, and restarting would skip it.
function alertItem(w, today, pending = false) {
  const state = watchState(w, today);
  if (pending) {
    if (w.status === "pending") state.label = "Confirm it from the email we sent";
    state.actions = state.live ? ["stop"] : [];
  }
  return { id: w.id, name: displayName(w.name), stay: describeStay(w), rig: rig(w), ...state };
}

async function logIn(env, body) {
  const email = cleanEmail(body.email), key = body.key;
  if (!validEmail(email) || typeof key !== "string" || !PASSWORD_KEY.test(key)) return json({ error: "Enter your email and password." }, 400);
  const tries = await triesId(env, email);
  if (await paused(env, tries)) return json({ error: PAUSED }, 429);
  if (await rightPassword(env, email, key)) {
    await env.DB.prepare("DELETE FROM login_tries WHERE id = ?").bind(tries).run();
    return startSession(env, email);
  }
  // The password of a sign-up waiting for its address to be confirmed logs in to that sign-up: the address and the
  // alerts started from it. Only whoever chose that password gets in, and it tells them nothing else about the address.
  // It doesn't clear the wrong-password count, which would let a stranger's own sign-up reset the pause on someone's
  // address.
  const waiting = await waitingSignup(env, email, key);
  if (waiting) return startClaim(env, email, waiting);
  // A wrong password and an address without a login get the same answer and both count toward the pause, so neither
  // tells anyone whether the address uses CampSwoop.
  if (await wrongTry(env, tries)) return json({ error: PAUSED }, 429);
  return json({ error: "That email and password don't match." }, 401);
}

// Sign Up on Your alerts: an address and the key the browser made from a password. CampSwoop emails only confirm links
// and alerts, so nothing is sent. The password waits (signups) and this browser is logged in to it at once (a claim
// session), seeing the address and the alerts started from it, none yet. A page opened from one of CampSwoop's emails,
// in a browser logged in that way, proves the address and makes the password its login (turnOnSignup). A stranger who
// signs up with someone else's address sees only what they start themselves. A new sign-up for an address replaces
// the one waiting (logging out browsers logged in to that one), and the answer is the same for every address.
async function signUp(env, body) {
  const email = cleanEmail(body.email), key = body.key;
  if (!validEmail(email)) return json({ error: "That email address doesn't look right." }, 400);
  if (typeof key !== "string" || !PASSWORD_KEY.test(key)) return json({ error: RELOAD }, 400);
  const today = await env.DB.prepare("SELECT count FROM tally WHERE name = 'signups' AND day = ?").bind(todayEastern()).first("count");
  if (today >= MAX_SITE_SIGNUPS_PER_DAY) {
    console.log(`Daily Sign Up limit reached (${MAX_SITE_SIGNUPS_PER_DAY})`);
    return json({ error: "CampSwoop has taken all the sign-ups it can today. Please try again tomorrow." }, 429);
  }
  const salt = randomId(16), now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO signups (email, salt, hash, created) VALUES (?1, ?2, ?3, ?4) " +
      "ON CONFLICT(email) DO UPDATE SET salt = ?2, hash = ?3, created = ?4").bind(email, salt, await sha256(`${salt}:${key}`), now),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND kind = 'claim'").bind(email),
    tally(env, "signups"),
  ]);
  const count = (today || 0) + 1;
  tellOwner(env, "New sign-up", async () => "Someone signed up on campswoop.com. It becomes an account once they confirm it " +
    `from a CampSwoop email.\n${count} sign-up${count === 1 ? "" : "s"} today`);
  return startClaim(env, email, { salt });
}

// The sign-up waiting for an address, when the key is its password.
async function waitingSignup(env, email, key) {
  const chosen = await env.DB.prepare(`SELECT u.salt, u.hash FROM signups u WHERE u.email = ? AND ${KEPT_SIGNUP}`)
    .bind(email, signupCutoff()).first();
  return chosen && safeEqual(await sha256(`${chosen.salt}:${key}`), chosen.hash) ? chosen : null;
}

// Logs this browser in to a waiting sign-up for LOGGED_IN_DAYS, as long as the sign-up is kept.
async function startClaim(env, email, signup) {
  const login = await newSession(env, email, { kind: "claim" });
  const response = json(await pendingData(env, { email, expires: login.expires, salt: signup.salt }));
  response.headers.set("Set-Cookie", sessionCookie(login.secret, LOGGED_IN_DAYS * 86400));
  return response;
}

async function rightPassword(env, email, key) {
  const login = await env.DB.prepare("SELECT salt, hash FROM accounts WHERE email = ?").bind(email).first();
  return Boolean(login) && safeEqual(await sha256(`${login.salt}:${key}`), login.hash);
}

const paused = (env, tries) => env.DB.prepare("SELECT 1 AS paused FROM login_tries WHERE id = ? AND paused_until > ?")
  .bind(tries, new Date().toISOString()).first("paused");

// Counts a wrong password toward the pause; true once this one starts it.
async function wrongTry(env, tries) {
  const now = new Date(), since = new Date(+now - LOGIN_PAUSE_MINUTES * 60e3).toISOString();
  const failures = await env.DB.prepare(
    "INSERT INTO login_tries (id, failures, first) VALUES (?1, 1, ?2) ON CONFLICT(id) DO UPDATE SET " +
    "failures = CASE WHEN first > ?3 THEN failures + 1 ELSE 1 END, first = CASE WHEN first > ?3 THEN first ELSE ?2 END, " +
    "paused_until = NULL RETURNING failures").bind(tries, now.toISOString(), since).first("failures");
  if (failures < MAX_LOGIN_FAILURES) return false;
  await env.DB.prepare("UPDATE login_tries SET paused_until = ? WHERE id = ?")
    .bind(new Date(+now + LOGIN_PAUSE_MINUTES * 60e3).toISOString(), tries).run();
  return true;
}

// Logs a browser in to the address (or, as a claim, to its waiting sign-up): a new random cookie, stored only as its
// hash. At most 10 browsers stay logged in each way; an 11th logs out the one that logged in longest ago.
async function newSession(env, email, { kind = "browser", expires = new Date(Date.now() + LOGGED_IN_DAYS * 86400e3) } = {}) {
  const secret = randomId(32), now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sessions (id, kind, email, created, expires) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256(secret), kind, email, now, expires.toISOString()),
    env.DB.prepare("DELETE FROM sessions WHERE kind = ?1 AND email = ?2 AND id NOT IN " +
      "(SELECT id FROM sessions WHERE kind = ?1 AND email = ?2 ORDER BY created DESC LIMIT 10)").bind(kind, email),
  ]);
  return { secret, expires: expires.toISOString() };
}

async function startSession(env, email) {
  const { secret, expires } = await newSession(env, email);
  const response = json(await accountData(env, { email, expires }));
  response.headers.set("Set-Cookie", sessionCookie(secret, LOGGED_IN_DAYS * 86400));
  return response;
}

async function logOut(request, env) {
  const secret = cookieValue(request, SESSION_COOKIE);
  if (/^[\w-]{20,64}$/.test(secret)) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ? AND kind IN ('browser', 'claim')").bind(await sha256(secret)).run();
  }
  const response = json({ email: null });
  response.headers.set("Set-Cookie", sessionCookie("", 0));
  return response;
}

// Stop, Confirm or Restart on Your alerts. A button pressed twice, or in a tab left open, just gets the list as it
// is now.
async function changeAlert(request, env, { id, action }) {
  const login = await session(request, env);
  if (!login) return changePendingAlert(request, env, { id, action });
  const watch = typeof id === "string" && await env.DB.prepare("SELECT * FROM watches WHERE id = ? AND email = ?").bind(id, login.email).first();
  let problem = "";
  if (watch && watchState(watch).actions.includes(action)) {
    if (action === "stop") await setStatus(env, watch.id, "stopped");
    else problem = TURN_ON_PROBLEMS[await turnOn(env, watch)] || "";
  }
  const data = await accountData(env, login);
  return problem ? json({ ...data, error: problem }, 409) : json(data);
}

// The same, logged in to a sign-up: Stop, on an alert started from it.
async function changePendingAlert(request, env, { id, action }) {
  const claim = await claimHere(request, env);
  if (!claim) return json({ email: null, error: "Your login has ended. Log in again." }, 401);
  const watch = typeof id === "string" && await env.DB.prepare("SELECT * FROM watches WHERE id = ? AND email = ? AND signup = ?")
    .bind(id, claim.email, claim.salt).first();
  if (watch && action === "stop" && alertItem(watch, todayEastern(), true).actions.includes("stop")) await setStatus(env, watch.id, "stopped");
  return json(await pendingData(env, claim));
}

// Change password on Your alerts, logged in: the current password first, so a browser someone else left logged in
// can't take the login over; wrong ones count toward the same pause as logging in. Logs out every other browser and
// drops a sign-up waiting for the address, as setting a password from an email's page does.
async function changePassword(request, env, { current, key }) {
  const login = await session(request, env);
  if (!login) return json({ email: null, error: "Your login has ended. Log in again." }, 401);
  if ([current, key].some(k => typeof k !== "string" || !PASSWORD_KEY.test(k))) return json({ error: RELOAD }, 400);
  const tries = await triesId(env, login.email);
  if (await paused(env, tries)) return json({ error: PAUSED }, 429);
  if (!await rightPassword(env, login.email, current)) {
    if (await wrongTry(env, tries)) return json({ error: PAUSED }, 429);
    return json({ error: "That isn't your current password." }, 403);
  }
  const salt = randomId(16), now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE accounts SET salt = ?, hash = ?, updated = ? WHERE email = ?").bind(salt, await sha256(`${salt}:${key}`), now, login.email),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND kind IN ('browser', 'claim', 'setup') AND id <> ?")
      .bind(login.email, await sha256(cookieValue(request, SESSION_COOKIE))),
    env.DB.prepare("DELETE FROM signups WHERE email = ?").bind(login.email),
    env.DB.prepare("DELETE FROM login_tries WHERE id = ?").bind(tries),
  ]);
  return json(await accountData(env, login));
}

// Delete account on Your alerts: the password first, as for Change password, and wrong ones count toward the same
// pause. Logged in, it deletes the address's login and every alert on it, email address and all, a sign-up waiting
// for the address, and every browser's login (they're logged out). Logged in to a sign-up (pending), only that sign-up
// and the alerts started from it: a stranger who signed up with someone's address can't touch the address's own login
// or alerts, and the address's wrong-password count stays. Nothing is emailed; the alerts just stop, and the owner's
// Discord hears of it.
async function deleteAccount(request, env, { key }) {
  const login = await session(request, env);
  const claim = login ? null : await claimHere(request, env);
  if (!login && !claim) return json({ email: null, error: "Your login has ended. Log in again." }, 401);
  if (typeof key !== "string" || !PASSWORD_KEY.test(key)) return json({ error: RELOAD }, 400);
  const email = (login || claim).email, tries = await triesId(env, email);
  if (await paused(env, tries)) return json({ error: PAUSED }, 429);
  const right = login ? await rightPassword(env, email, key) : safeEqual(await sha256(`${claim.salt}:${key}`), claim.hash);
  if (!right) {
    if (await wrongTry(env, tries)) return json({ error: PAUSED }, 429);
    return json({ error: "That isn't your password." }, 403);
  }
  const on = await (login
    ? env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ? AND status = 'active'").bind(email)
    : env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ? AND signup = ? AND status = 'active'").bind(email, claim.salt)).first("n");
  await env.DB.batch(login ? [
    env.DB.prepare("DELETE FROM watches WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM accounts WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM signups WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM login_tries WHERE id = ?").bind(tries),
  ] : [
    env.DB.prepare("DELETE FROM watches WHERE email = ? AND signup = ?").bind(email, claim.salt),
    env.DB.prepare("DELETE FROM signups WHERE email = ? AND salt = ?").bind(email, claim.salt),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND kind = 'claim'").bind(email),
  ]);
  const alerts = on ? `, with ${on} alert${on === 1 ? "" : "s"} on` : "";
  if (login) {
    tellOwner(env, "Account deleted", async () => {
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first("n");
      return `Someone deleted their CampSwoop account${alerts}.\n${n} account${n === 1 ? "" : "s"} now`;
    });
  } else {
    tellOwner(env, "Sign-up deleted", async () => `Someone deleted a sign-up that wasn't confirmed yet${alerts}.`);
  }
  const response = json({ email: null, deleted: true });
  response.headers.set("Set-Cookie", sessionCookie("", 0));
  return response;
}

// A link to set a password, opened on the page: which address it's for. Reading it doesn't use it up.
async function checkSetup(env, { setup }) {
  const id = await setupId(setup);
  const email = id && await env.DB.prepare("SELECT email FROM sessions WHERE id = ? AND kind = 'setup' AND expires > ?")
    .bind(id, new Date().toISOString()).first("email");
  if (!email) return json({ error: EXPIRED_LINK }, 404);
  const hasLogin = await env.DB.prepare("SELECT 1 AS ok FROM accounts WHERE email = ?").bind(email).first("ok");
  return json({ email, hasLogin: Boolean(hasLogin) });
}

// Saving the password uses the link up, logs out every other browser, ends any pause and drops a sign-up waiting for
// the address (this password is the one that counts now), then logs this browser in.
async function setPassword(env, { setup, key }) {
  if (typeof key !== "string" || !PASSWORD_KEY.test(key)) return json({ error: "Choose a password." }, 400);
  const id = await setupId(setup), now = new Date().toISOString();
  const email = id && await env.DB.prepare("DELETE FROM sessions WHERE id = ? AND kind = 'setup' AND expires > ? RETURNING email")
    .bind(id, now).first("email");
  if (!email) return json({ error: EXPIRED_LINK }, 404);
  const salt = randomId(16);
  const first = !(await env.DB.prepare("SELECT 1 FROM accounts WHERE email = ?").bind(email).first());
  await env.DB.batch([
    tallyFirstLogin(env, email),
    env.DB.prepare("INSERT INTO accounts (email, salt, hash, created, updated) VALUES (?1, ?2, ?3, ?4, ?4) " +
      "ON CONFLICT(email) DO UPDATE SET salt = ?2, hash = ?3, updated = ?4").bind(email, salt, await sha256(`${salt}:${key}`), now),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND kind IN ('browser', 'claim', 'setup')").bind(email),
    env.DB.prepare("DELETE FROM signups WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM login_tries WHERE id = ?").bind(await triesId(env, email)),
  ]);
  if (first) accountMade(env);
  return startSession(env, email);
}

const setupId = async secret => typeof secret === "string" && /^[\w-]{20,64}$/.test(secret) ? sha256(secret) : "";
// login_tries is keyed by a hash of the address with a secret, so the table names nobody.
const triesId = (env, email) => sha256(`login|${email}|${env.API_TOKEN}`);
const cleanEmail = text => typeof text === "string" ? text.trim().toLowerCase().slice(0, 300) : "";
const sessionCookie = (value, maxAge) => `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
const signupCutoff = () => new Date(Date.now() - SIGNUP_DAYS * 86400e3).toISOString();

// Running counts for the stats page, by day: one more of `name` today.
const tally = (env, name) => env.DB.prepare("INSERT INTO tally (name, day, count) VALUES (?, ?, 1) " +
  "ON CONFLICT(name, day) DO UPDATE SET count = count + 1").bind(name, todayEastern());
// One more login made, if the address has none yet: goes in the same batch, just before the statement that makes it.
const tallyFirstLogin = (env, email) => env.DB.prepare("INSERT INTO tally (name, day, count) " +
  "SELECT 'logins', ?, 1 WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE email = ?) " +
  "ON CONFLICT(name, day) DO UPDATE SET count = count + 1").bind(todayEastern(), email);

// A message to the owner's own Discord channel, through the webhook in OWNER_DISCORD_WEBHOOK (a Worker secret; without
// one, nothing is sent), which the Discord app on the owner's phone shows: a sign-up on the site, an account made, an
// alert turned on or an account deleted. It runs after the answer (env.later), at most OWNER_MESSAGES_PER_DAY a day
// (counted in sends), and mentions nobody. `text` never holds an email address: every message passes through Discord,
// and anyone holding the webhook's link can post to that channel. ?wait=true makes a message Discord didn't save an
// error rather than a silent 204.
const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/;
function tellOwner(env, title, text) {
  const hook = (env.OWNER_DISCORD_WEBHOOK || "").trim();
  if (!hook) return;
  env.later((async () => {
    if (!DISCORD_WEBHOOK.test(hook)) return console.log("OWNER_DISCORD_WEBHOOK isn't a Discord webhook link");
    const sent = await env.DB.prepare("INSERT INTO sends (day, count) VALUES (?, 1) " +
      "ON CONFLICT(day) DO UPDATE SET count = count + 1 RETURNING count").bind(`${todayEastern()} owner`).first("count");
    if (sent > OWNER_MESSAGES_PER_DAY) return;
    const last = sent === OWNER_MESSAGES_PER_DAY
      ? `\nThat's ${OWNER_MESSAGES_PER_DAY} messages today, the most a day: the rest are on your numbers page.` : "";
    const response = await fetch(`${hook}?wait=true`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "CampSwoop", content: `**${title}**\n${await text()}${last}`.slice(0, 2000), allowed_mentions: { parse: [] } }),
    });
    if (!response.ok) console.log(`Message to the owner failed: ${response.status}`);
  })().catch(error => console.log(`Message to the owner failed: ${error.message}`)));
}

// The owner's message for an address's first login, turned on from a sign-up or chosen on a page an email opened.
const accountMade = env => tellOwner(env, "New account", async () => {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first("n");
  return `Someone made a CampSwoop account.\n${n} account${n === 1 ? "" : "s"} now`;
});

function cookieValue(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return "";
}

// --- API for the checker -------------------------------------------------------

async function activeWatches(env) {
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - UNCONFIRMED_DAYS * 86400e3).toISOString();
  const forget = new Date(Date.now() - FORGET_DAYS * 86400e3).toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE watches SET status = 'ended', updated = ? WHERE status IN ('pending', 'active') AND check_in < ?")
      .bind(now, todayEastern()),
    env.DB.prepare("UPDATE watches SET status = 'ended', updated = ? WHERE status = 'pending' AND created < ?").bind(now, cutoff),
    // Nobody needs a finished watch's address: delete the whole row FORGET_DAYS after it stopped or ended.
    env.DB.prepare("DELETE FROM watches WHERE status IN ('stopped', 'ended') AND updated < ?").bind(forget),
    // A sign-up on the site needs no watch: it goes after SIGNUP_DAYS, unless an email confirms the address first or a
    // watch was started from it (then it stays as long as that watch does), and browsers logged in to it go with it.
    // Logins stay when the address's last watch is gone (people camp a few times a year); logged-in browsers and links
    // to set a password go when they expire. Wrong-password counts are kept a day.
    env.DB.prepare("DELETE FROM signups WHERE created < ? AND NOT EXISTS " +
      "(SELECT 1 FROM watches w WHERE w.email = signups.email AND w.signup = signups.salt)").bind(signupCutoff()),
    env.DB.prepare("DELETE FROM sessions WHERE expires < ? OR (kind = 'claim' AND email NOT IN (SELECT email FROM signups))").bind(now),
    env.DB.prepare("DELETE FROM login_tries WHERE first < ? AND (paused_until IS NULL OR paused_until < ?)")
      .bind(new Date(Date.now() - 86400e3).toISOString(), now),
  ]);
  const { results } = await env.DB.prepare(
    "SELECT id, link, name, check_in, check_out, camping, length FROM watches WHERE status = 'active' ORDER BY created").all();
  const counts = await env.DB.prepare(
    "SELECT COUNT(DISTINCT CASE WHEN status = 'active' THEN email END) AS people, " +
    "SUM(status = 'pending') AS pending FROM watches WHERE status IN ('active', 'pending')").first();
  const sent = await env.DB.prepare("SELECT count FROM sends WHERE day = ?").bind(todayEastern()).first("count");
  return json({ watches: results, people: counts.people || 0, pending: counts.pending || 0, emails_today: sent || 0 });
}

async function notify(request, env) {
  const body = await request.json();
  const watch = await env.DB.prepare("SELECT * FROM watches WHERE id = ? AND status = 'active'").bind(String(body.id)).first();
  if (!watch) return json({ error: "no active watch with that id" }, 404);
  const message = checkedMessage(body);
  if (!message) return json({ error: "subject, text and html are required" }, 400);
  const result = await sendEmail(env, watch.email, withFooter(env, watch, message), unsubscribeHeaders(env, watch));
  return result.ok ? json({ ok: true }) : json({ error: result.error }, result.limited ? 429 : 502);
}

async function end(request, env) {
  const body = await request.json();
  const watch = await env.DB.prepare("SELECT * FROM watches WHERE id = ? AND status IN ('pending', 'active')")
    .bind(String(body.id)).first();
  if (!watch) return json({ error: "no active watch with that id" }, 404);
  await setStatus(env, watch.id, "ended");
  const message = checkedMessage(body);
  if (message) {
    await sendEmail(env, watch.email, { subject: message.subject, text: `${message.text.trimEnd()}\n\n--\nCampSwoop · campswoop.com\n`, html: message.html });
  }
  return json({ ok: true });
}

function checkedMessage(body) {
  const { subject, text, html } = body;
  if ([subject, text, html].some(part => typeof part !== "string" || !part) || subject.length > 200 || text.length > 20000 || html.length > 60000) return null;
  return { subject, text, html };
}

// --- Email -----------------------------------------------------------------------

async function sendEmail(env, to, { subject, text, html }, headers = {}) {
  const count = await env.DB.prepare(
    "INSERT INTO sends (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1 RETURNING count")
    .bind(todayEastern()).first("count");
  if (count > DAILY_EMAIL_LIMIT) {
    console.log(`Daily email limit reached (${DAILY_EMAIL_LIMIT})`);
    return { ok: false, limited: true, error: "CampSwoop has sent all the email it can today. Please try again tomorrow." };
  }
  if (env.RESEND_API_KEY === "log") { // local testing (.dev.vars): print instead of sending
    console.log(`EMAIL to ${to}\nSubject: ${subject}\nHeaders: ${JSON.stringify(headers)}\n${text}`);
    return { ok: true };
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "User-Agent": "CampSwoop/1.0" },
    body: JSON.stringify({ from: env.FROM, to: [to], reply_to: env.REPLY_TO, subject, text, html: emailDocument(html), headers }),
  });
  if (!response.ok) {
    console.log(`Resend refused an email: ${response.status} ${await response.text()}`);
    return { ok: false, error: "We couldn't send email just now. Please try again in a few minutes." };
  }
  return { ok: true };
}

function confirmationEmail(env, watch) {
  const url = `${env.API_URL}/confirm?w=${watch.id}&t=${watch.token}`;
  const name = displayName(watch.name), stay = describeStay(watch);
  const subject = `Confirm your CampSwoop alert: ${name}, ${shortDates(watch)}`;
  const text = [
    "Tap this link to confirm and start your alerts:", url, "",
    `Campground: ${name}`, `Stay: ${stay}`, `Camping in: ${rig(watch)}`, "",
    "Once you confirm, CampSwoop checks every 5 minutes and emails you as soon as a site is free for every night of your stay.", "",
    "Found this in Promotions or Spam? Move it to your inbox (Primary, in Gmail) so your alerts land there too.", "",
    "Didn't sign up? Ignore this email and you won't hear from us again.", "", "CampSwoop · campswoop.com",
  ].join("\n");
  const html = emailHtml([
    `<p class="cs-big" style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:32px;line-height:1.15;font-weight:700;color:#f4efe6">${esc(name)}</p>`,
    para(`${esc(stay)}<br>Camping in: ${esc(rig(watch))}`),
    button(url, "Confirm my alert"),
    rule(),
    para("Once you confirm, CampSwoop checks every 5 minutes and emails you the moment one site is free for every night of your stay.", "font-size:16px"),
    para(`<strong style="color:#f4efe6">Found this in Promotions or Spam?</strong> Move it to your inbox (Primary, in Gmail) so your alerts land there too.`, "font-size:16px"),
  ], { kicker: "Confirm your alert", preheader: `Tap to confirm your alert for ${name}, ${shortDates(watch)}.` }) +
    emailFooter(`Didn't sign up? Ignore this email and you won't hear from us again.<br>${emailLink(env.SITE, "campswoop.com", "#8f877c")}`);
  return { subject, text, html };
}

// A watch for an address with an account, started without that login: its owner confirms it in the app, logged in to
// Your alerts, where it waits on the list with a Confirm button. So no confirm link here, only the way there; left
// unconfirmed, it ends on its own like any other.
function confirmInAppEmail(env, watch) {
  const name = displayName(watch.name), stay = describeStay(watch), profile = `${env.SITE}/alerts/`;
  const subject = `Confirm your CampSwoop alert: ${name}, ${shortDates(watch)}`;
  const text = [
    "You have a CampSwoop account, so you confirm this alert on campswoop.com: log in to Your alerts and tap Confirm.", profile, "",
    `Campground: ${name}`, `Stay: ${stay}`, `Camping in: ${rig(watch)}`, "",
    "Once you confirm, CampSwoop checks every 5 minutes and emails you as soon as a site is free for every night of your stay.", "",
    "Found this in Promotions or Spam? Move it to your inbox (Primary, in Gmail) so your alerts land there too.", "",
    "Didn't sign up? Ignore this email and you won't hear from us again.", "", "CampSwoop · campswoop.com",
  ].join("\n");
  const html = emailHtml([
    `<p class="cs-big" style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:32px;line-height:1.15;font-weight:700;color:#f4efe6">${esc(name)}</p>`,
    para(`${esc(stay)}<br>Camping in: ${esc(rig(watch))}`),
    button(profile, "Confirm in Your alerts"),
    rule(),
    para("You have a CampSwoop account, so you confirm this alert on campswoop.com: log in to Your alerts and tap Confirm. Once you do, CampSwoop checks every 5 minutes and emails you the moment one site is free for every night of your stay.", "font-size:16px"),
    para(`<strong style="color:#f4efe6">Found this in Promotions or Spam?</strong> Move it to your inbox (Primary, in Gmail) so your alerts land there too.`, "font-size:16px"),
  ], { kicker: "Confirm your alert", preheader: `Log in to Your alerts to confirm your alert for ${name}, ${shortDates(watch)}.` }) +
    emailFooter(`Didn't sign up? Ignore this email and you won't hear from us again.<br>${emailLink(env.SITE, "campswoop.com", "#8f877c")}`);
  return { subject, text, html };
}

// A watch started on campswoop.com logged in to the address's account is on already (the account proved the address),
// so its email only confirms it: nothing to tap, the alerts' own footer (Stop these alerts, All your alerts), and a
// button to Your alerts on the site. The name comes from the booking site, as in every email.
function alertOnEmail(env, watch) {
  const name = displayName(watch.name), stay = describeStay(watch), profile = `${env.SITE}/alerts/`;
  const subject = `Your CampSwoop alert is on: ${name}, ${shortDates(watch)}`;
  const text = [
    "Your alert is on. You started it on campswoop.com, logged in, so there's nothing to confirm.", "",
    `Campground: ${name}`, `Stay: ${stay}`, `Camping in: ${rig(watch)}`, "",
    "CampSwoop checks every 5 minutes and emails you as soon as a site is free for every night of your stay.", "",
    `See and manage your alerts on campswoop.com: ${profile}`, "",
    "Found this in Promotions or Spam? Move it to your inbox (Primary, in Gmail) so your alerts land there too.",
  ].join("\n");
  const html = emailHtml([
    `<p class="cs-big" style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:32px;line-height:1.15;font-weight:700;color:#f4efe6">${esc(name)}</p>`,
    para(`${esc(stay)}<br>Camping in: ${esc(rig(watch))}`),
    button(profile, "See your alerts"),
    rule(),
    para("You started this alert on campswoop.com, logged in, so there's nothing to confirm. CampSwoop checks every 5 minutes and emails you the moment one site is free for every night of your stay.", "font-size:16px"),
    para(`<strong style="color:#f4efe6">Found this in Promotions or Spam?</strong> Move it to your inbox (Primary, in Gmail) so your alerts land there too.`, "font-size:16px"),
  ], { kicker: "Alert confirmed", preheader: `Your alert for ${name}, ${shortDates(watch)} is on.` });
  return withFooter(env, watch, { subject, text, html });
}

function withFooter(env, watch, { subject, text, html }) {
  const stopUrl = `${env.API_URL}/stop?w=${watch.id}&t=${watch.token}`;
  const manageUrl = `${env.API_URL}/manage?w=${watch.id}&t=${watch.token}`;
  return {
    subject,
    text: `${text.trimEnd()}\n\n--\nStop these alerts: ${stopUrl}\nAll your alerts: ${manageUrl}\nCampSwoop · campswoop.com\n`,
    html: html + emailFooter(`${emailLink(stopUrl, "Stop these alerts", "#bdb4a8")} · ${emailLink(manageUrl, "All your alerts", "#bdb4a8")} · CampSwoop`),
  };
}

function unsubscribeHeaders(env, watch) {
  return { "List-Unsubscribe": `<${env.API_URL}/unsubscribe?w=${watch.id}&t=${watch.token}>`,
           "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

// The logo above a dark card in the site's colours, the same pieces alerts.py uses for alerts (keep the two in
// step, sizes and class names included). Tables and inline styles, because email apps drop most CSS; the <style>
// in emailDocument() only changes things on phones, where apps that read it put the card edge to edge. The card
// is 640 px on a computer; anything narrower than the card and its margins gets the phone layout.
const EMAIL_FONT = "'Helvetica Neue',Helvetica,Arial,sans-serif";
const EMAIL_LOGO = "https://campswoop.com/assets/email-logo.png"; // 528x72 PNG of the site's header lockup; email apps don't show SVG
const EMAIL_CSS = `
  @media only screen and (max-width: 680px) {
    .cs-outer { padding: 20px 0 28px !important; }
    .cs-head { padding: 0 20px 18px !important; }
    .cs-card { padding: 30px 20px 14px !important; border-left: 0 !important; border-right: 0 !important; }
    .cs-foot-outer { padding: 0 0 32px !important; }
    .cs-foot { padding: 0 20px !important; }
    .cs-big { font-size: 26px !important; }
    .cs-btn { width: 100% !important; }
    .cs-btn a { display: block !important; text-align: center !important; }
  }`;

// Every email goes out as a whole document, so phones get the viewport and the <style> above.
function emailDocument(body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><style>${EMAIL_CSS}</style></head>` +
    `<body style="margin:0;padding:0;background:#0b0a09">${body}</body></html>`;
}

function emailHtml(parts, { kicker = "CampSwoop", preheader = "" } = {}) {
  const hidden = preheader ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${esc(preheader)}</div>` : "";
  return `${hidden}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b0a09" style="background:#0b0a09">` +
    `<tr><td class="cs-outer" align="center" style="padding:36px 16px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px">` +
    `<tr><td class="cs-head" style="padding:0 2px 20px"><a href="https://campswoop.com" style="text-decoration:none">` +
    `<img src="${EMAIL_LOGO}" width="198" height="27" alt="CampSwoop" style="display:block;border:0;outline:none;color:#f4efe6;font-family:${EMAIL_FONT};font-size:15px;font-weight:700;letter-spacing:3px"></a></td></tr>` +
    `<tr><td class="cs-card" bgcolor="#141210" style="background:#141210;border:1px solid #2e2a26;padding:40px 40px 20px;font-family:${EMAIL_FONT};font-size:17px;line-height:1.6;color:#f4efe6">` +
    `<p style="margin:0 0 16px;font-family:${EMAIL_FONT};font-size:13px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:#ff6a3d">${esc(kicker)}</p>` +
    `${parts.join("")}</td></tr></table></td></tr></table>`;
}

// Small print under the card, lined up with the logo: the stop and manage links under alerts, or a note.
function emailFooter(htmlText) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b0a09" style="background:#0b0a09">` +
    `<tr><td class="cs-foot-outer" align="center" style="padding:0 16px 36px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px">` +
    `<tr><td class="cs-foot" style="padding:0 2px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.6;color:#8f877c">${htmlText}</td></tr>` +
    `</table></td></tr></table>`;
}

function para(htmlText, style = "") {
  return `<p style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:17px;line-height:1.6;color:#bdb4a8;${style}">${htmlText}</p>`;
}

function emailLink(url, label, color = "#f4efe6") {
  return `<a href="${esc(url)}" style="color:${color};text-decoration:underline">${esc(label)}</a>`;
}

function button(url, label) {
  return `<table role="presentation" class="cs-btn" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 26px"><tr>` +
    `<td bgcolor="#ff4a1c" style="background:#ff4a1c;border-radius:2px">` +
    `<a href="${esc(url)}" style="display:inline-block;padding:18px 34px;font-family:${EMAIL_FONT};font-size:15px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#170a05;text-decoration:none">${esc(label)}</a>` +
    `</td></tr></table>`;
}

function rule() {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px"><tr>` +
    `<td style="border-top:1px solid #2e2a26;font-size:0;line-height:0;height:1px">&nbsp;</td></tr></table>`;
}

// --- The owner's numbers -------------------------------------------------------------

// How many accounts CampSwoop has made, and how it's doing, at a link only the owner has: /stats/<STATS_TOKEN> (a
// Worker secret). Counts only, never an address. Without the secret, or with a wrong token, it's an unknown address.
async function stats(url, env) {
  const token = url.pathname.slice("/stats/".length);
  if (!env.STATS_TOKEN || !safeEqual(token, env.STATS_TOKEN)) return json({ error: "not found" }, 404);
  const today = todayEastern(), now = new Date().toISOString();
  const [tallies, days, accounts, waiting, browsers, watches, sent] = (await env.DB.batch([
    env.DB.prepare("SELECT name, SUM(count) AS total, SUM(CASE WHEN day >= ?1 THEN count ELSE 0 END) AS week, " +
      "SUM(CASE WHEN day = ?2 THEN count ELSE 0 END) AS today, MIN(day) AS since FROM tally GROUP BY name").bind(easternDay(-6), today),
    env.DB.prepare("SELECT day, name, count FROM tally WHERE day >= ? ORDER BY day DESC").bind(easternDay(-13)),
    env.DB.prepare("SELECT COUNT(*) AS n FROM accounts"),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM signups u WHERE ${KEPT_SIGNUP}`).bind(signupCutoff()),
    env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'browser' AND expires > ?").bind(now),
    env.DB.prepare("SELECT COUNT(DISTINCT CASE WHEN status = 'active' THEN email END) AS people, " +
      "SUM(status = 'active') AS active, SUM(status = 'pending') AS pending FROM watches"),
    env.DB.prepare("SELECT count FROM sends WHERE day = ?").bind(today),
  ])).map(result => result.results);
  const counted = name => tallies.find(t => t.name === name) || {};
  const made = counted("logins"), joined = counted("signups");
  const since = [made.since, joined.since].filter(Boolean).sort()[0] || today;
  const several = (n, one, many = `${one}s`) => `${n || 0} ${n === 1 ? one : many}`;
  const span = t => `${t.total || 0} all time · ${t.week || 0} this week · ${t.today || 0} today`;
  const byDay = {};
  for (const { day, name, count } of days) (byDay[day] ||= { signups: 0, logins: 0 })[name] = count;
  const list = rows => `<dl class="facts">${rows.map(([label, value]) =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>`;
  return page(env, "CampSwoop Numbers", `<p class="lead">Counted since ${esc(dayName(since))}, ${since.slice(0, 4)}. An account is
    made when someone's sign-up is confirmed from a CampSwoop email, or they choose a password on a page one opened.</p>
    ${list([
      ["Accounts made", span(made)],
      ["Sign-ups on the site", span(joined)],
      ["Accounts now", String(accounts[0].n)],
      ["Not confirmed yet", several(waiting[0].n, "sign-up")],
      ["Logged-in browsers", String(browsers[0].n)],
      ["Alerts on", `${watches[0].active || 0} for ${several(watches[0].people, "person", "people")} · ${watches[0].pending || 0} waiting to confirm`],
      ["Emails today", `${sent[0]?.count || 0} of ${DAILY_EMAIL_LIMIT}`],
    ])}
    <div class="tip"><p class="tip-label">Last 14 days</p>${Object.keys(byDay).length ? "" : `<p class="tip-text">Nothing yet.</p>`}</div>
    ${Object.keys(byDay).length ? list(Object.entries(byDay).map(([day, n]) =>
      [dayName(day), `${several(n.signups, "sign-up")} · ${several(n.logins, "account")} made`])) : ""}
    <p class="note">This link is the key to this page, so keep it to yourself.</p>`,
    { kicker: "Owner only" });
}

// The Eastern-time date n days from today, as YYYY-MM-DD.
function easternDay(n) {
  const date = new Date(`${todayEastern()}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

// --- Pages -----------------------------------------------------------------------

// The confirm, stop and alerts pages wear the site's look: warm black, one ember accent, the serif for the
// headline (title case), Archivo for text and buttons, Chivo Mono for labels. Phones first, since most people
// arrive from an email: one column, a full-width button; wider screens centre the column in the window.
function page(env, title, body, { kicker = "", status = 200 } = {}) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)} · CampSwoop</title>
<meta name="theme-color" content="#0b0a09"><meta name="color-scheme" content="dark"><meta name="robots" content="noindex">
<link rel="icon" href="${env.SITE}/assets/icon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&family=Chivo+Mono:wght@400..500&family=Noto+Serif+Display:wdth,wght@75..90,400&display=swap">
<style>
  :root { --ground: #0b0a09; --line: rgba(244, 239, 230, 0.1); --line-strong: rgba(244, 239, 230, 0.24); --ink: #f4efe6;
    --ink-2: #bdb4a8; --ink-3: #8f877c; --ember: #ff4a1c; --ember-hi: #ff6a3d; --on-ember: #170a05;
    --mono: "Chivo Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace; --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    --gutter: max(20px, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px)); color-scheme: dark; }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
  body { margin: 0; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; background: var(--ground); color: var(--ink);
    font: 17px/1.6 "Archivo", "Helvetica Neue", Arial, sans-serif; -webkit-font-smoothing: antialiased; }
  header { padding: calc(10px + env(safe-area-inset-top, 0px)) var(--gutter) 10px; border-bottom: 1px solid var(--line); }
  .brand { display: inline-flex; align-items: center; gap: 12px; min-height: 44px; color: var(--ink); text-decoration: none;
    font-stretch: 125%; font-weight: 800; font-size: 14px; letter-spacing: 0.2em; text-transform: uppercase; }
  .brand svg { width: 24px; height: 24px; fill: var(--ember); }
  main { flex: 1; width: 100%; max-width: calc(600px + 2 * var(--gutter)); margin: 0 auto;
    padding: 36px var(--gutter) calc(48px + env(safe-area-inset-bottom, 0px)); }
  .kicker { margin: 0 0 12px; font: 400 12px/1.4 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--ember-hi); }
  h1 { margin: 0 0 14px; font-family: "Noto Serif Display", "Bodoni 72", Didot, Georgia, serif; font-weight: 400; font-stretch: 82%;
    font-size: clamp(40px, 11vw, 64px); line-height: 1.02; letter-spacing: -0.01em; text-wrap: balance; }
  p { margin: 0 0 16px; color: var(--ink-2); text-wrap: pretty; }
  .lead { margin-bottom: 26px; font-size: 18px; line-height: 1.5; }
  .note { margin-bottom: 26px; font-size: 15px; color: var(--ink-3); }
  .tip { margin: 0 0 26px; padding-top: 16px; border-top: 1px solid var(--line); }
  .tip .tip-label { margin: 0 0 6px; font: 400 11px/1.5 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--ember-hi); }
  .tip .tip-text { margin: 0; font-size: 15px; line-height: 1.55; }
  .facts { margin: 0 0 24px; border-top: 1px solid var(--line); }
  .facts div { display: grid; grid-template-columns: 1fr; gap: 2px; padding: 13px 0; border-bottom: 1px solid var(--line); }
  .facts dt { font: 400 11px/1.5 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--ink-3); }
  .facts dd { margin: 0; color: var(--ink); font-size: 17px; line-height: 1.45; }
  .actions { display: flex; flex-direction: column; align-items: stretch; gap: 6px; margin-top: 8px; }
  .actions form { display: flex; flex-direction: column; }
  .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; padding: 0 26px; border: 0; border-radius: 2px;
    background: var(--ember); color: var(--on-ember); font: inherit; font-size: 13px; font-weight: 700; font-stretch: 112%; letter-spacing: 0.16em;
    text-transform: uppercase; text-decoration: none; text-align: center; cursor: pointer; -webkit-user-select: none; user-select: none;
    transition: background-color 0.2s, color 0.2s, box-shadow 0.2s, transform 0.16s var(--ease-out); }
  .btn:active { transform: scale(0.97); background: var(--ember-hi); }
  .btn-ghost { background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1px var(--line-strong); }
  .btn-ghost:active { background: rgba(244, 239, 230, 0.08); }
  .link { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; color: var(--ink); font-size: 15px;
    text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 5px; transition: color 0.2s, text-decoration-color 0.2s; }
  a, button { touch-action: manipulation; }
  :focus-visible { outline: 2px solid var(--ember); outline-offset: 3px; }
  form { margin: 0; }
  .alerts { list-style: none; padding: 0; margin: 0 0 24px; border-top: 1px solid var(--line); }
  .alerts li { display: grid; grid-template-columns: 1fr; gap: 12px; padding: 18px 0; border-bottom: 1px solid var(--line); }
  .alerts strong { display: block; color: var(--ink); font-size: 17px; font-weight: 700; line-height: 1.35; }
  .alerts span { display: block; margin-top: 2px; color: var(--ink-2); font-size: 15px; line-height: 1.5; }
  .alerts em { display: block; margin-top: 6px; font: 400 11px/1.5 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--ember-hi); font-style: normal; }
  .alerts form { display: flex; flex-direction: column; }
  .alerts .btn { min-height: 44px; padding: 0 18px; }
  .alerts .row-actions { display: flex; gap: 8px; }
  .alerts .row-actions form { flex: 1; }
  .alerts .past strong { color: var(--ink-2); }
  .alerts .past em { color: var(--ink-3); }
  .login { margin: 40px 0 0; }
  .login .actions { margin-top: 18px; }
  .login + .alerts, .login + .note { margin-top: 32px; }
  button.link { padding: 0; border: 0; background: none; font: inherit; font-size: 15px; cursor: pointer; }
  @media (min-width: 560px) {
    .facts div { grid-template-columns: 132px 1fr; gap: 16px; }
    .facts dt { padding-top: 4px; }
    .actions { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 8px 28px; }
    .alerts li { grid-template-columns: 1fr auto; align-items: center; gap: 20px; }
    .alerts .row-actions form { flex: none; }
  }
  @media (min-width: 760px) {
    header { padding-top: calc(14px + env(safe-area-inset-top, 0px)); padding-bottom: 14px; }
    main { display: flex; flex-direction: column; justify-content: center; padding-top: 56px; padding-bottom: 88px; }
  }
  @media (hover: hover) and (pointer: fine) {
    .btn:hover { background: var(--ember-hi); }
    .btn-ghost:hover { background: transparent; color: var(--ember-hi); box-shadow: inset 0 0 0 1px var(--ember); }
    .link:hover { color: var(--ember-hi); text-decoration-color: var(--ember-hi); }
  }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style></head>
<body><header><a class="brand" href="${env.SITE}"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M2 21.5c6.5-.6 11-3.8 14-9.5 2.4 4.6 6.6 8.4 14 9.5-7.6 2.3-11.8 1.3-14-1.8-3 3.2-7.4 4-14 1.8z"/></svg>CampSwoop</a></header>
<main>${kicker ? `<p class="kicker">${esc(kicker)}</p>` : ""}<h1>${esc(title)}</h1>${body}</main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

function notFoundPage(env) {
  return page(env, "Link Not Found", `<p class="lead">This link doesn't work. It may be mistyped or from an alert that has ended.</p>
    <div class="actions">${pageButton(env.SITE, "Sign up again")}</div>`, { kicker: "Nothing here", status: 404 });
}

// What a watch is for, in labelled rows: the same three facts on every page about it.
function facts(watch) {
  const rows = [["Campground", displayName(watch.name)], ["Dates", describeStay(watch)], ["Camping in", capitalize(rig(watch))]];
  return `<dl class="facts">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>`;
}

// A one-button form that posts a watch's link details back here: confirming and stopping take a press, not a visit.
// On the list of alerts, "back" says to return to it.
function postForm(action, watch, label, className = "btn", back = "") {
  return `<form method="post" action="${action}"><input type="hidden" name="w" value="${esc(watch.id)}">` +
         `<input type="hidden" name="t" value="${esc(watch.token)}">${back ? `<input type="hidden" name="back" value="${esc(back)}">` : ""}` +
         `<button class="${className}" type="submit">${esc(label)}</button></form>`;
}

const stopForm = (watch, label, className) => postForm("/stop", watch, label, className);
const goBack = watch => seeOther(manageLink(watch));

function elsewherePage(env) {
  return page(env, "Try That Here", `<p class="lead">That came from another website, so CampSwoop ignored it.</p>
    <div class="actions">${pageButton(env.SITE, "Back to CampSwoop")}</div>`, { kicker: "Not done", status: 403 });
}

function fullPage(env) {
  return page(env, "CampSwoop Is Full", `<p class="lead">Sorry, CampSwoop is watching as many campgrounds as it can right now. Please try again in a few days.</p>`,
    { kicker: "Try again soon" });
}

function seeOther(location) {
  return new Response(null, { status: 303, headers: { Location: location, "cache-control": "no-store" } });
}

// Gmail often files CampSwoop's email under Promotions, where an alert can sit unseen until the site is gone.
function inboxTip(env) {
  const sender = /<([^>]+)>/.exec(env.FROM || "")?.[1] || "alerts@campswoop.com";
  return `<div class="tip"><p class="tip-label">Check Promotions</p><p class="tip-text">Gmail often files CampSwoop under ` +
    `Promotions or in Spam. Move our confirmation email to your inbox (Primary, in Gmail) so alerts from ${esc(sender)} land there too.</p></div>`;
}

const pageButton = (href, label) => `<a class="btn" href="${esc(href)}">${esc(label)}</a>`;
const pageLink = (href, label) => `<a class="link" href="${esc(href)}">${esc(label)}</a>`;
const manageLink = watch => `/manage?w=${encodeURIComponent(watch.id)}&t=${encodeURIComponent(watch.token)}`;

// --- Helpers ---------------------------------------------------------------------

async function findWatch(env, params) {
  const id = params.get("w") || "", token = params.get("t") || "";
  if (!/^[\w-]{6,40}$/.test(id) || !token) return null;
  const watch = await env.DB.prepare("SELECT * FROM watches WHERE id = ?").bind(id).first();
  return watch && safeEqual(watch.token, token) ? watch : null;
}

const validEmail = email => email.length <= 200 && /^[^\s@<>()",;:\\[\]]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);

function setStatus(env, id, status) {
  return env.DB.prepare("UPDATE watches SET status = ?, updated = ? WHERE id = ?").bind(status, new Date().toISOString(), id).run();
}

function authorized(request, env) {
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return Boolean(env.API_TOKEN) && safeEqual(given, env.API_TOKEN);
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

function corsHeaders(request, env) {
  // The site itself, with or without www, and over http until GitHub Pages enforces https. Its sign-up sends the login
  // cookie (a watch started while logged in to a sign-up is that sign-up's), so it may send credentials.
  const origin = request.headers.get("Origin") || "";
  const host = new URL(env.SITE).host;
  const allowed = ["https", "http"].flatMap(scheme => [`${scheme}://${host}`, `${scheme}://www.${host}`]);
  return allowed.includes(origin) ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", Vary: "Origin" } : {};
}

function withCors(response, request, env, headers = corsHeaders(request, env)) {
  const result = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  return result;
}

// campswoop.com's own pages, with or without www.
function siteOrigins(env) {
  const site = new URL(env.SITE);
  return [site.origin, `${site.protocol}//www.${site.host}`];
}

// Your alerts reads answers made with its login cookie, so they name the site exactly and allow credentials; no other
// website can read them.
function accountCors(request, env) {
  const origin = request.headers.get("Origin");
  return siteOrigins(env).includes(origin)
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", Vary: "Origin" } : { Vary: "Origin" };
}

const withAccountCors = (response, request, env) => withCors(response, request, env, accountCors(request, env));

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function todayEastern() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()); // YYYY-MM-DD
}

function parseDay(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  return !isNaN(date) && date.toISOString().startsWith(text) ? date : null;
}

const daysBetween = (a, b) => Math.round((b - a) / 86400e3);
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const dayName = text => new Date(`${text}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).replace(",", "");

function describeStay(watch) {
  const nights = daysBetween(parseDay(watch.check_in), parseDay(watch.check_out));
  return `${dayName(watch.check_in)} – ${dayName(watch.check_out)}, ${watch.check_out.slice(0, 4)} (${nights} night${nights === 1 ? "" : "s"})`;
}

function shortDates(watch) {
  const month = text => new Date(`${text}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const day = text => Number(text.slice(8, 10));
  return month(watch.check_in) === month(watch.check_out)
    ? `${month(watch.check_in)} ${day(watch.check_in)}–${day(watch.check_out)}`
    : `${month(watch.check_in)} ${day(watch.check_in)}–${month(watch.check_out)} ${day(watch.check_out)}`;
}

function rig(watch) {
  return watch.camping === "any" ? "any site" : CAMPING[watch.camping] + (watch.length ? `, ${watch.length} ft` : "");
}

const capitalize = text => text.charAt(0).toUpperCase() + text.slice(1);

// Booking sites often store names in capitals ("LONE PINE, CA"); show those in title case ("Lone Pine, CA"),
// keeping a closing state code and abbreviations like RV and OHV. Names with any lower case are left alone.
// alerts.py has the same rules in display_name(); keep the two in step.
const KEEP_CAPS = new Set(["RV", "RVS", "OHV", "ATV", "NF", "NRA", "NWR", "BLM", "USFS", "COE", "KOA", "SP", "SRA", "US", "USA", "II", "III", "IV"]);
const SMALL_WORDS = new Set(["an", "and", "at", "by", "for", "in", "of", "on", "or", "the", "to"]); // not "a": "Loop A"

function displayName(name) {
  const text = String(name || "").trim();
  const [, base, state] = text.match(/^(.*?)((?:,\s*[A-Z]{2})?)$/s);
  if (/[a-z]/.test(base) || !/[A-Z]/.test(base)) return text;
  const end = base.replace(/[\s)]+$/, "").length;
  let first = true;
  return base.replace(/[^\s\-\/()]+/g, (word, offset) => {
    const core = word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""), isFirst = first, isLast = offset + word.length >= end;
    first = false;
    if (KEEP_CAPS.has(core) || /\d/.test(core)) return word;
    const lower = word.toLowerCase();
    if (!isFirst && !isLast && SMALL_WORDS.has(core.toLowerCase()) && base[offset - 1] !== "(") return lower;
    return lower.replace(/[a-z]/, c => c.toUpperCase()).replace(/^([^a-z]*[A-Z])'([a-z])/, (_, head, c) => `${head}'${c.toUpperCase()}`);
  }) + state;
}

function randomId(bytes) {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function esc(text) {
  return String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function decodeEntities(text) {
  return text.replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|#39);/gi, (_, code) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[code.toLowerCase()];
    if (named) return named;
    return String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10));
  });
}
