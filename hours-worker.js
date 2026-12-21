// Cloudflare Worker + D1 database for the private "After Hours" page (hours.html).
// Everyone has their own account (username + password) and only sees their own hours. Signing up needs the
// invite code, which the admin account sees under Settings. A lost password is replaced with the person's own
// recovery code, or with a one-time reset link from the admin. The password never reaches this Worker: the
// browser turns it into a key (PBKDF2, 600,000 rounds) and only a hash of that key is stored.
//
// Sign in with Google: put the OAuth Client ID in table config, row k = 'google'.
//
// Worker name: suave-hours.  Bindings: DB (D1 database suave-hours), ALLOWED_ORIGINS (Text).
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, hash TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', admin INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS logins (hash TEXT PRIMARY KEY, user INTEGER NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS attempts (ip TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS entries (user INTEGER NOT NULL, date TEXT NOT NULL, ot INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', PRIMARY KEY (user, date))",
  "CREATE TABLE IF NOT EXISTS resets (user INTEGER PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS recovery (user INTEGER PRIMARY KEY, hash TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS google (user INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, sub TEXT UNIQUE)",
  "CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "INSERT OR IGNORE INTO config (k, v) VALUES ('pepper', lower(hex(randomblob(16)))), ('invite', lower(hex(randomblob(8))))"
];
const SESSION_MS = 30 * 864e5, WINDOW_MS = 15 * 6e4, MAX_USERS = 200;
let ready = false;

