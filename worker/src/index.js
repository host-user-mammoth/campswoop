// CampSwoop API at api.campswoop.com (Cloudflare Workers).
//
// The sign-up page posts here; this Worker stores the watch in D1 (binding DB), emails a confirm link,
// and serves the confirm, stop and manage pages, and the Your Alerts page people sign in to with an emailed
// link (no passwords). The checker (alerts.py on GitHub Actions) calls the
// /api/ endpoints with API_TOKEN to list active watches and to email a watcher. Only this Worker sees
// email addresses; it sends all email through Resend (RESEND_API_KEY).

const MAX_WATCHES_PER_PERSON = 3;
const MAX_ACTIVE_WATCHES = 50;
const MAX_NIGHTS = 14;
const MAX_DAYS_AHEAD = 400;
const MAX_SIGNUPS_PER_IP_PER_HOUR = 10;
const MAX_SIGNUPS_PER_EMAIL_PER_DAY = 6;
const DAILY_EMAIL_LIMIT = 90; // Resend's free plan stops at 100 a day
const SIGNUP_EMAIL_LIMIT = 60; // confirmation and sign-in emails a day; the rest of the 90 is kept for alerts
const UNCONFIRMED_DAYS = 7; // sign-ups never confirmed are dropped after this
const FORGET_DAYS = 30; // stopped and ended watches, email address and all, are deleted this long after they end
const SIGNIN_LINK_MINUTES = 60; // an emailed sign-in link works once, within this long
const SIGNED_IN_DAYS = 30; // how long a browser stays signed in to the Your Alerts page
const SESSION_COOKIE = "__Host-campswoop"; // the __Host- prefix: only ever sent to this host, over https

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
  async fetch(request, env) {
    const url = new URL(request.url);
    // Links carry each watch's secret token, so plain http is only ever sent on to https.
    if (url.protocol === "http:") return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301);
    return secured(await respond(request, url, env), env);
  },
};

async function respond(request, url, env) {
  const { pathname } = url;
  const method = request.method;
  try {
    // Each internet address gets the LIMITER's requests a minute (wrangler.toml); the checker's /api/ calls are exempt.
    if (env.LIMITER && method !== "OPTIONS" && !pathname.startsWith("/api/")) {
      const { success } = await env.LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
      if (!success) {
        const message = "That's a lot of requests in a short time. Wait a minute, then try again.";
        return pathname === "/signup" || pathname === "/requested"
          ? withCors(json({ error: message }, 429), request, env)
          : page(env, "Slow Down", `<p class="lead">${message}</p>`, { kicker: "Too many requests", status: 429 });
      }
    }
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...corsHeaders(request, env),
        "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    if (pathname === "/signup" && method === "POST") return withCors(await signup(request, env), request, env);
    if (pathname === "/requested" && method === "POST") return withCors(await requested(request, env), request, env);
    if (pathname === "/confirm" && (method === "GET" || method === "POST")) return confirm(request, url, env);
    if (pathname === "/stop" && (method === "GET" || method === "POST")) return stop(request, url, env);
    if (pathname === "/unsubscribe" && method === "POST") return unsubscribe(url, env);
    if (pathname === "/manage" && method === "GET") return manage(url, env);
    if (pathname === "/restart" && method === "POST") return restart(request, env);
    if (pathname === "/alerts" && method === "GET") return yourAlerts(request, env);
    if (pathname === "/alerts" && method === "POST") return requestSignIn(request, env);
    if (pathname === "/signin" && (method === "GET" || method === "POST")) return signIn(request, url, env);
    if (pathname === "/signout" && method === "POST") return signOut(request, env);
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
    return withCors(json({ error: "Something went wrong on our side. Try again in a minute." }, 500), request, env);
  }
}

