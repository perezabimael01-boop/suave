// The lock in front of suave.davidadvice.uk: log in with Google first, approved people only.
// /access is the admin page: approve or remove people, choose which tools each person can see, and switch the lock on or off.
// Second step after Google: every browser must be known (table devices). Every new browser waits for the admin; only an admin's very first one is accepted.
// Data lives in the D1 database suave-gate. Emergency switch-off (D1 console):
//   UPDATE config SET v = 'off' WHERE k = 'lock';
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS people (email TEXT PRIMARY KEY, admin INTEGER NOT NULL DEFAULT 0, last_in TEXT NOT NULL DEFAULT '')",
  "CREATE TABLE IF NOT EXISTS requests (email TEXT PRIMARY KEY, asked TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS tools (email TEXT PRIMARY KEY, list TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agencies (email TEXT PRIMARY KEY, list TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, ip TEXT NOT NULL, place TEXT NOT NULL, asked TEXT NOT NULL, seen TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, nets TEXT NOT NULL DEFAULT '', want TEXT NOT NULL DEFAULT '')",
  "INSERT OR IGNORE INTO config (k, v) VALUES ('secret', lower(hex(randomblob(32)))), ('lock', 'off')"
];
// Every tool: page name (without .html) and its name on the home page. A new tool: add it here too.
const TOOLS = [["customer-statement", "Customer Statement"], ["lease-agreement", "Lease Contract"], ["factoring", "Factoring"], ["final-notice", "Final Notice"], ["to-whom-it-may-concern", "To Whom It May Concern"], ["no-balance-letter", "No Balance Letter"], ["bevel-tot-betaling", "Payment Order"], ["procesdossier", "Court"], ["request-documents", "Request Documents"], ["pending-cases", "Pending Cases"], ["betalingen-boeken", "Book Payments"], ["herinneringen", "Reminders"], ["fraude", "Fraud Contacts"], ["care-plan", "Care Plan"], ["remaining-balance", "Remaining Balance"], ["collection-agency", "Agency Check"], ["hours", "After Hours"]];
// me.tools: null = all tools (also new ones), otherwise only the ones in the set. Admins always have all.
const can = (me, ...t) => !me.tools || t.some(x => me.tools.has(x));
const COOKIE = "__Host-suave", DEVICE = "__Host-suave-browser", DAYS = 30, FRESH_MS = 15000;
const OPEN = new Set(["/privacy", "/privacy.html", "/favicon.svg", "/suave-logo.svg"]);
const enc = s => new TextEncoder().encode(s);
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const esc = s => String(s).replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
const isMail = s => typeof s === "string" && s.length <= 120 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(s);

