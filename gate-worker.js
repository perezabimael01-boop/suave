// The lock in front of suave.davidadvice.uk: log in with Google first, approved people only.
// /access is the admin page: approve or remove people, choose which tools each person can see, and switch the lock on or off.
// Data lives in the D1 database suave-gate. Emergency switch-off (D1 console):
//   UPDATE config SET v = 'off' WHERE k = 'lock';
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS people (email TEXT PRIMARY KEY, admin INTEGER NOT NULL DEFAULT 0, last_in TEXT NOT NULL DEFAULT '')",
  "CREATE TABLE IF NOT EXISTS requests (email TEXT PRIMARY KEY, asked TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS tools (email TEXT PRIMARY KEY, list TEXT NOT NULL)",
  "INSERT OR IGNORE INTO config (k, v) VALUES ('secret', lower(hex(randomblob(32)))), ('lock', 'off')"
];
// Every tool: page name (without .html) and its name on the home page. A new tool: add it here too.
const TOOLS = [["customer-statement", "Customer Statement"], ["lease-agreement", "Lease Contract"], ["factoring", "Factoring"], ["final-notice", "Final Notice"], ["to-whom-it-may-concern", "To Whom It May Concern"], ["no-balance-letter", "No Balance Letter"], ["bevel-tot-betaling", "Payment Order"], ["procesdossier", "Court"], ["request-documents", "Request Documents"], ["betalingen-boeken", "Book Payments"], ["herinneringen", "Reminders"], ["fraude", "Fraud Contacts"], ["care-plan", "Care Plan"], ["remaining-balance", "Remaining Balance"], ["collection-agency", "Agency Check"], ["hours", "After Hours"]];
// me.tools: null = all tools (also new ones), otherwise only the ones in the set. Admins always have all.
const can = (me, ...t) => !me.tools || t.some(x => me.tools.has(x));
const COOKIE = "__Host-suave", DAYS = 30, FRESH_MS = 15000;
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
  const [c, p, t] = await env.DB.batch([env.DB.prepare("SELECT k, v FROM config"), env.DB.prepare("SELECT email, admin, last_in FROM people ORDER BY admin DESC, email"), env.DB.prepare("SELECT email, list FROM tools")]);
  const only = new Map(t.results.map(r => [r.email, new Set(r.list.split(",").filter(Boolean))]));
  const conf = Object.fromEntries(c.results.map(r => [r.k, r.v]));
  state = { lock: conf.lock !== "off", secret: conf.secret, people: new Map(p.results.map(r => [r.email, { ...r, tools: r.admin ? null : only.get(r.email) || null }])) };
  stateAt = Date.now();
  return state;
}
const hmacKey = s => crypto.subtle.importKey("raw", enc(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
async function makeCookie(st, email) {
  const body = b64u(enc(email)) + "." + (Date.now() + DAYS * 864e5);
  return body + "." + b64u(await crypto.subtle.sign("HMAC", await hmacKey(st.secret), enc(body)));
}
const cookie = (req, name) => { for (const c of (req.headers.get("Cookie") || "").split(";")) { const i = c.indexOf("="); if (c.slice(0, i).trim() === name) return c.slice(i + 1).trim(); } return ""; };
// Who is this? The person's row, or null. Removing someone locks them out within seconds.
async function who(req, st) {
  const p = cookie(req, COOKIE).split(".");
  if (p.length !== 3 || !(Number(p[1]) > Date.now())) return null;
  try {
    if (!await crypto.subtle.verify("HMAC", await hmacKey(st.secret), unb64(p[2]), enc(p[0] + "." + p[1]))) return null;
    return st.people.get(new TextDecoder().decode(unb64(p[0]))) || null;
  } catch { return null; }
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
ul{list-style:none;padding:0;margin:0 0 20px}li{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:52px;border-top:1px solid #DCE6F0;overflow-wrap:anywhere}li small{display:block;color:#5C7286}.box{flex-basis:100%;background:#F6FAFF;border:1px solid #DCE6F0;border-radius:14px;padding:14px;margin:10px 0 6px}.box summary{cursor:pointer;font-weight:600;font-size:14px}.box summary span{color:#5C7286;font-weight:400}form .box{margin:0 0 14px}.tools{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin:6px 0 12px}.tools .all{grid-column:1/-1;margin:0}.t{display:flex;align-items:center;gap:9px;margin:0;min-height:38px;font-weight:400;cursor:pointer}.t input{width:18px;height:18px;min-height:0;margin:0;padding:0;accent-color:#347AF0;flex:none}button.link{background:none;color:#2563D9;padding:0 12px 0 0;min-height:36px;font-size:14px;text-decoration:underline}@media (max-width:420px){.tools{grid-template-columns:1fr}}.foot{text-align:center;font-size:14px}.foot.lite a{color:#fff}:focus-visible{outline:3px solid #FF6B4A;outline-offset:2px}`;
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
function accessPage(st, me, asks) {
  const wait = asks.map(a => `<li style="flex-wrap:wrap;padding:10px 0"><span>${esc(a.email)}<small>Asked on ${esc(a.asked)}</small></span><span style="white-space:nowrap"><button data-open>Approve…</button> <button class="quiet" data-do="refuse" data-email="${esc(a.email)}">Refuse</button></span><div class="box" hidden><b>Which tools can this person see?</b>${picker(null)}<button data-do="add" data-email="${esc(a.email)}">Approve with these tools</button></div></li>`).join("");
  const rows = [...st.people.values()].map(p => `<li style="flex-wrap:wrap;padding:8px 0"><span>${esc(p.email)}<small>${p.admin ? "Admin, all tools" : p.last_in ? "Last login " + esc(p.last_in) : "Not logged in yet"}</small></span>${p.admin ? "" : `<span style="white-space:nowrap"><button class="off" data-open>${p.tools ? p.tools.size + " of " + TOOLS.length + " tools" : "All tools"}</button> <button class="quiet" data-do="remove" data-email="${esc(p.email)}">Remove</button></span><div class="box" hidden><b>Which tools can this person see?</b>${picker(p.tools)}<button data-do="tools" data-email="${esc(p.email)}">Save</button></div>`}</li>`).join("");
  return page("Who can get in", `<div class="card"><h1>The lock is ${st.lock ? "on" : "off"}</h1><p>${st.lock ? "Only the people below can open the website, after logging in with Google." : "Anyone can open the website now. Turn the lock on to let in only people you approve."}</p><button class="${st.lock ? "off" : ""}" data-do="${st.lock ? "off" : "on"}">${st.lock ? "Turn lock off" : "Turn lock on"}</button></div>
${wait ? `<div class="card"><h2>Waiting for your approval</h2><p>Only approve people you know.</p><ul style="margin:0">${wait}</ul></div>` : ""}
<div class="card"><h2>Who can get in</h2><p>Press the tools button to choose what someone can see. Agency Check and Fraud Contacts also ask for their own password.${st.lock ? "" : " <b>The lock is off, so everyone can open every tool now.</b>"}</p><ul>${rows}</ul><form id="f"><label for="e">Google email address</label><input id="e" type="email" autocomplete="off" autocapitalize="none" required><details class="box"><summary>Which tools? <span id="fn">All tools</span></summary>${picker(null)}</details><button>Add person</button></form><p id="m" class="bad" role="alert" style="margin:14px 0 0" hidden></p></div>
<p class="foot">Logged in as ${esc(me.email)}. <a href="/">All tools</a> · <a href="/auth/logout">Log out</a></p>
<script>
const m = document.getElementById("m");
const box = e => e.closest("li,form"), picked = e => [...box(e).querySelectorAll(".t input:checked")].map(i => i.value);
document.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { const x = box(b).querySelector(".box"); x.hidden = !x.hidden; });
document.querySelectorAll("[data-all]").forEach(b => b.onclick = () => { box(b).querySelectorAll(".t input").forEach(i => i.checked = b.dataset.all === "1"); count(); });
function count(){ const f = document.getElementById("f"), n = f.querySelectorAll(".t input:checked").length; document.getElementById("fn").textContent = n === ${TOOLS.length} ? "All tools" : n + " of ${TOOLS.length} tools"; }
document.getElementById("f").addEventListener("change", count);
async function go(action, email, tools){
  if (action === "on" && !confirm("Turn the lock on? Everyone who is not on the list loses access to all Suave tools.")) return;
  if (action === "off" && !confirm("Turn the lock off? Then anyone can open the website.")) return;
  if (action === "remove" && !confirm("Remove " + email + "? They can no longer open the website.")) return;
  m.hidden = true;
  try { const r = await fetch("/access", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, email, tools }) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); location.reload(); }
  catch (e) { m.textContent = e.message || "Something went wrong. Try again."; m.hidden = false; }
}
document.querySelectorAll("[data-do]").forEach(b => b.onclick = () => go(b.dataset.do, b.dataset.email, /^(add|tools)$/.test(b.dataset.do) ? picked(b) : undefined));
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

async function handle(req, env) {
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
    const now = await load(env, true);
    if (!now.people.has(email)) {
      // Not approved: put the request on the admin page (at most 100 waiting) and let nobody in.
      await env.DB.prepare("INSERT OR IGNORE INTO requests (email, asked) SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM requests) < 100").bind(email, new Date().toISOString().slice(0, 10)).run();
      return page("Waiting for approval", `<div class="card"><h1>Waiting for approval</h1><p>The owner can now see that <b>${esc(email)}</b> wants to come in. Once you're approved, log in again.</p><a class="btn" style="display:inline-block;text-decoration:none" href="/">Try again</a></div><p class="foot lite"><a href="/privacy">Privacy</a></p>`, 403);
    }
    await env.DB.prepare("UPDATE people SET last_in = ?1 WHERE email = ?2").bind(new Date().toISOString().slice(0, 10), email).run();
    let next = "/"; try { next = decodeURIComponent(cookie(req, "suave_next")) || "/"; } catch {}
    if (!/^\/(?![\/\\])[\x21-\x7e]*$/.test(next)) next = "/";
    const h = new Headers({ Location: home + next, "Cache-Control": "no-store" });
    h.append("Set-Cookie", `${COOKIE}=${await makeCookie(now, email)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`);
    h.append("Set-Cookie", "suave_next=; Path=/; Max-Age=0; Secure; SameSite=Lax");
    return new Response(null, { status: 303, headers: h });
  }
  if (path === "/auth/logout") return loginPage(env, "", 200, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });

  if (path === "/access") {
    const cur = await load(env, true), me = await who(req, cur);
    if (!me) return req.method === "GET" ? loginPage(env) : json({ error: "Log in again." }, 401);
    if (!me.admin) return req.method === "GET" ? page("No access", `<div class="card"><h1>Only for the admin</h1><p>You're logged in as ${esc(me.email)}, which can use the tools but not change who gets in.</p><a href="/">All tools</a></div>`, 403) : json({ error: "Only the admin can do this." }, 403);
    if (req.method !== "POST") return accessPage(cur, me, (await env.DB.prepare("SELECT email, asked FROM requests ORDER BY asked, email").all()).results);
    if (req.headers.get("Origin") !== home) return json({ error: "Not allowed" }, 403);
    const b = await req.json().catch(() => ({})), email = String(b.email || "").trim().toLowerCase();
    // The chosen tools. All ticked = no row: then new tools are included as well.
    const pick = Array.isArray(b.tools) ? TOOLS.map(t => t[0]).filter(k => b.tools.includes(k)) : null;
    const save = !pick ? [] : pick.length === TOOLS.length ? [env.DB.prepare("DELETE FROM tools WHERE email = ?1").bind(email)] : [env.DB.prepare("INSERT INTO tools (email, list) VALUES (?1, ?2) ON CONFLICT(email) DO UPDATE SET list = excluded.list").bind(email, pick.join(","))];
    if (b.action === "on" || b.action === "off") await env.DB.prepare("UPDATE config SET v = ?1 WHERE k = 'lock'").bind(b.action).run();
    else if (b.action === "add") { if (!isMail(email)) return json({ error: "Check the email address." }, 400); await env.DB.batch([...save, env.DB.prepare("INSERT OR IGNORE INTO people (email) VALUES (?1)").bind(email), env.DB.prepare("DELETE FROM requests WHERE email = ?1").bind(email)]); }
    else if (b.action === "tools") { const p = cur.people.get(email); if (!pick || !p || p.admin) return json({ error: "Choose a person from the list." }, 400); await env.DB.batch(save); }
    else if (b.action === "refuse") await env.DB.prepare("DELETE FROM requests WHERE email = ?1").bind(email).run();
    else if (b.action === "remove") await env.DB.batch([env.DB.prepare("DELETE FROM people WHERE email = ?1 AND admin = 0").bind(email), env.DB.prepare("DELETE FROM tools WHERE email = ?1 AND email NOT IN (SELECT email FROM people)").bind(email)]);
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

  if (!st.lock || OPEN.has(path)) return env.ASSETS.fetch(req);
  const me = await who(req, st);
  if (!me) {
    const html = req.method === "GET" && (req.headers.get("Accept") || "").includes("text/html");
    return html ? loginPage(env) : new Response("Log in first.", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (me.tools) return limited(req, env, me, path);
  const r = await env.ASSETS.fetch(req), out = new Response(r.body, r);
  out.headers.set("Cache-Control", "private, max-age=0, must-revalidate");
  return out;
}

export default {
  async fetch(req, env) {
    try { return await handle(req, env); }
    catch (e) {
      console.error(e);
      // If the database is unreachable the lock stays shut, unless we know it was off.
      if (state && !state.lock && !/^\/(auth\/|access)/.test(new URL(req.url).pathname)) return env.ASSETS.fetch(req);
      return page("Try again", `<div class="card"><h1>Something went wrong</h1><p>Wait a moment and reload the page.</p></div>`, 503);
    }
  }
};
