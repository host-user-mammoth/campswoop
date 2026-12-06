/* CampSwoop: Your alerts (campswoop.com/alerts/), the profile. Logs in to api.campswoop.com with an email and a
   password, then lists every alert on the address with buttons to stop or restart each (an alert is confirmed from
   its email, never here), changes the password and deletes the account (each with the password again). Sign Up logs
   this browser in at once, to a profile that only says to verify the email: CampSwoop emails a link (#verify=…), and
   opening it here, or anywhere with the password, turns the account on and brings in the address's alerts.
   The password never leaves this page: it becomes a key (PBKDF2, 600,000 rounds of SHA-256, salted with the address),
   and only the key is sent. A link to set a password arrives as #setup=… (from Create a login on a page a CampSwoop
   email opened). Links are read and taken out of the address bar straight away. */
"use strict";

const API = "https://api.campswoop.com";
const HINT = "campswoop-login"; // when this browser's login ends; till then app.js shows the header's Profile box
const ROUNDS = 600000; // never change: every saved password's key depends on it, as on the address and NFKC below
const MIN_PASSWORD = 8;
const LABELS = { stop: "Stop", restart: "Restart" };
const DONE = {
  stop: name => `Alerts for ${name} are stopped.`,
  restart: name => `Alerts for ${name} are on again. We'll email you the moment a site opens.`,
};
const $ = id => document.getElementById(id);
const finePointer = matchMedia("(pointer: fine)").matches;
const validEmail = text => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(text);
const VERIFIED = "Your email is verified and your account is on.";
const RESEND_HINT = "Log in, and if your email still needs verifying, send a new link from there.";
let setupSecret = "", verifySecret = "";
let names = {}; // alert id → campground name, from the last list

// ---------------------------------------------------------------- The API
// Every call carries the login cookie (credentials), and answers with JSON; a failed one gives { error }.
async function call(path, body) {
  const init = { credentials: "include", cache: "no-store" };
  if (body) Object.assign(init, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const response = await fetch(API + path, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok && !data.error) data.error = "Something went wrong on our side. Try again in a minute.";
    return { ...data, status: response.status };
  } catch {
    return { error: "We couldn't reach CampSwoop. Check your connection and try again.", status: 0 };
  }
}