// On every response. The pages run no scripts, so the policy allows none: only their own <style>, Google Fonts,
// the site's icon, and forms that post back here. Nothing may frame them, and browsers stay on https.
function secured(response, env) {
  const result = new Response(response.body, response);
  result.headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
    `font-src https://fonts.gstatic.com; img-src ${new URL(env.SITE).origin}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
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
    return json({ error: `You can watch up to ${MAX_WATCHES_PER_PERSON} stays at a time. Stop one first under Your alerts, or with the link in any CampSwoop email.` }, 400);
  }
  if (active >= MAX_ACTIVE_WATCHES) return json({ error: "CampSwoop is full right now. Please try again in a few days." }, 503);

  let watch = same;
  const lastSent = same && same.updated;
  // Same pending sign-up again: resend the confirm email, but not more than every 10 minutes.
  if (watch && watch.updated > ago(600e3)) {
    return json({ ok: true, message: `We just sent a confirm link to ${email}. Check your inbox and spam folder.` });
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
      "INSERT INTO watches (id, token, email, link, name, check_in, check_out, camping, length, status, created, updated, ip) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(watch.id, watch.token, email, link, name, checkIn, checkOut, camping, length, "pending", now, now, ip).run();
  }
  const sent = await sendEmail(env, email, confirmationEmail(env, watch));
  if (!sent.ok) {
    // Don't let a failed send count as sent: drop a new sign-up, or let a repeat one try again right away.
    await (lastSent
      ? env.DB.prepare("UPDATE watches SET updated = ? WHERE id = ?").bind(lastSent, watch.id)
      : env.DB.prepare("DELETE FROM watches WHERE id = ?").bind(watch.id)).run();
    return json({ error: sent.error }, 503);
  }
  return json({ ok: true, message: `Almost done: we emailed a confirm link to ${email}. Tap it to start your alerts.` });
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
    // alerts for a sign-up someone else made.
    return page(env, "One More Tap", `<p class="lead">Start your alerts and we'll email you the moment one site is free for every night of your stay.</p>
      ${facts(watch)}
      <div class="actions">${postForm("/confirm", watch, "Start my alerts")}</div>`, { kicker: "Confirm your alert" });
  }
  const fromList = request.method === "POST" && params.get("back");
  if (watch.status === "pending") {
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE status = 'active'").first("n");
    if (active >= MAX_ACTIVE_WATCHES) return fullPage(env);
    await env.DB.prepare("UPDATE watches SET status = 'active', updated = ? WHERE id = ?").bind(new Date().toISOString(), watch.id).run();
  } else if (watch.status !== "active" && !fromList) {
    return page(env, "This Alert Has Ended", `<p class="lead">Alerts for this stay have ended.</p>${facts(watch)}
      <div class="actions">${pageButton(env.SITE, "Sign up again")}</div>`, { kicker: "Alert ended" });
  }
  if (fromList) return goBack(params, watch);
  return page(env, "You're All Set", `
    <p class="lead">We'll email you the moment one site is free for every night of your stay.</p>
    ${facts(watch)}
    <p class="note">If a site is open right now, you'll hear from us within about 5 minutes. Sites go fast, so keep an eye on your email.</p>
    ${inboxTip(env)}
    <div class="actions">${pageButton(env.SITE, "Watch another campground")}${pageLink(manageLink(watch), "Manage your alerts")}</div>`,
    { kicker: "Alert confirmed" });
}

async function stop(request, url, env) {
  const params = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
  const watch = await findWatch(env, params);
  if (!watch) return notFoundPage(env);
  const live = watch.status === "active" || watch.status === "pending";
  if (request.method === "POST" && params.get("back")) { // the Stop button on a list of alerts
    if (live) await setStatus(env, watch.id, "stopped");
    return goBack(params, watch);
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
// Every alert for one address, opened from a link in an alert email (/manage) or signed in (/alerts). There are no
// passwords: the address is the account. Asking at /alerts emails a link that works once, within an hour; its
// button signs the browser in with a random cookie for SIGNED_IN_DAYS. The sessions table keeps only SHA-256
// hashes of the link and cookie secrets, and its rows go with the address's last watch.

async function manage(url, env) {
  const watch = await findWatch(env, url.searchParams);
  if (!watch) return notFoundPage(env);
  return alertList(env, watch.email, "manage");
}

async function yourAlerts(request, env) {
  const email = await signedIn(request, env);
  return email ? alertList(env, email, "alerts") : signInPage(env);
}

// The list's buttons post each watch's own link details, as the email links do, then come back to the list
// they were pressed on ("back"): the signed-in one, or the one an alert email opened.
async function alertList(env, email, back) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM watches WHERE email = ? ORDER BY status IN ('stopped', 'ended'), check_in, created").bind(email).all();
  const today = todayEastern();
  const items = results.map(w => {
    const live = w.status === "active" || w.status === "pending";
    const restartable = w.status === "stopped" && w.check_in >= today;
    const label = w.status === "pending" ? "Waiting for you to confirm" : live ? "" : restartable ? "Stopped" : "Ended";
    const buttons = w.status === "active" ? [postForm("/stop", w, "Stop", "btn btn-ghost", back)]
      : w.status === "pending" ? [postForm("/confirm", w, "Confirm", "btn", back), postForm("/stop", w, "Stop", "btn btn-ghost", back)]
      : restartable ? [postForm("/restart", w, "Restart", "btn btn-ghost", back)] : [];
    return `<li${live ? "" : ' class="past"'}><div><strong>${esc(displayName(w.name))}</strong>
      <span>${esc(describeStay(w))} · ${esc(rig(w))}</span>${label ? `<em>${label}</em>` : ""}</div>
      ${buttons.length ? `<div class="row-actions">${buttons.join("")}</div>` : ""}</li>`;
  }).join("");
  const signOut = back === "alerts" ? `<form method="post" action="/signout"><button class="link" type="submit">Sign out</button></form>` : "";
  return page(env, "Your Alerts", `<p class="lead">${back === "alerts" ? "Signed in as" : "For"} ${esc(email)}</p>
    ${items ? `<ul class="alerts">${items}</ul>` : `<p class="note">No alerts right now.</p>`}
    <div class="actions">${pageButton(env.SITE, "Watch another campground")}${signOut}</div>`, { kicker: "Your alerts" });
}

// Restart a stopped alert from the list, if its stay hasn't begun. The checker forgot it when it stopped, so it
// starts fresh, like a new sign-up.
async function restart(request, env) {
  const params = new URLSearchParams(await request.text());
  const watch = await findWatch(env, params);
  if (!watch) return notFoundPage(env);
  if (watch.status === "stopped" && watch.check_in >= todayEastern()) {
    const [mine, active] = (await env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ? AND status IN ('pending', 'active')").bind(watch.email),
      env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE status = 'active'"),
    ])).map(result => result.results[0].n);
    if (mine >= MAX_WATCHES_PER_PERSON) {
      return page(env, "Stop One First", `<p class="lead">You can watch up to ${MAX_WATCHES_PER_PERSON} stays at a time. Stop one, then restart this one.</p>
        ${facts(watch)}<div class="actions">${pageButton(backTo(params, watch), "Back to your alerts")}</div>`, { kicker: "Too many alerts", status: 409 });
    }
    if (active >= MAX_ACTIVE_WATCHES) return fullPage(env);
    await setStatus(env, watch.id, "active");
  }
  return goBack(params, watch);
}

// Asking for a sign-in link. The page says the same whether or not the address has alerts, so it can't be used to
// find out who uses CampSwoop; the email goes only to addresses that do, at most every 10 minutes.
async function requestSignIn(request, env) {
  if (!fromHere(request)) return elsewherePage(env);
  const email = String(new URLSearchParams(await request.text()).get("email") || "").trim().toLowerCase().slice(0, 300);
  if (!validEmail(email)) return signInPage(env, { email, error: "That email address doesn't look right.", status: 400 });
  const now = new Date(), today = todayEastern();
  const [watches, recent, signupEmails, allEmails] = (await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE email = ?").bind(email),
    env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE email = ? AND kind = 'link' AND created > ?")
      .bind(email, new Date(now - 600e3).toISOString()),
    env.DB.prepare("SELECT COALESCE(MAX(count), 0) AS n FROM sends WHERE day = ?").bind(`${today} sign-ups`),
    env.DB.prepare("SELECT COALESCE(MAX(count), 0) AS n FROM sends WHERE day = ?").bind(today),
  ])).map(result => result.results[0].n);
  // Sign-in emails share the confirmations' daily allowance, checked before anything about the address.
  if (signupEmails >= SIGNUP_EMAIL_LIMIT || allEmails >= DAILY_EMAIL_LIMIT) {
    return page(env, "Try Again Tomorrow", `<p class="lead">CampSwoop has sent all the sign-in emails it can today. Until then, every alert email has a link to all your alerts.</p>`,
      { kicker: "Daily limit", status: 429 });
  }
  const sent = page(env, "Check Your Email", `<p class="lead">If ${esc(email)} has CampSwoop alerts, a link to sign in is on its way. It works once, within an hour.</p>
    <p class="note">Not there in a few minutes? Look in Promotions and Spam. No alerts yet? Start one on campswoop.com.</p>
    <div class="actions">${pageButton(env.SITE, "Watch a campground")}${pageLink("/alerts", "Use another email")}</div>`, { kicker: "Sign-in link" });
  if (!watches || recent) return sent;
  await env.DB.prepare("INSERT INTO sends (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1")
    .bind(`${today} sign-ups`).run();
  const secret = randomId(24), id = await sha256(secret);
  await env.DB.prepare("INSERT INTO sessions (id, kind, email, created, expires) VALUES (?, 'link', ?, ?, ?)")
    .bind(id, email, now.toISOString(), new Date(+now + SIGNIN_LINK_MINUTES * 60e3).toISOString()).run();
  const result = await sendEmail(env, email, signInEmail(env, secret));
  if (!result.ok) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run(); // so asking again works straight away
    return page(env, "Email Didn't Send", `<p class="lead">${esc(result.error)}</p><div class="actions">${pageButton("/alerts", "Try again")}</div>`,
      { kicker: "Sign-in link", status: 503 });
  }
  return sent;
}

// The emailed link opens a button rather than signing in on the visit: email scanners open links, and this one
// works only once. Pressing it uses the link up and signs this browser in.
async function signIn(request, url, env) {
  const post = request.method === "POST";
  if (post && !fromHere(request)) return elsewherePage(env);
  const secret = (post ? new URLSearchParams(await request.text()) : url.searchParams).get("s") || "";
  const id = /^[\w-]{20,64}$/.test(secret) ? await sha256(secret) : "";
  const now = new Date().toISOString();
  if (!post) {
    const valid = id && await env.DB.prepare("SELECT 1 AS ok FROM sessions WHERE id = ? AND kind = 'link' AND expires > ?").bind(id, now).first("ok");
    if (!valid) return expiredLinkPage(env);
    return page(env, "Sign In", `<p class="lead">Tap to see and manage all your alerts. You'll stay signed in on this device for ${SIGNED_IN_DAYS} days.</p>
      <div class="actions"><form method="post" action="/signin"><input type="hidden" name="s" value="${esc(secret)}"><button class="btn" type="submit">Sign in</button></form></div>`,
      { kicker: "Your alerts" });
  }
  // Deleted as it's read, so two presses can't make two sign-ins.
  const email = id && await env.DB.prepare("DELETE FROM sessions WHERE id = ? AND kind = 'link' AND expires > ? RETURNING email").bind(id, now).first("email");
  if (!email) return expiredLinkPage(env);
  const cookie = randomId(32);
  await env.DB.prepare("INSERT INTO sessions (id, kind, email, created, expires) VALUES (?, 'browser', ?, ?, ?)")
    .bind(await sha256(cookie), email, now, new Date(Date.now() + SIGNED_IN_DAYS * 86400e3).toISOString()).run();
  return seeOther("/alerts", sessionCookie(cookie, SIGNED_IN_DAYS * 86400));
}

async function signOut(request, env) {
  if (!fromHere(request)) return elsewherePage(env);
  const secret = cookieValue(request, SESSION_COOKIE);
  if (/^[\w-]{20,64}$/.test(secret)) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(secret)).run();
  const response = page(env, "Signed Out", `<p class="lead">You're signed out on this device. Every CampSwoop email still has a link to all your alerts.</p>
    <div class="actions">${pageButton(env.SITE, "Back to CampSwoop")}${pageLink("/alerts", "Sign in again")}</div>`, { kicker: "Your alerts" });
  response.headers.set("Set-Cookie", sessionCookie("", 0));
  return response;
}

// The signed-in address, from a cookie that matches an unexpired session.
async function signedIn(request, env) {
  const secret = cookieValue(request, SESSION_COOKIE);
  if (!/^[\w-]{20,64}$/.test(secret)) return null;
  return env.DB.prepare("SELECT email FROM sessions WHERE id = ? AND kind = 'browser' AND expires > ?")
    .bind(await sha256(secret), new Date().toISOString()).first("email");
}

// Browsers say where a request came from (Sec-Fetch-Site). Signing in and out, and asking for a sign-in email,
// must come from these pages, so another website can't do them in someone's browser. Browsers too old to say
// are let through. (Checking Origin wouldn't work: with these pages' no-referrer policy, browsers send "null".)
function fromHere(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  return !site || site === "same-origin" || site === "none";
}

const sessionCookie = (value, maxAge) => `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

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
    // Sign-in links and signed-in browsers end when they expire, or with the address's last watch.
    env.DB.prepare("DELETE FROM sessions WHERE expires < ? OR email NOT IN (SELECT email FROM watches)").bind(now),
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

// Sent only when someone asks at /alerts for an address that has alerts. Nothing from the request goes in it.
function signInEmail(env, secret) {
  const url = `${env.API_URL}/signin?s=${secret}`;
  const text = [
    "Tap this link to sign in and see all your CampSwoop alerts:", url, "",
    `It works once, within an hour, and keeps you signed in on that device for ${SIGNED_IN_DAYS} days.`, "",
    "Didn't ask to sign in? Ignore this email. Nobody can sign in without this link.", "", "CampSwoop · campswoop.com",
  ].join("\n");
  const html = emailHtml([
    `<p class="cs-big" style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:32px;line-height:1.15;font-weight:700;color:#f4efe6">See All Your Alerts</p>`,
    para(`Tap the button to sign in. It works once, within an hour, and keeps you signed in on that device for ${SIGNED_IN_DAYS} days.`),
    button(url, "Sign in"),
  ], { kicker: "Sign in", preheader: "Your link to see and manage your CampSwoop alerts." }) +
    emailFooter(`Didn't ask to sign in? Ignore this email. Nobody can sign in without this link.<br>${emailLink(env.SITE, "campswoop.com", "#8f877c")}`);
  return { subject: "Your CampSwoop sign-in link", text, html };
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

// --- Pages -----------------------------------------------------------------------

// The confirm, stop, alerts and sign-in pages wear the site's look: warm black, one ember accent, the serif for the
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
  .signin { display: flex; flex-direction: column; margin: 0 0 26px; }
  .label { display: block; margin: 0 0 2px; font: 400 11px/1.5 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--ink-3); }
  .field { display: block; width: 100%; margin: 0 0 24px; padding: 10px 0; border: 0; border-bottom: 1px solid var(--line-strong); border-radius: 0;
    background: transparent; color: var(--ink); font: inherit; font-size: 20px; transition: border-color 0.2s, box-shadow 0.2s; }
  .field::placeholder { color: var(--ink-3); }
  .field:focus { outline: none; border-bottom-color: var(--ember); box-shadow: 0 1px 0 0 var(--ember); }
  .error { margin: -14px 0 22px; font-size: 15px; color: var(--ember-hi); }
  button.link { padding: 0; border: 0; background: none; font: inherit; font-size: 15px; cursor: pointer; }
  @media (min-width: 560px) {
    .facts div { grid-template-columns: 132px 1fr; gap: 16px; }
    .facts dt { padding-top: 4px; }
    .actions { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 8px 28px; }
    .alerts li { grid-template-columns: 1fr auto; align-items: center; gap: 20px; }
    .alerts .row-actions form { flex: none; }
    .signin .btn { align-self: flex-start; }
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
// On a list of alerts, "back" names the list to return to.
function postForm(action, watch, label, className = "btn", back = "") {
  return `<form method="post" action="${action}"><input type="hidden" name="w" value="${esc(watch.id)}">` +
         `<input type="hidden" name="t" value="${esc(watch.token)}">${back ? `<input type="hidden" name="back" value="${esc(back)}">` : ""}` +
         `<button class="${className}" type="submit">${esc(label)}</button></form>`;
}

const stopForm = (watch, label, className) => postForm("/stop", watch, label, className);
const backTo = (params, watch) => params.get("back") === "alerts" ? "/alerts" : manageLink(watch);
const goBack = (params, watch) => seeOther(backTo(params, watch));

function signInPage(env, { email = "", error = "", title = "See Your Alerts", status = 200,
                           lead = "Enter the email you signed up with and we'll send you a link that signs you in. No password needed." } = {}) {
  return page(env, title, `<p class="lead">${esc(lead)}</p>
    <form class="signin" method="post" action="/alerts">
      <label class="label" for="email">Email</label>
      <input class="field" id="email" name="email" type="email" value="${esc(email)}" placeholder="you@example.com" autocomplete="email" inputmode="email"
        autocapitalize="none" spellcheck="false" enterkeyhint="send" required maxlength="200"${error ? ' aria-invalid="true" aria-describedby="email-error"' : ""}>
      ${error ? `<p class="error" id="email-error">${esc(error)}</p>` : ""}
      <button class="btn" type="submit">Email me a link</button>
    </form>
    <p class="note">Every CampSwoop email also has a link to all your alerts.</p>`, { kicker: "Your alerts", status });
}

const expiredLinkPage = env => signInPage(env, { title: "This Link Has Expired", status: 404,
  lead: "Sign-in links work once, within an hour. Enter your email and we'll send a new one." });

function elsewherePage(env) {
  return page(env, "Try That Here", `<p class="lead">That came from another website, so CampSwoop ignored it.</p>
    <div class="actions">${pageButton("/alerts", "Go to your alerts")}</div>`, { kicker: "Not done", status: 403 });
}

function fullPage(env) {
  return page(env, "CampSwoop Is Full", `<p class="lead">Sorry, CampSwoop is watching as many campgrounds as it can right now. Please try again in a few days.</p>`,
    { kicker: "Try again soon" });
}

function seeOther(location, cookie = "") {
  const headers = { Location: location, "cache-control": "no-store" };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(null, { status: 303, headers });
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
  // The site itself, with or without www, and over http until GitHub Pages enforces https.
  const origin = request.headers.get("Origin") || "";
  const host = new URL(env.SITE).host;
  const allowed = ["https", "http"].flatMap(scheme => [`${scheme}://${host}`, `${scheme}://www.${host}`]);
  return allowed.includes(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
}

function withCors(response, request, env) {
  const result = new Response(response.body, response);
  for (const [name, value] of Object.entries(corsHeaders(request, env))) result.headers.set(name, value);
  return result;
}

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
