// Cloudflare Worker + D1 database for the private "After Hours" page (hours.html).
// One owner, one password. The password never reaches this Worker: the browser turns it into
// a key (PBKDF2, 600,000 rounds) and only a hash of that key is stored.
//
// Worker name: suave-hours.  Bindings: DB (D1 database suave-hours),
//   ALLOWED_ORIGINS (Text), SETUP_HASH (Text: SHA-256 of the one-time setup code).
// Forgot the password? Run in D1:  DELETE FROM owner; DELETE FROM sessions;  then set up again with a
// new SETUP_HASH. The hours themselves live in table days and are kept.
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL, hash TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}')",
  "CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS attempts (ip TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS days (date TEXT PRIMARY KEY, ot INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '')"
];
const SESSION_MS = 30 * 864e5, WINDOW_MS = 15 * 6e4, MAX_TRIES = 8;
let ready = false;

const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const isHex = (s, n) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);
const isDate = s => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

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
      const owner = await q("SELECT * FROM owner WHERE id = 1").first();
      const session = async () => {
        const t = hex(crypto.getRandomValues(new Uint8Array(32)));
        await q("DELETE FROM sessions WHERE expires < ?1", now).run();
        await q("INSERT INTO sessions (hash, expires) VALUES (?1, ?2)", await sha(t), now + SESSION_MS).run();
        return t;
      };
      // Counts the try first, so many tries at once cannot slip past the limit.
      const ip = await sha("ip|" + (req.headers.get("CF-Connecting-IP") || ""));
      const tooMany = async () => {
        await q("DELETE FROM attempts WHERE at < ?1", now - WINDOW_MS).run();
        await q("INSERT INTO attempts (ip, at) VALUES (?1, ?2)", ip, now).run();
        return (await q("SELECT COUNT(*) AS n FROM attempts WHERE ip = ?1", ip).first()).n > MAX_TRIES;
      };
      const clearTries = () => q("DELETE FROM attempts WHERE ip = ?1", ip).run();
      const slow = () => send({ error: "Too many tries. Wait 15 minutes and try again." }, 429);

      if (route === "GET /status") return send({ setup: !owner, salt: owner ? owner.salt : null });

      if (route === "POST /setup") {
        if (owner) return send({ error: "Already set up. Log in instead." }, 409);
        if (await tooMany()) return slow();
        if (!env.SETUP_HASH || await sha(String(body.code || "").trim()) !== env.SETUP_HASH) return send({ error: "That setup code is not right." }, 401);
        if (!isHex(body.salt, 32) || !isHex(body.key, 64)) return send({ error: "Bad request" }, 400);
        const r = await q("INSERT OR IGNORE INTO owner (id, salt, hash) VALUES (1, ?1, ?2)", body.salt, await sha(body.key)).run();
        if (!r.meta.changes) return send({ error: "Already set up. Log in instead." }, 409);
        await clearTries();
        return send({ token: await session() });
      }
      if (route === "POST /login") {
        if (!owner) return send({ error: "Not set up yet" }, 409);
        if (await tooMany()) return slow();
        if (!isHex(body.key, 64) || await sha(body.key) !== owner.hash) return send({ error: "Wrong password." }, 401);
        await clearTries();
        return send({ token: await session() });
      }

      // Everything below needs a valid login.
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
      const th = isHex(token, 64) ? await sha(token) : "";
      if (!owner || !th || !await q("SELECT 1 AS ok FROM sessions WHERE hash = ?1 AND expires > ?2", th, now).first()) return send({ error: "Please log in." }, 401);

      if (route === "GET /data") {
        const { results } = await q("SELECT date, ot, off, note FROM days ORDER BY date").all();
        return send({ settings: JSON.parse(owner.settings), days: results });
      }
      if (route === "PUT /day") {
        const ot = body.ot, off = body.off ? 1 : 0, note = String(body.note || "").trim().slice(0, 200);
        if (!isDate(body.date) || !Number.isInteger(ot) || ot < 0 || ot > 1440) return send({ error: "Check the day and the hours." }, 400);
        if (!ot && !off && !note) await q("DELETE FROM days WHERE date = ?1", body.date).run();
        else await q("INSERT INTO days (date, ot, off, note) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(date) DO UPDATE SET ot = ?2, off = ?3, note = ?4", body.date, ot, off, note).run();
        return send({ ok: true });
      }
      if (route === "PUT /settings") {
        const s = body.settings;
        if (!s || typeof s !== "object" || !Array.isArray(s.schedules)) return send({ error: "Bad request" }, 400);
        await q("UPDATE owner SET settings = ?1 WHERE id = 1", JSON.stringify({ name: String(s.name || "").slice(0, 80), schedules: s.schedules.slice(0, 60) })).run();
        return send({ ok: true });
      }
      if (route === "POST /password") {
        if (await tooMany()) return slow();
        if (!isHex(body.oldKey, 64) || await sha(body.oldKey) !== owner.hash) return send({ error: "Your current password is not right." }, 403);
        if (!isHex(body.salt, 32) || !isHex(body.key, 64)) return send({ error: "Bad request" }, 400);
        await q("UPDATE owner SET salt = ?1, hash = ?2 WHERE id = 1", body.salt, await sha(body.key)).run();
        await q("DELETE FROM sessions").run();
        await clearTries();
        return send({ token: await session() });
      }
      if (route === "POST /logout") { await q("DELETE FROM sessions WHERE hash = ?1", th).run(); return send({ ok: true }); }
      return send({ error: "Not found" }, 404);
    } catch (e) { console.error(e); return send({ error: "Server error. Try again." }, 500); }
  }
};