// What's sent instead of the password. The address salts it, so the same password makes a different key on each.
async function passwordKey(email, password) {
  const bytes = text => new TextEncoder().encode(text);
  const material = await crypto.subtle.importKey("raw", bytes(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: bytes(`campswoop:${email}`), iterations: ROUNDS },
                                              material, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- Views
// The header's box is the Profile box while logged in (the list, Change password, Delete account) and Log in otherwise.
function show(view, { focus = false } = {}) {
  for (const section of document.querySelectorAll("main > section")) section.hidden = section.id !== view;
  const inside = ["view-list", "view-change", "view-delete"].includes(view);
  $("nav-profile").hidden = !inside;
  $("nav-login").hidden = inside || view === "view-wait";
  if (view === "view-list") $("nav-profile").setAttribute("aria-current", "page");
  else $("nav-profile").removeAttribute("aria-current");
  if (focus) $(view).querySelector("h1").focus();
}

// The boxes above a form or list (.result): text, and whether it's good news or a problem.
function note(id, text = "", kind = "ok") {
  const box = $(id);
  box.className = `result ${kind}`;
  box.textContent = text;
  box.hidden = !text;
}

function fieldError(id, text, field) {
  $(id).textContent = text;
  $(id).hidden = false;
  field.setAttribute("aria-invalid", "true");
  field.focus();
}

function clearErrors() {
  for (const error of document.querySelectorAll(".form-error")) { error.hidden = true; error.textContent = ""; }
  for (const field of document.querySelectorAll("[aria-invalid]")) field.removeAttribute("aria-invalid");
}

function busy(button, label) {
  button.dataset.label = button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  if (label) button.textContent = label;
}

function idle(button) {
  button.disabled = false;
  button.removeAttribute("aria-busy");
  if (button.dataset.label) button.textContent = button.dataset.label;
}

function showLogin(message = "", kind = "ok") {
  setupSecret = verifySecret = "";
  note("login-note", message, kind);
  show("view-login", { focus: Boolean(message) && !finePointer });
  if (finePointer) ($("login-email").value ? $("login-password") : $("login-email")).focus();
}

function loggedIn(data, { focus = false, message = "", kind = "ok" } = {}) {
  remember(data.expires);
  render(data);
  note("list-note", message, kind);
  show("view-list", { focus });
}

// A browser logged in from Sign Up, before its email is verified (pending), shows only how to verify it: no list, no
// Start a watch and no Change password, and Delete account deletes just the sign-up.
function render(data) {
  const pending = Boolean(data.pending);
  $("list-email").textContent = data.email;
  $("list-pending").hidden = $("delete-pending").hidden = !pending;
  if (pending) {
    $("verify-text").replaceChildren(element("b", "Verify your email to finish signing up."), " ",
      `We emailed a link to ${data.email}. Open it on this device, or on another with your password, and your alerts show up here.`);
  }
  $("change-link").hidden = $("start-watch").hidden = pending;
  names = Object.fromEntries(data.alerts.map(alert => [alert.id, alert.name]));
  $("alert-list").replaceChildren(...data.alerts.map(alert => {
    const item = document.createElement("li");
    if (!alert.live) item.className = "past";
    const text = document.createElement("div");
    text.append(element("strong", alert.name), element("span", `${alert.stay} · ${alert.rig}`));
    if (alert.label) text.append(element("em", alert.label));
    item.append(text);
    if (alert.actions.length) {
      const actions = element("div", "", "alert-actions");
      for (const action of alert.actions) {
        const button = element("button", LABELS[action], "btn btn-ghost");
        Object.assign(button, { type: "button" });
        Object.assign(button.dataset, { id: alert.id, action });
        button.setAttribute("aria-label", `${LABELS[action]} alerts for ${alert.name}`);
        actions.append(button);
      }
      item.append(actions);
    }
    return item;
  }));
  $("alert-list").hidden = pending || !data.alerts.length;
  $("alert-empty").hidden = pending || data.alerts.length > 0;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

// The site's header shows the Profile box rather than Log in until this login ends (app.js).
function remember(expires) { try { localStorage.setItem(HINT, String(Date.parse(expires) || 0)); } catch { /* storage off */ } }
function forget() { try { localStorage.removeItem(HINT); } catch { /* storage off */ } }

// ---------------------------------------------------------------- Logging in
$("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const emailField = $("login-email"), passwordField = $("login-password"), button = $("login-button");
  if (button.disabled) return;
  clearErrors();
  note("login-note");
  const email = emailField.value.trim().toLowerCase();
  if (!validEmail(email)) return fieldError("login-error", "Enter the email you signed up with.", emailField);
  if (!passwordField.value) return fieldError("login-error", "Enter your password.", passwordField);
  hidePassword(passwordField);
  busy(button, "Logging in…");
  const data = await withKey(email, passwordField.value, key => call("/account/login", { email, key }));
  idle(button);
  if (!data.alerts) return fieldError("login-error", data.error, passwordField);
  passwordField.value = "";
  loggedIn(data, { focus: true });
});

// Links that switch views on this page rather than loading it again (a new tab still opens one).
const plainClick = event => event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
function onPlainClick(id, handler) {
  $(id).addEventListener("click", event => {
    if (!plainClick(event)) return;
    event.preventDefault();
    clearErrors();
    handler();
  });
}

// Log in in the header, and the link back to the form under Sign Up.
for (const id of ["nav-login", "login-link"]) {
  onPlainClick(id, () => {
    showLogin();
    if (!finePointer) $("login-email").focus();
  });
}

// The Profile box, on this page: the list, from Change password or Delete account too.
onPlainClick("nav-profile", () => show("view-list", { focus: true }));

// ---------------------------------------------------------------- Signing up
// Signing up logs this browser in straight away, to the pending profile, and CampSwoop emails the link that verifies
// the address.
function showSignup() {
  note("login-note");
  const typed = $("login-email").value.trim();
  if (typed && !$("signup-email").value) $("signup-email").value = typed;
  show("view-signup", { focus: !finePointer });
  if (finePointer) ($("signup-email").value ? $("signup-password") : $("signup-email")).focus();
}

onPlainClick("signup-link", showSignup);

$("signup-form").addEventListener("submit", async event => {
  event.preventDefault();
  const emailField = $("signup-email"), field = $("signup-password"), button = $("signup-button");
  if (button.disabled) return;
  clearErrors();
  const email = emailField.value.trim().toLowerCase();
  if (!validEmail(email)) return fieldError("signup-error", "Enter your email address.", emailField);
  if ([...field.value].length < MIN_PASSWORD) return fieldError("signup-error", `Use at least ${MIN_PASSWORD} characters.`, field);
  hidePassword(field);
  busy(button, "Signing up…");
  const data = await withKey(email, field.value, key => call("/account/signup", { email, key }));
  idle(button);
  if (!data.alerts) return fieldError("signup-error", data.error, /email/i.test(data.error) ? emailField : field);
  field.value = "";
  $("login-email").value = data.email;
  loggedIn(data, { focus: true, message: "You're signed up and logged in on this device." });
});

// ---------------------------------------------------------------- Verifying the email
// The link from Sign Up's email. In the browser logged in to that sign-up it turns the account on straight away;
// anywhere else the API asks for the sign-up's password first (password: true), so the link alone can't turn on a
// sign-up someone else made with the address.
async function openVerify(secret) {
  show("view-wait");
  const data = await call("/account/verify", { verify: secret });
  if (data.alerts) return loggedIn(data, { focus: true, message: VERIFIED });
  if (data.password) {
    verifySecret = secret;
    clearErrors();
    $("verify-email").value = data.email;
    $("verify-password").value = "";
    show("view-verify", { focus: !finePointer });
    if (finePointer) $("verify-password").focus();
    return;
  }
  // Expired or used already: where this browser stands, and why.
  const here = data.status === 404 ? await call("/account") : {};
  if (here.alerts) return loggedIn(here, here.pending ? { message: `${data.error} Send a new one below.`, kind: "error" } : { message: data.error });
  showLogin(data.status === 404 ? `${data.error} ${RESEND_HINT}` : data.error, "error");
}

$("verify-form").addEventListener("submit", async event => {
  event.preventDefault();
  const field = $("verify-password"), button = $("verify-button");
  if (button.disabled) return;
  clearErrors();
  if (!field.value) return fieldError("verify-error", "Enter your password.", field);
  hidePassword(field);
  busy(button, "Verifying…");
  const data = await withKey($("verify-email").value, field.value, key => call("/account/verify", { verify: verifySecret, key }));
  idle(button);
  if (data.status === 404) return showLogin(`${data.error} ${RESEND_HINT}`, "error"); // expired, or verified meanwhile
  if (!data.alerts) return fieldError("verify-error", data.error, field);
  field.value = "";
  verifySecret = "";
  loggedIn(data, { focus: true, message: `${VERIFIED} You're logged in on this device.` });
});

// Forgot the password chosen at Sign Up: sign up again, which a link already out still verifies.
onPlainClick("verify-signup", () => {
  verifySecret = "";
  $("signup-email").value = $("verify-email").value;
  showSignup();
});

$("verify-resend").addEventListener("click", async () => {
  const button = $("verify-resend");
  if (button.disabled) return;
  busy(button, "Sending…");
  const data = await call("/account/resend", {});
  idle(button);
  if (data.status === 401) {
    forget();
    return showLogin(data.error, "error");
  }
  note("list-note", data.error || `We emailed a new link to ${$("list-email").textContent}.`, data.error ? "error" : "ok");
});

// A pending profile looks again when it comes back into view: the link may have been opened in another tab, or on
// another device, which turns this browser's login on too.
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || $("view-list").hidden || $("list-pending").hidden) return;
  const data = await call("/account");
  if (data.alerts && !data.pending) loggedIn(data, { message: VERIFIED });
});