const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const isHex = (s, n) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);
const isDate = s => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const isName = s => typeof s === "string" && /^[a-z0-9._-]{3,30}$/.test(s);
// Checks a "Sign in with Google" token: Google's signature, made for this site, not expired, verified e-mail.
let gKeys = [], gAt = 0;
async function googleUser(jwt, aud) {
  const p = String(jwt || "").split(".");
  if (!aud || p.length !== 3 || jwt.length > 4096) return null;
  const dec = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  let h, c, sig;
  try { [h, c] = p.slice(0, 2).map(s => JSON.parse(new TextDecoder().decode(dec(s)))); sig = dec(p[2]); } catch { return null; }
  if (h.alg !== "RS256") return null;
  const age = Date.now() - gAt;
  if (age > 36e5 || (age > 6e4 && !gKeys.some(k => k.kid === h.kid))) {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    if (!r.ok) throw new Error("Google keys " + r.status);
    gKeys = (await r.json()).keys; gAt = Date.now();
  }
  const jwk = gKeys.find(k => k.kid === h.kid);
  if (!jwk) return null;
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, alg, false, ["verify"]);
  if (!await crypto.subtle.verify(alg, key, sig, new TextEncoder().encode(p[0] + "." + p[1]))) return null;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(c.iss) || c.aud !== aud || !(c.exp * 1000 > Date.now())) return null;
  return c.sub && c.email && c.email_verified === true ? { sub: String(c.sub), email: String(c.email).toLowerCase(), name: String(c.name || "") } : null;
}
const cleanSettings = s => s && typeof s === "object" && Array.isArray(s.schedules) ? JSON.stringify({ name: String(s.name || "").slice(0, 80), schedules: s.schedules.slice(0, 60) }) : null;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim());
    const head = { "Vary": "Origin", "Cache-Control": "no-store", "Content-Type": "application/json" };
    if (allowed.includes(origin)) Object.assign(head, { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400" });
    const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: head });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: head });
    if (origin && !allowed.includes(origin)) return send({ error: "Website not allowed" }, 403);
    try {
      const db = env.DB, q = (sql, ...v) => db.prepare(sql).bind(...v), now = Date.now();
      if (!ready) { await db.batch(SCHEMA.map(s => db.prepare(s))); ready = true; }
      const route = req.method + " " + new URL(req.url).pathname;
      let body = {};
      if (req.method !== "GET") {
        const text = await req.text();
        if (text.length > 20000) return send({ error: "Too large" }, 413);
        try { body = JSON.parse(text || "{}") || {}; } catch { return send({ error: "Bad request" }, 400); }
      }
      const session = async user => {
        const t = hex(crypto.getRandomValues(new Uint8Array(32)));
        await q("DELETE FROM logins WHERE expires < ?1", now).run();
        await q("INSERT INTO logins (hash, user, expires) VALUES (?1, ?2, ?3)", await sha(t), user, now + SESSION_MS).run();
        return t;
      };
      // Counts the try first, so many tries at once cannot slip past the limit.
      const ip = req.headers.get("CF-Connecting-IP") || "";
      const tooMany = async (what, max) => {
        const k = await sha(what + "|" + ip);
        await q("DELETE FROM attempts WHERE at < ?1", now - WINDOW_MS).run();
        await q("INSERT INTO attempts (ip, at) VALUES (?1, ?2)", k, now).run();
        return (await q("SELECT COUNT(*) AS n FROM attempts WHERE ip = ?1", k).first()).n > max;
      };
      const clearTries = async what => q("DELETE FROM attempts WHERE ip = ?1", await sha(what + "|" + ip)).run();
      const slow = () => send({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
      const config = async k => (await q("SELECT v FROM config WHERE k = ?1", k).first()).v;

      if (route === "POST /salt") {
        // Unknown names get a made-up salt, so this does not show who has an account.
        if (!isName(body.username)) return send({ error: "Check your username." }, 400);
        const u = await q("SELECT salt FROM users WHERE username = ?1", body.username).first();
        return send({ salt: u && u.salt ? u.salt : (await sha(await config("pepper") + "|" + body.username)).slice(0, 32) });
      }
      if (route === "POST /signup") {
        if (await tooMany("signup", 20)) return slow();
        if (String(body.code || "").trim() !== await config("invite")) return send({ error: "That invite code is not right. Ask for a new invite link." }, 401);
        const settings = cleanSettings(body.settings);
        if (!isName(body.username)) return send({ error: "Use 3 to 30 letters, numbers, dots or dashes for the username." }, 400);
        if (!isHex(body.salt, 32) || !isHex(body.key, 64) || !settings) return send({ error: "Bad request" }, 400);
        if ((await q("SELECT COUNT(*) AS n FROM users").first()).n >= MAX_USERS) return send({ error: "No more accounts can be made." }, 403);
        const r = await q("INSERT OR IGNORE INTO users (username, salt, hash, settings) VALUES (?1, ?2, ?3, ?4)", body.username, body.salt, await sha(body.key), settings).run();
        if (!r.meta.changes) return send({ error: "That username is taken. Pick another one." }, 409);
        const u = await q("SELECT id FROM users WHERE username = ?1", body.username).first();
        return send({ token: await session(u.id) });
      }
      if (route === "POST /login") {
        const name = isName(body.username) ? body.username : "";
        if (await tooMany("login", 60) || await tooMany("login|" + name, 8)) return slow();
        const u = await q("SELECT id, hash FROM users WHERE username = ?1", name).first();
        if (!u || !isHex(body.key, 64) || await sha(body.key) !== u.hash) return send({ error: "Wrong username or password." }, 401);
        await clearTries("login|" + name);
        return send({ token: await session(u.id) });
      }

      if (route === "GET /config") return send({ google: ((await q("SELECT v FROM config WHERE k = 'google'").first()) || {}).v || null });
      const fromGoogle = async () => googleUser(body.credential, ((await q("SELECT v FROM config WHERE k = 'google'").first()) || {}).v);
      if (route === "POST /google") {
        if (await tooMany("google", 30)) return slow();
        const g = await fromGoogle();
        if (!g) return send({ error: "Google sign-in didn't work. Try again." }, 401);
        let u = await q("SELECT user FROM google WHERE sub = ?1", g.sub).first();
        if (!u) {
          // An account waiting for this e-mail address (sub still empty) is tied to it on first use.
          await q("UPDATE google SET sub = ?1 WHERE email = ?2 AND sub IS NULL", g.sub, g.email).run();
          u = await q("SELECT user FROM google WHERE sub = ?1", g.sub).first();
        }
        if (u) return send({ token: await session(u.user) });
        const invite = String(body.code || "").trim();
        if (!invite) return send({ error: "There is no After Hours account for " + g.email + " yet. Open your invite link first." }, 404);
        if (invite !== await config("invite")) return send({ error: "That invite code is not right. Ask for a new invite link." }, 401);
        const settings = cleanSettings(Object.assign({}, body.settings, { name: g.name }));
        if (!settings) return send({ error: "Bad request" }, 400);
        if ((await q("SELECT COUNT(*) AS n FROM users").first()).n >= MAX_USERS) return send({ error: "No more accounts can be made." }, 403);
        const base = (g.email.split("@")[0].replace(/[^a-z0-9._-]/g, "") + "").slice(0, 24).padEnd(3, "0");
        for (let i = 1; i < 50; i++) {
          const name = base + (i > 1 ? i : "");
          const r = await q("INSERT OR IGNORE INTO users (username, salt, hash, settings) VALUES (?1, '', '', ?2)", name, settings).run();
          if (!r.meta.changes) continue;
          const n = await q("SELECT id FROM users WHERE username = ?1", name).first();
          const l = await q("INSERT OR IGNORE INTO google (user, email, sub) VALUES (?1, ?2, ?3)", n.id, g.email, g.sub).run();
          if (!l.meta.changes) { await q("DELETE FROM users WHERE id = ?1", n.id).run(); return send({ error: "That Google account is already used here. Try again." }, 409); }
          return send({ token: await session(n.id), fresh: true });
        }
        return send({ error: "Could not make an account. Try again." }, 409);
      }

      // One-time reset link, made by the admin. Without a new key it only tells whose link it is.
      if (route === "POST /reset") {
        if (await tooMany("reset", 20)) return slow();
        const rh = isHex(body.code, 32) ? await sha(body.code) : "";
        const u = await q("SELECT u.id, u.username FROM resets r JOIN users u ON u.id = r.user WHERE r.hash = ?1 AND r.expires > ?2", rh, now).first();
        if (!u) return send({ error: "This reset link was already used or is too old. Ask for a new one." }, 410);
        if (!body.key) return send({ username: u.username });
        if (!isHex(body.salt, 32) || !isHex(body.key, 64)) return send({ error: "Bad request" }, 400);
        const d = await q("DELETE FROM resets WHERE hash = ?1", rh).run();
        if (!d.meta.changes) return send({ error: "This reset link was already used." }, 410);
        await q("UPDATE users SET salt = ?1, hash = ?2 WHERE id = ?3", body.salt, await sha(body.key), u.id).run();
        await q("DELETE FROM logins WHERE user = ?1", u.id).run();
        await clearTries("login|" + u.username);
        return send({ token: await session(u.id) });
      }

      // Recovery code: 16 characters, works once. Using it gives a new one.
      const newCode = async user => {
        const c = [...crypto.getRandomValues(new Uint8Array(16))].map(b => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b & 31]).join("");
        await q("INSERT OR REPLACE INTO recovery (user, hash) VALUES (?1, ?2)", user, await sha(c)).run();
        return c.match(/.{4}/g).join("-");
      };
      if (route === "POST /recover") {
        const name = isName(body.username) ? body.username : "";
        if (await tooMany("recover", 30) || await tooMany("recover|" + name, 8)) return slow();
        if (!isHex(body.salt, 32) || !isHex(body.key, 64)) return send({ error: "Bad request" }, 400);
        const ch = await sha(String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
        const u = await q("SELECT u.id FROM recovery r JOIN users u ON u.id = r.user WHERE u.username = ?1 AND r.hash = ?2", name, ch).first();
        const d = u && await q("DELETE FROM recovery WHERE user = ?1 AND hash = ?2", u.id, ch).run();
        if (!d || !d.meta.changes) return send({ error: "That username and recovery code don't go together. Check both." }, 401);
        await q("UPDATE users SET salt = ?1, hash = ?2 WHERE id = ?3", body.salt, await sha(body.key), u.id).run();
        await q("DELETE FROM logins WHERE user = ?1", u.id).run();
        await clearTries("recover|" + name); await clearTries("login|" + name);
        return send({ token: await session(u.id), recovery: await newCode(u.id) });
      }

      // Everything below needs a valid login and only touches that person's own rows (me.id).
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
      const th = isHex(token, 64) ? await sha(token) : "";
      const me = th ? await q("SELECT u.* FROM logins l JOIN users u ON u.id = l.user WHERE l.hash = ?1 AND l.expires > ?2", th, now).first() : null;
      if (!me) return send({ error: "Please log in." }, 401);

      if (route === "GET /data") {
        const { results } = await q("SELECT date, ot, off, note FROM entries WHERE user = ?1 ORDER BY date", me.id).all();
        const out = { username: me.username, settings: JSON.parse(me.settings), days: results, hasRecovery: !!await q("SELECT 1 AS ok FROM recovery WHERE user = ?1", me.id).first(), hasPassword: !!me.hash, google: ((await q("SELECT email FROM google WHERE user = ?1 AND sub IS NOT NULL", me.id).first()) || {}).email || null };
        if (me.admin) Object.assign(out, { invite: await config("invite"), people: (await q("SELECT username FROM users ORDER BY id").all()).results.map(p => p.username) });
        return send(out);
      }
      if (route === "PUT /day") {
        const ot = body.ot, off = body.off ? 1 : 0, note = String(body.note || "").trim().slice(0, 200);
        if (!isDate(body.date) || !Number.isInteger(ot) || ot < 0 || ot > 1440) return send({ error: "Check the day and the hours." }, 400);
        if (!ot && !off && !note) await q("DELETE FROM entries WHERE user = ?1 AND date = ?2", me.id, body.date).run();
        else await q("INSERT INTO entries (user, date, ot, off, note) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(user, date) DO UPDATE SET ot = ?3, off = ?4, note = ?5", me.id, body.date, ot, off, note).run();
        return send({ ok: true });
      }
      if (route === "PUT /settings") {
        const settings = cleanSettings(body.settings);
        if (!settings) return send({ error: "Bad request" }, 400);
        await q("UPDATE users SET settings = ?1 WHERE id = ?2", settings, me.id).run();
        return send({ ok: true });
      }
      if (route === "POST /password") {
        if (await tooMany("password|" + me.id, 8)) return slow();
        if (!isHex(body.oldKey, 64) || await sha(body.oldKey) !== me.hash) return send({ error: "Your current password is not right." }, 403);
        if (!isHex(body.salt, 32) || !isHex(body.key, 64)) return send({ error: "Bad request" }, 400);
        await q("UPDATE users SET salt = ?1, hash = ?2 WHERE id = ?3", body.salt, await sha(body.key), me.id).run();
        await q("DELETE FROM logins WHERE user = ?1", me.id).run();
        await clearTries("password|" + me.id);
        return send({ token: await session(me.id) });
      }
      if (route === "POST /google-link") {
        const g = await fromGoogle();
        if (!g) return send({ error: "Google sign-in didn't work. Try again." }, 401);
        if (await q("SELECT 1 AS ok FROM google WHERE (sub = ?1 OR email = ?2) AND user <> ?3", g.sub, g.email, me.id).first()) return send({ error: "That Google account belongs to another After Hours account." }, 409);
        await q("INSERT OR REPLACE INTO google (user, email, sub) VALUES (?1, ?2, ?3)", me.id, g.email, g.sub).run();
        return send({ google: g.email });
      }
      if (route === "POST /recovery") return send({ recovery: await newCode(me.id) });
      if (route === "POST /invite") {
        if (!me.admin) return send({ error: "Not allowed" }, 403);
        await q("UPDATE config SET v = lower(hex(randomblob(8))) WHERE k = 'invite'").run();
        return send({ invite: await config("invite") });
      }
      if (route === "POST /reset-link") {
        if (!me.admin) return send({ error: "Not allowed" }, 403);
        const u = isName(body.username) ? await q("SELECT id FROM users WHERE username = ?1", body.username).first() : null;
        if (!u) return send({ error: "No account with that name." }, 404);
        const c = hex(crypto.getRandomValues(new Uint8Array(16)));
        await q("INSERT OR REPLACE INTO resets (user, hash, expires) VALUES (?1, ?2, ?3)", u.id, await sha(c), now + 864e5).run();
        return send({ code: c });
      }
      if (route === "POST /logout") { await q("DELETE FROM logins WHERE hash = ?1", th).run(); return send({ ok: true }); }
      return send({ error: "Not found" }, 404);
    } catch (e) { console.error(e); return send({ error: "Server error. Try again." }, 500); }
  }
};