let state = null, stateAt = 0, schemaOk = false;
async function load(env, fresh) {
  if (!fresh && state && Date.now() - stateAt < FRESH_MS) return state;
  if (!schemaOk) { await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))); schemaOk = true; }
  const [c, p, t, d] = await env.DB.batch([env.DB.prepare("SELECT k, v FROM config"), env.DB.prepare("SELECT email, admin, last_in FROM people ORDER BY admin DESC, email"), env.DB.prepare("SELECT email, list FROM tools"), env.DB.prepare("SELECT * FROM devices ORDER BY asked DESC")]);
  const only = new Map(t.results.map(r => [r.email, new Set(r.list.split(",").filter(Boolean))]));
  const conf = Object.fromEntries(c.results.map(r => [r.k, r.v]));
  state = { lock: conf.lock !== "off", secret: conf.secret, ip: conf.ipcheck === "on", backup: !!conf.backup, devices: new Map(d.results.map(r => [r.id, r])), people: new Map(p.results.map(r => [r.email, { ...r, tools: r.admin ? null : only.get(r.email) || null }])) };
  stateAt = Date.now();
  return state;
}
const hmacKey = s => crypto.subtle.importKey("raw", enc(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
async function makeCookie(st, email) {
  const body = b64u(enc(email)) + "." + (Date.now() + DAYS * 864e5);
  return body + "." + b64u(await crypto.subtle.sign("HMAC", await hmacKey(st.secret), enc(body)));
}
const cookie = (req, name) => { for (const c of (req.headers.get("Cookie") || "").split(";")) { const i = c.indexOf("="); if (c.slice(0, i).trim() === name) return c.slice(i + 1).trim(); } return ""; };
// Who logged in with Google in this browser? The person's row, or null. Removing someone locks them out within seconds.
async function session(req, st) {
  const p = cookie(req, COOKIE).split(".");
  if (p.length !== 3 || !(Number(p[1]) > Date.now())) return null;
  try {
    if (!await crypto.subtle.verify("HMAC", await hmacKey(st.secret), unb64(p[2]), enc(p[0] + "." + p[1]))) return null;
    return st.people.get(new TextDecoder().decode(unb64(p[0]))) || null;
  } catch { return null; }
}

// The second step: the browser. Its cookie holds a secret; the database only keeps a hash of it, per person.
const hex = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(s)))].map(x => x.toString(16).padStart(2, "0")).join("");
const devId = (email, token) => hex(email + "|" + token);
const now = () => new Date().toISOString().slice(0, 16).replace("T", " ");
const ipOf = req => (req.headers.get("CF-Connecting-IP") || "").slice(0, 45);
// IPv6 devices change the last part of their address all the time: compare only the network (first four groups).
function net(ip) {
  if (!ip.includes(":")) return ip;
  const [a, b] = ip.toLowerCase().split("::"), x = a ? a.split(":") : [], y = b ? b.split(":") : [];
  return [...x, ...(b === undefined ? [] : Array(Math.max(0, 8 - x.length - y.length)).fill("0")), ...y].slice(0, 4).join(":");
}
function browserName(req) {
  const u = req.headers.get("User-Agent") || "", f = l => (l.find(([re]) => re.test(u)) || [])[1];
  return (f([[/Edg(e|A|iOS)?\//, "Edge"], [/OPR\/|OPT\//, "Opera"], [/SamsungBrowser/, "Samsung Internet"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari/, "Safari"]]) || "Unknown browser") + " on " + (f([[/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Windows/, "Windows"], [/CrOS/, "Chromebook"], [/Mac OS/, "Mac"], [/Linux/, "Linux"]]) || "unknown device");
}
// This browser's row if it may come in, otherwise null. The IP address only counts when the admin switched that on, and never for admins.
async function device(req, st, me) {
  const t = cookie(req, DEVICE), d = t && st.devices.get(await devId(me.email, t));
  return d && d.ok === 1 && (!st.ip || me.admin || d.nets.split(",").includes(net(ipOf(req)))) ? d : null;
}
// Logged in with Google and in an approved browser.
async function who(req, st) { const me = await session(req, st); return me && await device(req, st, me) ? me : null; }
// Remember when and from where an approved browser was last used (one write per day or new address).
async function touch(req, env, d) {
  const ip = ipOf(req), n = net(ip), day = now();
  if (d.seen.slice(0, 10) === day.slice(0, 10) && d.ip === ip) return;
  const nets = [n, ...d.nets.split(",").filter(x => x && x !== n)].slice(0, 10).join(",");
  Object.assign(d, { seen: day, ip, nets });
  await env.DB.prepare("UPDATE devices SET seen = ?2, ip = ?3, nets = ?4, place = ?5 WHERE id = ?1").bind(d.id, day, ip, nets, placeOf(req)).run();
}
const placeOf = req => [req.cf && req.cf.city, req.cf && req.cf.country].filter(Boolean).join(", ").slice(0, 60);
// A browser we don't know yet: put on the admin page. Only an admin's very first one is accepted, otherwise nobody could approve.
async function register(req, env, me) {
  const st = await load(env, true);
  let t = cookie(req, DEVICE);
  // Without a cookie the secret follows from this login, so tabs that open at the same time count as one browser.
  if (!/^[\w-]{43}$/.test(t)) t = b64u(await crypto.subtle.sign("HMAC", await hmacKey(st.secret), enc("browser|" + cookie(req, COOKIE))));
  // That only counts in the first two minutes: later, a login without its browser cookie is a new browser.
  const same = !cookie(req, DEVICE) && st.devices.get(await devId(me.email, t));
  if (same && Date.now() - Date.parse(same.asked.replace(" ", "T") + ":00Z") > 18e4) t = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const id = await devId(me.email, t), ip = ipOf(req), n = net(ip), set = `${DEVICE}=${t}; Path=/; Max-Age=${400 * 86400}; HttpOnly; Secure; SameSite=Lax`, had = st.devices.get(id);
  if (!had) await env.DB.batch([
    env.DB.prepare("DELETE FROM devices WHERE email = ?1 AND ok = 0 AND asked < ?2").bind(me.email, new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)),
    env.DB.prepare("INSERT OR IGNORE INTO devices (id, email, name, ip, place, asked, seen, ok, nets) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?8 AND NOT EXISTS (SELECT 1 FROM devices WHERE email = ?2), ?7 WHERE (SELECT COUNT(*) FROM devices WHERE email = ?2 AND ok = 0) < 10").bind(id, me.email, browserName(req), ip, placeOf(req), now(), n, me.admin ? 1 : 0)]);
  else if (had.ok === 1 && st.ip && !me.admin && !had.nets.split(",").includes(n) && had.want !== n) await env.DB.prepare("UPDATE devices SET want = ?2, ip = ?3, place = ?4 WHERE id = ?1").bind(id, n, ip, placeOf(req)).run();
  const cur = await load(env, true), d = cur.devices.get(id);
  return { set, id, d, ok: !!d && d.ok === 1 && (!cur.ip || me.admin || d.nets.split(",").includes(n)) };
}
function waitPage(req, me, g, err) {
  const no = g.d && g.d.ok === 2, moved = g.d && g.d.ok === 1;
  return page("Browser not approved", `<div class="card"><h1>${no ? "This browser is blocked" : moved ? "New internet address" : "New browser"}</h1><p>You're logged in as <b>${esc(me.email)}</b>. ${no ? "The owner blocked this browser. Ask them if you need it." : (moved ? "You're on another internet connection than before" : "This browser isn't approved yet") + ", so the owner has to approve it first."}</p><p>${esc(browserName(req))}<br>IP address ${esc(ipOf(req))}</p>${no ? "" : me.admin ? "" : "<p>Tell the owner you're waiting. This page checks again by itself.</p>"}<a class="btn" style="display:inline-block;text-decoration:none" href="/">Try again</a></div>${me.admin ? `<div class="card"><h2>You're the admin</h2><p>Approve this browser from one you already use, or fill in your backup code.</p>${err ? `<p class="bad" role="alert">${esc(err)}</p>` : ""}<form method="post" action="/auth/code"><label for="c">Backup code</label><input id="c" name="code" autocomplete="off" autocapitalize="characters" required><button>Use code</button></form></div>` : ""}<p class="foot"><a href="/auth/logout">Log out</a> · <a href="/privacy">Privacy</a></p>`, 403, { "Set-Cookie": g.set, ...(me.admin ? {} : { Refresh: "20" }) });
}

// Google's token: right signature, made for this site, not expired, verified e-mail address.
let keys = [], keysAt = 0;
async function googleEmail(jwt, aud) {
  const p = String(jwt || "").split(".");
  if (!aud || p.length !== 3 || jwt.length > 4096) return null;
  let h, c, sig;
  try { [h, c] = p.slice(0, 2).map(s => JSON.parse(new TextDecoder().decode(unb64(s)))); sig = unb64(p[2]); } catch { return null; }
  if (h.alg !== "RS256") return null;
  const age = Date.now() - keysAt;
  if (age > 36e5 || (age > 6e4 && !keys.some(k => k.kid === h.kid))) {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    if (!r.ok) throw new Error("Google keys " + r.status);
    keys = (await r.json()).keys; keysAt = Date.now();
  }
  const k = keys.find(x => x.kid === h.kid), alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  if (!k) return null;
  const key = await crypto.subtle.importKey("jwk", { kty: k.kty, n: k.n, e: k.e }, alg, false, ["verify"]);
  if (!await crypto.subtle.verify(alg, key, sig, enc(p[0] + "." + p[1]))) return null;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(c.iss) || c.aud !== aud || !(c.exp * 1000 > Date.now()) || c.email_verified !== true) return null;
  return isMail(c.email) ? c.email.toLowerCase() : null;
}

const CSS = `*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:56px 16px;font:16px/1.5 "IBM Plex Sans",system-ui,sans-serif;color:#1C2A36;background:#F2E9D8 linear-gradient(#347AF0 0,#347AF0 230px,#C2D0E8 480px,#F2E9D8 720px) no-repeat}
main{max-width:460px;margin:0 auto}.logo{display:block;height:34px;margin:0 auto 28px;filter:brightness(0) invert(1)}.card{background:#fff;border-radius:24px;padding:30px 26px;margin:0 0 16px;box-shadow:0 24px 48px -30px rgba(20,40,80,.5)}
h1,h2{font-family:Montserrat,system-ui,sans-serif;font-weight:800;line-height:1.2;margin:0 0 8px}h1{font-size:25px}h2{font-size:19px}p{margin:0 0 18px;color:#52677A}.g{min-height:44px;display:flex;justify-content:center;color-scheme:light}
.bad{color:#B42318;background:#FDEDEB;border-radius:12px;padding:12px 14px}a{color:#2563D9}button,.btn{font:600 15px "IBM Plex Sans",system-ui,sans-serif;min-height:46px;padding:10px 20px;border-radius:999px;border:0;background:#347AF0;color:#fff;cursor:pointer}button:disabled{opacity:.5}
button.quiet{background:none;color:#B42318;padding:0 6px}button.off{background:#EEF4FE;color:#2563D9}input{width:100%;min-height:46px;font:16px "IBM Plex Sans",system-ui,sans-serif;padding:9px 12px;border:1px solid #B9CBDD;border-radius:9px;margin:0 0 12px}label{font-weight:600;font-size:14px;display:block;margin:0 0 6px}
ul{list-style:none;padding:0;margin:0 0 20px}li{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:52px;border-top:1px solid #DCE6F0;overflow-wrap:anywhere}li small{display:block;color:#5C7286}.box{flex-basis:100%;background:#F6FAFF;border:1px solid #DCE6F0;border-radius:14px;padding:14px;margin:10px 0 6px}.box summary{cursor:pointer;font-weight:600;font-size:14px}.box summary span{color:#5C7286;font-weight:400}form .box{margin:0 0 14px}.tools{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin:6px 0 12px}.tools .all{grid-column:1/-1;margin:0}.t{display:flex;align-items:center;gap:9px;margin:0;min-height:38px;font-weight:400;cursor:pointer}.t input{width:18px;height:18px;min-height:0;margin:0;padding:0;accent-color:#347AF0;flex:none}button.link{background:none;color:#2563D9;padding:0 12px 0 0;min-height:36px;font-size:14px;text-decoration:underline}@media (max-width:420px){.tools{grid-template-columns:1fr}}.acts{display:flex;flex-wrap:wrap;gap:6px}.acts .off{padding:10px 14px}.dev{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-top:1px solid #DCE6F0;font-size:15px}.dev .off{min-height:38px}.foot{text-align:center;font-size:14px}.foot.lite a{color:#fff}:focus-visible{outline:3px solid #FF6B4A;outline-offset:2px}`;
const HEAD = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "strict-origin-when-cross-origin", "X-Robots-Tag": "noindex" };
const page = (title, body, status = 200, extra = {}) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} – Suave Tools</title><link rel="icon" href="/favicon.svg"><link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;600&family=Montserrat:wght@800&display=swap" rel="stylesheet"><style>${CSS}</style></head><body><main><img class="logo" src="/suave-logo.svg" alt="Suave">${body}</main></body></html>`, { status, headers: { ...HEAD, ...extra } });

function loginPage(env, err, status = 401, extra) {
  return page("Log in", `<div class="card"><h1>Log in to Suave Tools</h1><p>Only approved people can get in. If this is your first time, log in to ask for approval.</p>${err ? `<p class="bad" role="alert">${esc(err)}</p>` : ""}<div class="g" id="g"></div></div><p class="foot lite"><a href="/privacy">Privacy</a></p>
<script>
if (!/^\\/auth\\//.test(location.pathname)) document.cookie = "suave_next=" + encodeURIComponent(location.pathname + location.search + location.hash) + "; path=/; max-age=900; secure; samesite=lax";
function start(){ google.accounts.id.initialize({ client_id: ${JSON.stringify(env.GOOGLE_CLIENT_ID)}, ux_mode: "redirect", login_uri: ${JSON.stringify(env.SITE + "/auth/google")} }); google.accounts.id.renderButton(document.getElementById("g"), { theme: "filled_blue", size: "large", shape: "pill", text: "signin_with", locale: "en", width: 280 }); }
</script><script src="https://accounts.google.com/gsi/client" onload="start()" onerror="document.getElementById('g').textContent='Google login could not load. Check your internet and reload.'"></script>`, status, extra);
}

// The tick boxes for one person. on = null: all tools.
const picker = on => `<div class="tools"><p class="all"><button type="button" class="link" data-all="1">Select all</button><button type="button" class="link" data-all="0">Select none</button></p>${TOOLS.map(([k, n]) => `<label class="t"><input type="checkbox" value="${k}"${!on || on.has(k) ? " checked" : ""}>${n}</label>`).join("")}</div>`;
function accessPage(st, me, asks, mine) {
  const all = [...st.devices.values()].filter(d => st.people.has(d.email)), moved = d => d.ok === 1 && d.want && st.ip && !st.people.get(d.email).admin;
  const about = d => `${esc(d.name)}<small>IP ${esc(d.ip || "unknown")}${d.place ? ", " + esc(d.place) : ""}</small>`;
  const fresh = all.filter(d => d.ok === 0 || moved(d)).map(d => `<li style="flex-wrap:wrap;padding:10px 0"><span>${esc(d.email)}<small>${moved(d) ? "Same browser, new IP address" : "New browser, asked " + esc(d.asked) + " UTC"}</small>${about(d)}</span><span style="white-space:nowrap"><button data-do="dev-ok" data-id="${d.id}">Approve</button> <button class="quiet" data-do="dev-no" data-id="${d.id}">Refuse</button></span></li>`).join("");
  const browsers = p => { const l = all.filter(d => d.email === p.email && d.ok); return `<div class="box" data-b="dev" hidden><b>Browsers</b>${l.map(d => `<div class="dev"><span>${about(d)}<small>${d.id === mine ? "This browser" : d.ok === 2 ? "Blocked" : "Last used " + esc(d.seen.slice(0, 10))}</small></span>${d.id === mine ? "" : d.ok === 2 ? `<button class="off" data-do="dev-ok" data-id="${d.id}">Approve</button>` : `<button class="quiet" data-do="dev-no" data-id="${d.id}">Block</button>`}</div>`).join("") || "<p style=\"margin:6px 0 0\">None yet. When they log in, their browser shows up at the top of this page for you to approve.</p>"}</div>`; };
  const nDev = p => { const n = all.filter(d => d.email === p.email && d.ok === 1).length; return `<button class="off" data-open="dev">${n} browser${n === 1 ? "" : "s"}</button>`; };
  const wait = asks.map(a => `<li style="flex-wrap:wrap;padding:10px 0"><span>${esc(a.email)}<small>Asked on ${esc(a.asked)}</small></span><span style="white-space:nowrap"><button data-open="tools">Approve…</button> <button class="quiet" data-do="refuse" data-email="${esc(a.email)}">Refuse</button></span><div class="box" data-b="tools" hidden><b>Which tools can this person see?</b>${picker(null)}<button data-do="add" data-email="${esc(a.email)}">Approve with these tools</button></div></li>`).join("");
  const rows = [...st.people.values()].map(p => `<li style="flex-wrap:wrap;padding:8px 0"><span>${esc(p.email)}<small>${p.admin ? "Admin, all tools" : p.last_in ? "Last login " + esc(p.last_in) : "Not logged in yet"}</small></span><span class="acts">${nDev(p)}${p.admin ? "</span>" : ` <button class="off" data-open="tools">${p.tools ? p.tools.size + " of " + TOOLS.length + " tools" : "All tools"}</button> <button class="quiet" data-do="remove" data-email="${esc(p.email)}">Remove</button></span><div class="box" data-b="tools" hidden><b>Which tools can this person see?</b>${picker(p.tools)}<button data-do="tools" data-email="${esc(p.email)}">Save</button></div>`}${browsers(p)}</li>`).join("");
  return page("Who can get in", `<div class="card"><h1>The lock is ${st.lock ? "on" : "off"}</h1><p>${st.lock ? "Only the people below can open the website, after logging in with Google." : "Anyone can open the website now. Turn the lock on to let in only people you approve."}</p><button class="${st.lock ? "off" : ""}" data-do="${st.lock ? "off" : "on"}">${st.lock ? "Turn lock off" : "Turn lock on"}</button></div>
${fresh ? `<div class="card"><h2>New browsers</h2><p>These people logged in from a browser or place you haven't approved. Ask them if it's really them.</p><ul style="margin:0">${fresh}</ul></div>` : ""}
${wait ? `<div class="card"><h2>Waiting for your approval</h2><p>Only approve people you know.</p><ul style="margin:0">${wait}</ul></div>` : ""}
<div class="card"><h2>Who can get in</h2><p>Press the tools button to choose what someone can see. Agency Check and Fraud Contacts also ask for their own password.${st.lock ? "" : " <b>The lock is off, so everyone can open every tool now.</b>"}</p><ul>${rows}</ul><form id="f"><label for="e">Google email address</label><input id="e" type="email" autocomplete="off" autocapitalize="none" required><details class="box"><summary>Which tools? <span id="fn">All tools</span></summary>${picker(null)}</details><button>Add person</button></form><p id="m" class="bad" role="alert" style="margin:14px 0 0" hidden></p></div>
<div class="card"><h2>Second step: the browser</h2><p>After the Google login, only approved browsers get in. Every new browser waits here for you, also someone's first one, and again after they clear their cookies.</p><p><b>Also check the IP address: ${st.ip ? "on" : "off"}.</b> When on, people also wait for you each time their internet address is new. Phones on mobile data change address often. Admins are not checked.</p><button class="off" data-do="${st.ip ? "ip-off" : "ip-on"}">${st.ip ? "Stop checking the IP address" : "Check the IP address too"}</button>
<h2 style="margin-top:26px">Your backup code</h2><p>${st.backup ? "You have a backup code. A new one replaces it." : "<b>You don't have one yet.</b>"} It lets you in if you lose your own browser. It works once.</p><button class="off" data-do="code">${st.backup ? "Make a new code" : "Make a backup code"}</button><p id="bc" role="status" style="margin:14px 0 0" hidden></p></div>
<p class="foot">Logged in as ${esc(me.email)}. <a href="/">All tools</a> · <a href="/auth/logout">Log out</a></p>
<script>
const m = document.getElementById("m");
const box = e => e.closest("li,form"), picked = e => [...box(e).querySelectorAll(".t input:checked")].map(i => i.value);
document.querySelectorAll("[data-open]").forEach(b => b.onclick = () => box(b).querySelectorAll(".box").forEach(x => x.hidden = x.dataset.b !== b.dataset.open || !x.hidden));
document.querySelectorAll("[data-all]").forEach(b => b.onclick = () => { box(b).querySelectorAll(".t input").forEach(i => i.checked = b.dataset.all === "1"); count(); });
function count(){ const f = document.getElementById("f"), n = f.querySelectorAll(".t input:checked").length; document.getElementById("fn").textContent = n === ${TOOLS.length} ? "All tools" : n + " of ${TOOLS.length} tools"; }
document.getElementById("f").addEventListener("change", count);
async function go(action, email, tools, id){
  if (action === "on" && !confirm("Turn the lock on? Everyone who is not on the list loses access to all Suave tools.")) return;
  if (action === "off" && !confirm("Turn the lock off? Then anyone can open the website.")) return;
  if (action === "remove" && !confirm("Remove " + email + "? They can no longer open the website.")) return;
  if (action === "dev-no" && !confirm("Block this browser? It can no longer open the website.")) return;
  if (action === "ip-on" && !confirm("Check the IP address too? People then wait for you each time their internet address is new.")) return;
  if (action === "code" && ${st.backup} && !confirm("Make a new code? Your old backup code stops working.")) return;
  m.hidden = true;
  try { const r = await fetch("/access", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, email, tools, id }) }); const j = await r.json(); if (!r.ok) throw new Error(j.error);
    if (j.code) { const o = document.getElementById("bc"); o.innerHTML = "Write this down now, it is shown only once:<br><b style=\\"font-size:19px;color:#1C2A36\\"></b>"; o.querySelector("b").textContent = j.code; o.hidden = false; return; }
    location.reload(); }
  catch (e) { m.textContent = e.message || "Something went wrong. Try again."; m.hidden = false; m.scrollIntoView({ block: "center" }); }
}
document.querySelectorAll("[data-do]").forEach(b => b.onclick = () => go(b.dataset.do, b.dataset.email, /^(add|tools)$/.test(b.dataset.do) ? picked(b) : undefined, b.dataset.id));
document.getElementById("f").onsubmit = e => { e.preventDefault(); go("add", document.getElementById("e").value, picked(e.target)); };
</script>`);
}

// Someone who may only see some tools: other pages are refused here, and the home page shows only their own tools.
async function limited(req, env, me, path) {
  const no = () => page("No access", `<div class="card"><h1>You can't open this tool</h1><p>You're logged in as ${esc(me.email)}. Ask the admin if you need it.</p><a href="/">My tools</a></div>`, 403);
  let slug = path; try { slug = decodeURIComponent(path); } catch { return no(); }
  slug = slug.toLowerCase().replace(/\/+/g, "/").replace(/^\/|\/$/g, "").replace(/\.html$/, "");
  if (/\.zip$/.test(slug) || (TOOLS.some(t => t[0] === slug) && !me.tools.has(slug))) return no();
  const h = new Headers(req.headers); h.delete("If-None-Match"); h.delete("If-Modified-Since");   // never "not modified": an older copy could show more
  const r = await env.ASSETS.fetch(new Request(req, { headers: h })), out = new Headers(r.headers); out.set("Cache-Control", "private, no-store");
  if (!/text\/html/.test(r.headers.get("Content-Type") || "")) return new Response(r.body, { status: r.status, headers: out });
  if (slug === "" || slug === "index") {
    out.delete("ETag"); out.delete("Content-Length");
    const html = (await r.text()).replace(/<li[^>]*><a class="app" href="([a-z-]+)\.html"[\s\S]*?<\/a><\/li>/g, (m, k) => me.tools.has(k) ? m : "").replace('<ul class="apps all-apps"', m => me.tools.size ? m : '<p style="text-align:center">You have no tools yet. Ask the admin.</p>' + m);
    return new Response(html, { status: r.status, headers: out });
  }
  return me.tools.has(slug) || slug === "privacy" || r.status === 404 ? new Response(r.body, { status: r.status, headers: out }) : no();   // any other page: refused
}

async function handle(req, env, ctx) {
  const url = new URL(req.url), path = url.pathname, home = new URL(env.SITE).origin;
  const st = await load(env), json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

  // Other addresses of this Worker (workers.dev) lead to the real website, so they are no way around the lock.
  if (url.origin !== home && (st.lock || path === "/access" || path.startsWith("/auth/"))) return Response.redirect(home + path + url.search, 302);

  if (path === "/auth/google") {
    if (req.method !== "POST") return Response.redirect(home + "/", 302);
    const f = await req.formData(), csrf = String(f.get("g_csrf_token") || "");
    if (!csrf || csrf !== cookie(req, "g_csrf_token")) return loginPage(env, "That login took too long. Try again.", 400);
    const email = await googleEmail(f.get("credential"), env.GOOGLE_CLIENT_ID);
    if (!email) return loginPage(env, "Google login didn't work. Try again.", 401);
    const cur = await load(env, true);
    if (!cur.people.has(email)) {
      // Not approved: put the request on the admin page (at most 100 waiting) and let nobody in.
      await env.DB.prepare("INSERT OR IGNORE INTO requests (email, asked) SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM requests) < 100").bind(email, new Date().toISOString().slice(0, 10)).run();
      return page("Waiting for approval", `<div class="card"><h1>Waiting for approval</h1><p>The owner can now see that <b>${esc(email)}</b> wants to come in. Once you're approved, log in again.</p><a class="btn" style="display:inline-block;text-decoration:none" href="/">Try again</a></div><p class="foot lite"><a href="/privacy">Privacy</a></p>`, 403);
    }
    await env.DB.prepare("UPDATE people SET last_in = ?1 WHERE email = ?2").bind(new Date().toISOString().slice(0, 10), email).run();
    let next = "/"; try { next = decodeURIComponent(cookie(req, "suave_next")) || "/"; } catch {}
    if (!/^\/(?![\/\\])[\x21-\x7e]*$/.test(next)) next = "/";
    const h = new Headers({ Location: home + next, "Cache-Control": "no-store" });
    h.append("Set-Cookie", `${COOKIE}=${await makeCookie(cur, email)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`);
    h.append("Set-Cookie", "suave_next=; Path=/; Max-Age=0; Secure; SameSite=Lax");
    return new Response(null, { status: 303, headers: h });
  }
  if (path === "/auth/logout") return loginPage(env, "", 200, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });

  // The admin's way in when their own browser is gone: the backup code, once.
  if (path === "/auth/code") {
    if (req.method !== "POST") return Response.redirect(home + "/access", 302);
    if (req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
    const me = await session(req, await load(env, true));
    if (!me || !me.admin) return loginPage(env);
    const g = await register(req, env, me), code = String((await req.formData()).get("code") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40);
    if (!g.ok) {
      const u = g.d && await env.DB.prepare("DELETE FROM config WHERE k = 'backup' AND v = ?1").bind(await hex(code)).run();
      if (!u || !u.meta.changes) return waitPage(req, me, g, "That code isn't right.");
      await env.DB.prepare("UPDATE devices SET ok = 1 WHERE id = ?1").bind(g.id).run();
      await load(env, true);
    }
    return new Response(null, { status: 303, headers: { Location: home + "/access", "Set-Cookie": g.set, "Cache-Control": "no-store" } });
  }

  if (path === "/access") {
    let cur = await load(env, true), mine = "", set = "";
    const me = await session(req, cur);
    if (me) {
      const d = await device(req, cur, me);
      if (d) mine = d.id;
      else {
        if (req.method !== "GET") return json({ error: "This browser isn't approved. Reload the page." }, 401);
        const g = await register(req, env, me);
        if (!g.ok) return waitPage(req, me, g);
        mine = g.id; set = g.set; cur = await load(env, true);
      }
    }
    if (!me) return req.method === "GET" ? loginPage(env) : json({ error: "Log in again." }, 401);
    if (!me.admin) return req.method === "GET" ? page("No access", `<div class="card"><h1>Only for the admin</h1><p>You're logged in as ${esc(me.email)}, which can use the tools but not change who gets in.</p><a href="/">All tools</a></div>`, 403) : json({ error: "Only the admin can do this." }, 403);
    if (req.method !== "POST") { const r = accessPage(cur, me, (await env.DB.prepare("SELECT email, asked FROM requests ORDER BY asked, email").all()).results, mine); if (set) r.headers.append("Set-Cookie", set); return r; }
    if (req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
    const b = await req.json().catch(() => ({})), email = String(b.email || "").trim().toLowerCase();
    // The chosen tools. All ticked = no row: then new tools are included as well.
    const pick = Array.isArray(b.tools) ? TOOLS.map(t => t[0]).filter(k => b.tools.includes(k)) : null;
    const save = !pick ? [] : pick.length === TOOLS.length ? [env.DB.prepare("DELETE FROM tools WHERE email = ?1").bind(email)] : [env.DB.prepare("INSERT INTO tools (email, list) VALUES (?1, ?2) ON CONFLICT(email) DO UPDATE SET list = excluded.list").bind(email, pick.join(","))];
    if (b.action === "on" || b.action === "off") await env.DB.prepare("UPDATE config SET v = ?1 WHERE k = 'lock'").bind(b.action).run();
    else if (b.action === "add") { if (!isMail(email)) return json({ error: "Check the email address." }, 400); await env.DB.batch([...save, env.DB.prepare("INSERT OR IGNORE INTO people (email) VALUES (?1)").bind(email), env.DB.prepare("DELETE FROM requests WHERE email = ?1").bind(email)]); }
    else if (b.action === "tools") { const p = cur.people.get(email); if (!pick || !p || p.admin) return json({ error: "Choose a person from the list." }, 400); await env.DB.batch(save); }
    else if (b.action === "dev-ok" || b.action === "dev-no") {
      const d = cur.devices.get(String(b.id || ""));
      if (!d) return json({ error: "That browser is no longer in the list. Reload the page." }, 400);
      if (d.id === mine) return json({ error: "You can't block the browser you're using now." }, 400);
      const nets = [d.want, ...d.nets.split(",").filter(x => x && x !== d.want)].filter(Boolean).slice(0, 10).join(",");
      await (b.action === "dev-ok" ? env.DB.prepare("UPDATE devices SET ok = 1, nets = ?2, want = '' WHERE id = ?1").bind(d.id, nets) : env.DB.prepare("UPDATE devices SET ok = 2, want = '' WHERE id = ?1").bind(d.id)).run();
    }
    else if (b.action === "ip-on" || b.action === "ip-off") await env.DB.batch([env.DB.prepare("INSERT INTO config (k, v) VALUES ('ipcheck', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(b.action.slice(3)), env.DB.prepare("UPDATE devices SET want = ''")]);
    else if (b.action === "code") {
      const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", code = [...crypto.getRandomValues(new Uint8Array(20))].map(x => A[x % 32]).join("");
      await env.DB.prepare("INSERT INTO config (k, v) VALUES ('backup', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(await hex(code)).run();
      return json({ ok: true, code: code.match(/.{5}/g).join("-") });
    }
    else if (b.action === "refuse") await env.DB.prepare("DELETE FROM requests WHERE email = ?1").bind(email).run();
    else if (b.action === "remove") await env.DB.batch([env.DB.prepare("DELETE FROM people WHERE email = ?1 AND admin = 0").bind(email), env.DB.prepare("DELETE FROM tools WHERE email = ?1 AND email NOT IN (SELECT email FROM people)").bind(email), env.DB.prepare("DELETE FROM agencies WHERE email = ?1 AND email NOT IN (SELECT email FROM people)").bind(email), env.DB.prepare("DELETE FROM devices WHERE email = ?1 AND email NOT IN (SELECT email FROM people)").bind(email)]);
    else return json({ error: "Bad request" }, 400);
    await load(env, true);
    return json({ ok: true });
  }

  // Shared "Logic levers" of the Agency Check page: one set for everyone, with who changed it last. Signed-in people only, also when the lock is off.
  if (path === "/api/agency-settings") {
    const me = await who(req, await load(env, true));
    if (!me) return json({ error: "Log in again." }, 401);
    if (!can(me, "collection-agency")) return json({ error: "NO_TOOL" }, 403);
    if (req.method === "POST") {
      if (req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
      const b = await req.json().catch(() => null), v = b && b.v, e = v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : [];
      if (!e.length || e.length > 60 || !e.every(([k, x]) => /^[a-z0-9]{1,12}$/.test(k) && typeof x === "number" && x >= 0 && x <= 100000)) return json({ error: "Check the numbers." }, 400);
      await env.DB.prepare("INSERT INTO config (k, v) VALUES ('agency_settings', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ v: Object.fromEntries(e), at: new Date().toISOString(), by: me.email })).run();
    } else if (req.method !== "GET") return json({ error: "Not allowed" }, 405);
    const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'agency_settings'").first();
    return json(r ? JSON.parse(r.v) : { v: null });
  }

  // Pending Cases: the deurwaarder list for the collection agencies. Everyone gets only the agencies the admin ticked for them (table agencies); no row = no cases. Cases that already have a dossier number only when the admin ticked that too (withNr).
  if (path === "/api/pending-cases" || path === "/api/pending-cases/access") {
    const cur = await load(env, true), me = await who(req, cur), key = s => String(s || "").trim().toLowerCase();
    if (!me) return json({ error: "SITE_LOGIN" }, 401);
    if (!can(me, "pending-cases")) return json({ error: "NO_TOOL" }, 403);
    if (path.endsWith("/access")) {
      if (!me.admin) return json({ error: "Only the admin can do this." }, 403);
      if (req.method !== "POST" || req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
      const b = await req.json().catch(() => null), p = b && cur.people.get(key(b.email)), l = b && b.list, withNr = !!b && b.withNr === true;
      if (!p || p.admin || !Array.isArray(l) || l.length > 30 || !l.every(x => typeof x === "string" && key(x) && x.length <= 40)) return json({ error: "Choose a person and agencies from the list." }, 400);
      await env.DB.prepare("INSERT INTO agencies (email, list) VALUES (?1, ?2) ON CONFLICT(email) DO UPDATE SET list = excluded.list").bind(p.email, JSON.stringify({ list: [...new Set(l.map(key))], withNr })).run();
      return json({ ok: true });
    }
    if (req.method !== "GET") return json({ error: "Not allowed" }, 405);
    if (!env.DATA) return json({ error: "The customer list is not connected." }, 503);
    const lists = new Map((await env.DB.prepare("SELECT email, list FROM agencies").all()).results.map(r => [r.email, JSON.parse(r.list)])), own = lists.get(me.email) || { list: [] }, mine = new Set(own.list), nr = x => /\d{4}/.test(x.dos.replace(/\D/g, ""));
    const r = await env.DATA.fetch("https://suave-fraude.perezabimael01.workers.dev/deur");
    if (!r.ok) return json({ error: "The customer list can't be read right now. Try again in a moment." }, 502);
    const data = await r.json(), seen = data.rows.filter(x => me.admin || (key(x.deur) && mine.has(key(x.deur)) && (own.withNr || !nr(x)))), names = new Map(seen.filter(x => key(x.deur)).map(x => [key(x.deur), x.deur.trim()]));
    // Only these fields leave the server. A dossier field without a number can hold an internal note: only for the admin.
    const rows = seen.map(x => { const hasDos = nr(x), last = x.pays.length ? x.pays[x.pays.length - 1][0] : ""; return { at: x.at, name: x.name, email: x.email, cty: x.cty, dos: hasDos || me.admin ? x.dos : "", hasDos, deur: x.deur.trim(), sent: x.obal || x.bal + x.paid, paid: x.paid, bal: x.bal, last }; });
    const people = me.admin ? [...cur.people.values()].filter(p => !p.admin && can(p, "pending-cases")).map(p => ({ email: p.email, list: [], withNr: false, ...lists.get(p.email), more: !p.tools ? "all other tools" : p.tools.size > 1 ? p.tools.size - 1 + " other tools" : "" })) : [];
    return json({ admin: !!me.admin, withNr: !!me.admin || !!own.withNr, at: data.at, agencies: [...names.values()].sort((a, b) => a.localeCompare(b)), rows, people });
  }

  // Court and Request Documents: the customer list and one customer's documents, for everyone who is approved and logged in (also when the lock is off).
  // Goes straight to the data Worker (service binding DATA), without its password; only these addresses are passed on.
  if (path.startsWith("/api/suave/")) {
    const me = await who(req, await load(env, true)), to = path.slice(10);
    if (!me) return json({ error: "SITE_LOGIN" }, 401);
    const read = req.method === "GET" && /^\/(deur|dossier\/(info|zip|statement|payslips|payslip))$/.test(to), refresh = req.method === "POST" && (to === "/deur/refresh" || to === "/dossier/find");
    if (!read && !refresh) return json({ error: "Not found" }, 404);
    // The whole customer list only for Court; search and payslips only for Request Documents; one customer's documents for both.
    if (!can(me, ...(/^\/deur/.test(to) ? ["procesdossier"] : /^\/dossier\/(find|payslips?)$/.test(to) ? ["request-documents"] : ["procesdossier", "request-documents"]))) return json({ error: "NO_TOOL" }, 403);
    if (refresh && req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
    if (!env.DATA) return json({ error: "NOT_SET" }, 503);
    const r = await env.DATA.fetch("https://suave-fraude.perezabimael01.workers.dev" + to + url.search, { method: req.method, headers: { "Content-Type": "application/json" }, body: refresh ? (await req.text()).slice(0, 1000) || "{}" : undefined });
    return new Response(r.body, { status: r.status, headers: { "Content-Type": r.headers.get("Content-Type") || "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }

  if (OPEN.has(path)) return env.ASSETS.fetch(req);
  const html = req.method === "GET" && (req.headers.get("Accept") || "").includes("text/html"), me = await session(req, st);
  if (!st.lock) {
    // Lock off: everyone may look, but someone who is logged in still gets their browser noted, because the customer data needs it.
    const r = await env.ASSETS.fetch(req);
    if (!html || !me || await device(req, st, me)) return r;
    const out = new Response(r.body, r); out.headers.append("Set-Cookie", (await register(req, env, me)).set);
    return out;
  }
  if (!me) return html ? loginPage(env) : new Response("Log in first.", { status: 401, headers: { "Cache-Control": "no-store" } });
  let set = "", d = await device(req, st, me) || await device(req, await load(env, true), me);   // before refusing: look at the newest list
  if (!d) {
    if (!html) return new Response("This browser isn't approved.", { status: 401, headers: { "Cache-Control": "no-store" } });
    const g = await register(req, env, me);
    if (!g.ok) return waitPage(req, me, g);
    set = g.set; d = g.d;
  }
  ctx.waitUntil(touch(req, env, d).catch(e => console.error(e)));
  const r = me.tools ? await limited(req, env, me, path) : await env.ASSETS.fetch(req), out = new Response(r.body, r);
  if (!me.tools) out.headers.set("Cache-Control", "private, max-age=0, must-revalidate");
  if (set) { out.headers.append("Set-Cookie", set); out.headers.set("Cache-Control", "private, no-store"); }
  return out;
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch (e) {
      console.error(e);
      // If the database is unreachable the lock stays shut, unless we know it was off.
      if (state && !state.lock && !/^\/(auth\/|access)/.test(new URL(req.url).pathname)) return env.ASSETS.fetch(req);
      return page("Try again", `<div class="card"><h1>Something went wrong</h1><p>Wait a moment and reload the page.</p></div>`, 503);
    }
  }
};