// ---------------------------------------------------------------- Setting a password
async function openSetup(secret) {
  show("view-wait");
  const data = await call("/account/setup", { setup: secret });
  if (!data.email) return showLogin(data.error, "error");
  setupSecret = secret;
  clearErrors();
  $("setup-email").value = data.email;
  $("setup-kicker").textContent = data.hasLogin ? "Your login" : "Create a login";
  $("setup-title").textContent = data.hasLogin ? "Set a New Password" : "Choose a Password";
  $("setup-lead").textContent = data.hasLogin
    ? "Anywhere you're logged in with the old one will be logged out."
    : "Then log in here any time to see and manage all your alerts.";
  show("view-setup");
  if (finePointer) $("setup-password").focus();
}

$("setup-form").addEventListener("submit", async event => {
  event.preventDefault();
  const field = $("setup-password"), button = $("setup-button");
  if (button.disabled) return;
  clearErrors();
  if ([...field.value].length < MIN_PASSWORD) return fieldError("setup-error", `Use at least ${MIN_PASSWORD} characters.`, field);
  hidePassword(field);
  busy(button, "Saving…");
  const data = await withKey($("setup-email").value, field.value, key => call("/account/password", { setup: setupSecret, key }));
  idle(button);
  if (data.status === 404) return showLogin(data.error, "error"); // the link expired or was used meanwhile
  if (!data.alerts) return fieldError("setup-error", data.error, field);
  field.value = "";
  setupSecret = "";
  loggedIn(data, { focus: true, message: "Password saved. You're logged in on this device." });
});

// The key takes a moment (on purpose); browsers without Web Crypto can't log in safely.
async function withKey(email, passwords, send) {
  let keys;
  try { keys = await Promise.all([passwords].flat().map(password => passwordKey(email, password))); } catch {
    return { error: "This browser can't log in securely. Try an up-to-date Chrome, Safari, Firefox or Edge." };
  }
  return send(...keys);
}

// ---------------------------------------------------------------- Changing the password
$("change-link").addEventListener("click", () => {
  clearErrors();
  note("list-note");
  $("change-email").value = $("list-email").textContent;
  $("change-current").value = $("change-new").value = "";
  show("view-change", { focus: !finePointer });
  if (finePointer) $("change-current").focus();
});

$("change-cancel").addEventListener("click", () => {
  clearErrors();
  show("view-list");
  $("change-link").focus();
});

$("change-form").addEventListener("submit", async event => {
  event.preventDefault();
  const current = $("change-current"), fresh = $("change-new"), button = $("change-button");
  if (button.disabled) return;
  clearErrors();
  if (!current.value) return fieldError("change-error", "Enter your current password.", current);
  if ([...fresh.value].length < MIN_PASSWORD) return fieldError("change-error", `Use at least ${MIN_PASSWORD} characters for the new one.`, fresh);
  hidePassword(current);
  hidePassword(fresh);
  busy(button, "Saving…");
  const data = await withKey($("change-email").value, [current.value, fresh.value],
                             (old, key) => call("/account/change", { current: old, key }));
  idle(button);
  if (data.status === 401) {
    forget();
    return showLogin(data.error, "error");
  }
  if (!data.alerts) return fieldError("change-error", data.error, data.status === 403 || data.status === 429 ? current : fresh);
  current.value = fresh.value = "";
  loggedIn(data, { focus: true, message: "Password changed. Any other device logged in with the old one is logged out." });
});

// ---------------------------------------------------------------- Deleting the account
// Logged in from Sign Up (pending), only the sign-up goes.
$("delete-link").addEventListener("click", () => {
  clearErrors();
  note("list-note");
  $("delete-email").value = $("list-email").textContent;
  $("delete-password").value = "";
  show("view-delete", { focus: !finePointer });
  if (finePointer) $("delete-password").focus();
});

$("delete-cancel").addEventListener("click", () => {
  clearErrors();
  show("view-list");
  $("delete-link").focus();
});

$("delete-form").addEventListener("submit", async event => {
  event.preventDefault();
  const field = $("delete-password"), button = $("delete-button");
  if (button.disabled) return;
  clearErrors();
  if (!field.value) return fieldError("delete-error", "Enter your password.", field);
  hidePassword(field);
  busy(button, "Deleting…");
  const data = await withKey($("delete-email").value, field.value, key => call("/account/delete", { key }));
  idle(button);
  if (data.status === 401) {
    field.value = "";
    forget();
    return showLogin(data.error, "error");
  }
  if (!data.deleted) return fieldError("delete-error", data.error, field);
  const pending = !$("delete-pending").hidden;
  forget();
  field.value = $("login-email").value = $("login-password").value = "";
  showLogin(pending ? "Your sign-up is deleted." : "Your account is deleted, and every alert on it.");
});

// ---------------------------------------------------------------- The list
let changing = false; // one change at a time; the other buttons keep their look meanwhile
$("alert-list").addEventListener("click", async event => {
  const button = event.target.closest("button[data-action]");
  if (!button || changing) return;
  const { id, action } = button.dataset;
  changing = true;
  busy(button);
  const data = await call("/account/alert", { id, action });
  changing = false;
  if (data.status === 401) {
    forget();
    return showLogin(data.error, "error");
  }
  const name = names[id];
  if (data.alerts) render(data);
  else idle(button);
  note("list-note", data.error || DONE[action](name), data.error ? "error" : "ok");
  // Focus stays with the alert that changed: its new button, or the message when it has none.
  ($("alert-list").querySelector(`button[data-id="${CSS.escape(id)}"]`) || $("list-title")).focus();
});

$("logout").addEventListener("click", async () => {
  const button = $("logout");
  if (button.disabled) return;
  busy(button, "Logging out…");
  const data = await call("/account/logout", {});
  idle(button);
  if (data.error) return note("list-note", data.error, "error");
  forget();
  $("login-password").value = "";
  showLogin("You're logged out on this device.");
});

// ---------------------------------------------------------------- Show password
for (const toggle of document.querySelectorAll(".show-password")) {
  toggle.addEventListener("click", () => {
    const field = $(toggle.getAttribute("aria-controls"));
    const showing = field.type === "text";
    field.type = showing ? "password" : "text";
    toggle.textContent = showing ? "Show" : "Hide";
    toggle.setAttribute("aria-pressed", String(!showing));
  });
}

// Back to dots before sending, so password managers see a password field.
function hidePassword(field) {
  if (field.type === "text") field.parentElement.querySelector(".show-password").click();
}

for (const field of document.querySelectorAll(".account-form .field")) {
  field.addEventListener("input", () => field.removeAttribute("aria-invalid"));
}

// ---------------------------------------------------------------- Start
// A link's secret comes out of the address bar (and so out of history) before anything else happens. #signup (the
// main page's Sign Up link) asks for that form.
function fromHash() {
  const hash = location.hash;
  if (hash) history.replaceState(null, "", location.pathname + location.search);
  const [, kind = "", secret = ""] = /^#(setup|verify)=([\w-]{20,64})$/.exec(hash) || [];
  return { kind, secret, signup: hash === "#signup" };
}

const openLink = (kind, secret) => kind === "verify" ? openVerify(secret) : openSetup(secret);

addEventListener("hashchange", () => {
  const { kind, secret, signup } = fromHash();
  if (secret) openLink(kind, secret);
  else if (signup && !$("view-login").hidden) showSignup();
});

(async function start() {
  // Inside another website's frame the login cookie isn't sent (SameSite) and presses could be tricked: don't run.
  if (window.top !== window.self) {
    $("main").replaceChildren(Object.assign(element("a", "Open Your alerts on campswoop.com", "link"), { href: location.href, target: "_top" }));
    return;
  }
  const { kind, secret, signup } = fromHash();
  if (secret) return openLink(kind, secret);
  const data = await call("/account");
  if (data.alerts) return loggedIn(data);
  forget();
  if (signup && !data.error) return showSignup();
  showLogin(data.error, "error");
})();
