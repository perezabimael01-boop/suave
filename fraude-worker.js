// Cloudflare Worker + D1 database for the "Fraude Contacten" page.
// The list of fraud users lives in a Cloudflare D1 database, so it is the same
// on every computer. Nothing is stored on the (public) website itself.
//
// One-time setup in the Cloudflare dashboard:
// 1. Storage & Databases → D1 → Create database, name: suave-fraude
// 2. Workers & Pages → Create → Worker, name: suave-fraude → paste this code → Deploy
// 3. Worker → Settings → Bindings → Add → D1 database: variable name DB, database suave-fraude
// 4. Worker → Settings → Variables and Secrets:
//      FRAUDE_KEY       (Secret) a long password you make up; you type it once on the page
//      ALLOWED_ORIGINS  (Text)   https://perezabimael01-boop.github.io
//      ANTHROPIC_API_KEY (Secret, optional) Claude API key for "AI insights" on the Agency Check page
//      ANTHROPIC_MODEL  (Text, optional) e.g. a Claude Sonnet model id; if empty the newest Sonnet is picked
//      READ_MODEL       (Text, optional) model for reading payslips/IDs; if empty the newest Haiku is picked (fast)
//      INTERCOM_TOKEN   (Secret, optional) Intercom access token (Developer Hub → your app → Authentication) with
//                       "Read and list users and companies" + "Read conversations". Used by the Agency Check page
//                       to show per customer: waiting for our reply, last reply, messages without reply, payment plan.
//      AGENCY_AUTO_HOUR_UTC (Text, optional) hour (UTC) the morning auto-read starts; default 10 = 6:00 Aruba/Curaçao
// 5. Worker → Settings → Triggers → Cron Triggers → Add: */5 * * * *   (runs the Agency Check auto-read; see below)
// The table is created automatically on the first request.
//
// Also stores the latest "Collection Agency Check" list (collection-agency.html) in
// the same database: table agency_check holds exactly ONE row. Every new upload
// deletes the old list first, so only the latest list (with its date) is kept.
// Table id_check keeps the "ID nr check" results (ID nr on the payslip; ends in 0 = suspicious).

const SCHEMA = `CREATE TABLE IF NOT EXISTS fraud (
  email      TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT '',
  phone      TEXT NOT NULL DEFAULT '',
  monthly    REAL NOT NULL DEFAULT 0,
  added_at   TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_sent  TEXT NOT NULL DEFAULT ''
)`;


// ---------- Agency Check: automatic morning read (no bookmark, no copy/paste) ----------
// Once connected (Collection Agency page → "Connect auto-read" → click the Agency Check bookmark in the admin tab that opens),
// the Suave admin login token is stored here, encrypted with FRAUDE_KEY. A Cron Trigger (Settings → Triggers → Cron: */5 * * * *)
// then reads the past due list, every user's payments and the loan tape each morning and saves it as the Agency Check list.
// The read runs in small steps (one per cron run) so it stays inside the Worker limits. Users whose past due amount did not
// change since the last read reuse their cached payment details (re-read at least once a week), so a normal morning takes ~1 run.
// Optional variables: AGENCY_AUTO_HOUR_UTC (Text, default 10 = 6:00 in Aruba/Curaçao), AGENCY_BATCH (Text, users per run, default 150).
// Keep the reading logic in step with agencyCheck() in collection-agency.html.
const SUAVE_API = "https://admin.paywithsuave.com/api/v1/admin";
const AUTO_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS agency_auto (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL DEFAULT '', token_at TEXT NOT NULL DEFAULT '', last_ok TEXT NOT NULL DEFAULT '', last_err TEXT NOT NULL DEFAULT '', last_day TEXT NOT NULL DEFAULT '', job TEXT NOT NULL DEFAULT '', lock_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS agency_cache (user_id TEXT PRIMARY KEY, pd REAL NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agency_work (user_id TEXT PRIMARY KEY, pos INTEGER NOT NULL, data TEXT NOT NULL)"
];
async function ensureAuto(env){ for (const s of AUTO_SCHEMA) await env.DB.prepare(s).run(); await env.DB.prepare("INSERT OR IGNORE INTO agency_auto (id) VALUES (1)").run(); }
async function autoRow(env){ return env.DB.prepare("SELECT * FROM agency_auto WHERE id = 1").first(); }
async function autoSet(env, f){ const ks = Object.keys(f); await env.DB.prepare(`UPDATE agency_auto SET ${ks.map((k, i) => k + " = ?" + (i + 1)).join(", ")} WHERE id = 1`).bind(...ks.map(k => f[k])).run(); }
async function tokKey(env){ const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("agency-token|" + env.FRAUDE_KEY)); return crypto.subtle.importKey("raw", h, "AES-GCM", false, ["encrypt", "decrypt"]); }
async function sealTok(env, t){ const iv = crypto.getRandomValues(new Uint8Array(12)); const c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokKey(env), new TextEncoder().encode(t))); const b = new Uint8Array(12 + c.length); b.set(iv); b.set(c, 12); let s = ""; b.forEach(x => s += String.fromCharCode(x)); return btoa(s); }
async function openTok(env, s){ if (!s) return ""; try { const b = Uint8Array.from(atob(s), c => c.charCodeAt(0)); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await tokKey(env), b.slice(12))); } catch(e){ return ""; } }
function autoStatus(r){
  if (!r) return { connected: false };
  let job = null; try { job = r.job ? JSON.parse(r.job) : null; } catch(e){}
  return { connected: !!r.token, tokenAt: r.token_at || "", lastOk: r.last_ok || "", lastErr: r.last_err || "", running: job ? { at: job.startedAt, done: job.i, n: job.list.length, phase: job.phase } : null };
}
const anum = s => +String(s == null ? 0 : s).replace(/,/g, "") || 0;
async function suaveCall(tok, path, body){
  const r = await fetch(SUAVE_API + path, { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + tok, "Origin": "https://admin.paywithsuave.com", "Referer": "https://admin.paywithsuave.com/" }, body: JSON.stringify(body || {}) });
  if (r.status === 401 || r.status === 403) throw new Error("LOGIN");
  if (!r.ok) throw new Error("Suave error " + r.status);
  return r.json();
}
// Stripe customer ID (cus_…), for the link to the customer in Stripe.
const sidOf = o => { if (!o) return ""; const c = [o.stripe_id, o.stripe_customer_id, o.customer_stripe_id, o.payslip && o.payslip.stripe_id, o.method_default && o.method_default.customer]; return c.find(x => /^cus_[A-Za-z0-9]+$/.test(String(x || ""))) || ""; };
// The slow call: one user's account + payments, reduced to a small record that does not depend on today's date.
async function autoDetail(tok, id){
  let j = null, err = null;
  for (let t = 0; t < 3 && !(j && j.data && typeof j.data === "object" && Object.keys(j.data).length); t++){
    if (t) await new Promise(r => setTimeout(r, 1500 * t));
    try { j = await suaveCall(tok, "/manage-user/detail/" + id, {}); } catch(e){ if (e.message === "LOGIN") throw e; err = e; j = null; }
  }
  if (!(j && j.data && typeof j.data === "object" && Object.keys(j.data).length)) return null;
  const dd = j.data, D = { paid: 0, tot: 0, pays: [], fails: [], done: 0, onTime: 0, paidN: 0, late30: 0, left: 0, firstDue: [], inst: 0, decl: "", declAt: "" };
  const slips = [].concat(dd.payslip || [], dd.payslip_past || []);
  D.emp = slips.some(x => x && x.company_name) ? 1 : 0;
  D.phoneStr = dd.phone_number ? String(dd.phone_code || "") + String(dd.phone_number) : "";
  D.smallClaim = dd.has_small_claim ? 1 : 0;
  D.since = String(dd.created_at || "").slice(0, 10);
  D.sid = sidOf(dd);
  if (!D.sid) try { D.sid = sidOf((await suaveCall(tok, "/manage-user/" + id, {})).data); } catch(e){ if (e.message === "LOGIN") throw e; }
  const cd = dd.method_default && dd.method_default.card;
  D.noCard = cd ? 0 : 1; D.cardYm = cd && cd.exp_year ? +cd.exp_year * 100 + +cd.exp_month : 0;
  const appr = slips.filter(x => x && /approv/i.test(x.status_name || "")).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (appr){ D.slip = String(appr.created_at || "").slice(0, 10); const sal = anum(appr.textractPayslip && (appr.textractPayslip.salary || appr.textractPayslip.salary_declared)); if (sal > 0) D.sal = Math.round(sal); }
  const d180 = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
  (dd.payment_history || []).forEach(pl => {
    if (pl.is_completed || pl.is_paid_off) D.done++;
    const ms = (pl.payment_monthly || []).filter(m => !m.is_canceled);
    D.paid += ms.filter(m => m.status === 1).length; D.tot += ms.length;
    if (!pl.is_completed && !pl.is_paid_off && !pl.is_canceled){ const nx = ms.find(m => m.status !== 1); if (nx) D.inst += anum(nx.amount); D.left += ms.filter(m => m.status !== 1).length; const f1 = ms.slice().sort((a, b) => String(a.payable_date).localeCompare(String(b.payable_date)))[0]; if (f1 && f1.status !== 1 && f1.payable_date) D.firstDue.push(String(f1.payable_date).slice(0, 10)); }
    ms.forEach(m => {
      if (m.status === 1 && m.payment_date){ D.pays.push([String(m.payment_date).slice(0, 10), anum(m.amount)]); if (m.payable_date){ const late = (new Date(m.payment_date) - new Date(m.payable_date)) / 864e5; D.paidN++; if (late <= 7) D.onTime++; if (late > 30) D.late30++; } }
      if (m.status === -1){ const ud = String(m.updated_at || "").slice(0, 10); if (ud >= d180) D.fails.push(ud); }
      if (m.status === -1 && m.decline_code && String(m.updated_at || "") >= D.declAt){ D.decl = String(m.decline_code).slice(0, 40); D.declAt = String(m.updated_at || ""); }
    });
  });
  return D;
}
async function autoTape(tok, email){
  const lt = { op: 0, ib: 0 };
  if (!email) return lt;
  try {
    const lj = await suaveCall(tok, "/subscription/list", { search: email });
    (lj.data || []).filter(x => String(x.email || "").trim().toLowerCase() === email).forEach(x => {
      const st = String(x.status || "").toLowerCase();
      if (st === "active" || st === "collection"){ lt.op += anum(x.principal_balance); lt.ib += anum(x.interest_balance); }
    });
  } catch(e){ if (e.message === "LOGIN") throw e; }
  return lt;
}
// Build the same user record the bookmark makes (date-dependent figures from today).
function autoUser(base, D, lt){
  const today = new Date().toISOString().slice(0, 10), d30 = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), d90 = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10), d180 = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
  const u = Object.assign({}, base);
  let last = "", a30 = 0, a90 = 0, lastAmt = 0; const m6 = new Set();
  const P = D ? D.pays.filter(x => x[0] && x[0] <= today) : [];
  P.forEach(([d, a]) => { if (d > last) last = d; if (d >= d30) a30 += a; if (d >= d90) a90 += a; if (d >= d180) m6.add(d.slice(0, 7)); });
  P.forEach(([d, a]) => { if (d === last) lastAmt += a; });
  const nw = new Date(), ymNow = nw.getUTCFullYear() * 100 + nw.getUTCMonth() + 1, r2 = v => Math.round(v * 100) / 100;
  if (D && D.phoneStr) u.phone = D.phoneStr;
  u.sid = D && D.sid || "";
  Object.assign(u, { op: r2(lt.op), rem: r2(lt.op + lt.ib), paid: D ? D.paid : 0, tot: D ? D.tot : 0, last, lastAmt: r2(lastAmt), a30: r2(a30), a90: r2(a90), detailFailed: D ? 0 : 1,
    sig: D ? { done: D.done, ontime: D.paidN ? Math.round(100 * D.onTime / D.paidN) / 100 : null, emp: D.emp, phone: D.phoneStr ? 1 : 0, since: D.since, cardExp: D.cardYm && D.cardYm < ymNow ? 1 : 0, noCard: D.noCard, decl: D.decl, sal: D.sal || null, slip: D.slip || "", inst: Math.round(D.inst || 0), fails90: D.fails.filter(x => x >= d90).length, late30: D.late30, left: D.left, firstMissed: D.firstDue.some(x => x < today) ? 1 : 0, m6: m6.size, smallClaim: D.smallClaim || 0 }
           : { done: 0, ontime: null, emp: 0, phone: u.phone ? 1 : 0, since: "", cardExp: 0, noCard: 0, decl: "", sal: null, slip: "", inst: 0, fails90: 0, late30: 0, left: 0, firstMissed: 0, m6: 0, smallClaim: 0 } });
  return u;
}
// Start a new read: the past due list (one call) becomes the job's user list.
async function autoStart(env, tok, why){
  const pj = await suaveCall(tok, "/past-due-by-country", {});
  const seen = new Set(), list = [];
  ((pj.data && pj.data.dataPastDue) || []).forEach(b => (b.datas || []).forEach(x => {
    const u = x.user || {}; if (!u.id || seen.has(u.id)) return; seen.add(u.id);
    list.push({ id: String(u.id), name: u.name, email: String(u.email || "").trim().toLowerCase(), cty: u.market_code, dpd: +x.diff || 0, pd: anum(x.total_past_due), notes: +x.notes_count || 0, stripe: x.stripe_subscription_ended ? 1 : 0, blocked: u.blocked ? 1 : 0, phone: u.phone_number ? String(u.phone_code || "") + String(u.phone_number) : "" });
  }));
  if (!list.length) throw new Error("Suave returned an empty past due list");
  await env.DB.prepare("DELETE FROM agency_work").run();
  const job = { startedAt: new Date().toISOString(), why, phase: "read", i: 0, list, retry: [], reused: 0 };
  await autoSet(env, { job: JSON.stringify(job), last_err: "" });
  return job;
}
// One step: read the next batch of users. Returns true when the whole list is done and saved.
async function autoStep(env, tok, job, budget){
  const BATCH = Math.max(5, Math.min(300, parseInt(env.AGENCY_BATCH) || 150)), t0 = Date.now(), WEEK = 7 * 864e5;
  const todo = job.phase === "read" ? job.list.slice(job.i, job.i + BATCH) : job.retry.slice(0, Math.max(5, Math.floor(BATCH / 4)));
  const ids = todo.map(u => u.id);
  const cached = {};
  for (let k = 0; k < ids.length; k += 50){
    const part = ids.slice(k, k + 50);
    const { results } = await env.DB.prepare(`SELECT user_id, pd, at, data FROM agency_cache WHERE user_id IN (${part.map((_, i) => "?" + (i + 1)).join(",")})`).bind(...part).all();
    (results || []).forEach(r => cached[r.user_id] = r);
  }
  let p = 0; const out = [], newCache = [], failed = [];
  async function worker(){
    while (p < todo.length && Date.now() - t0 < budget){
      const u = todo[p++], c = cached[u.id];
      const old = c ? JSON.parse(c.data) : null;
      const fresh = job.phase === "read" && old && old.sid !== undefined && Math.abs(anum(c.pd) - u.pd) < 0.01 && Date.now() - c.at < WEEK;
      const [D, lt] = await Promise.all([fresh ? Promise.resolve(old) : autoDetail(tok, u.id), autoTape(tok, u.email)]);
      if (fresh) job.reused++; else if (D) newCache.push([u.id, u.pd, Date.now(), JSON.stringify(D)]);
      if (!D && job.phase === "read") failed.push(u);
      out.push([u.id, job.list.findIndex(x => x.id === u.id), JSON.stringify(autoUser(u, D, lt))]);
    }
  }
  await Promise.all(Array.from({ length: job.phase === "read" ? 6 : 2 }, worker));
  const ins = env.DB.prepare("INSERT OR REPLACE INTO agency_work (user_id, pos, data) VALUES (?1, ?2, ?3)"), cst = env.DB.prepare("INSERT OR REPLACE INTO agency_cache (user_id, pd, at, data) VALUES (?1, ?2, ?3, ?4)");
  const stm = out.map(x => ins.bind(...x)).concat(newCache.map(x => cst.bind(...x)));
  for (let k = 0; k < stm.length; k += 50) await env.DB.batch(stm.slice(k, k + 50));
  const handled = new Set(out.map(x => x[0]));
  if (job.phase === "read"){
    job.i += todo.filter(u => handled.has(u.id)).length; job.retry.push(...failed);
    if (job.i >= job.list.length) job.phase = job.retry.length ? "retry" : "save";
  } else {
    job.retry = job.retry.filter(u => !handled.has(u.id));
    if (!job.retry.length) job.phase = "save";
  }
  if (job.phase !== "save"){ await autoSet(env, { job: JSON.stringify(job) }); return false; }
  // Save: same table and format as /agency/save, then forget the job and keep the cache to today's users only.
  const { results } = await env.DB.prepare("SELECT data FROM agency_work ORDER BY pos").all();
  const users = (results || []).map(r => cleanAgencyUser(JSON.parse(r.data)));
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM agency_check"),
    env.DB.prepare("INSERT INTO agency_check (id, read_at, saved_at, source, users, data) VALUES (1, ?1, ?2, ?3, ?4, ?5)")
      .bind(job.startedAt, now, ("read automatically from Suave (" + job.why + ", " + job.reused + " unchanged users reused)").slice(0, 200), users.length, JSON.stringify(users)),
    env.DB.prepare("DELETE FROM agency_work")
  ]);
  const keep = new Set(job.list.map(u => u.id));
  const { results: cids } = await env.DB.prepare("SELECT user_id FROM agency_cache").all();
  const drop = (cids || []).map(r => r.user_id).filter(id => !keep.has(id));
  for (let k = 0; k < drop.length; k += 50) await env.DB.batch(drop.slice(k, k + 50).map(id => env.DB.prepare("DELETE FROM agency_cache WHERE user_id = ?1").bind(id)));
  await autoSet(env, { job: "", last_ok: now, last_err: "", last_day: now.slice(0, 10) });
  return true;
}
// Called by the Cron Trigger (and by "Read now"): start the morning read if it is due, otherwise continue a running one.
async function autoTick(env, force, budget){
  await ensureSchema(env); await ensureAuto(env);
  const r = await autoRow(env);
  if (!r || !r.token) return;
  if (r.lock_at && Date.now() - r.lock_at < 270000) return;   // the previous step is still running
  const tok = await openTok(env, r.token);
  if (!tok){ await autoSet(env, { last_err: "The saved Suave login cannot be read (was FRAUDE_KEY changed?). Connect auto-read again." }); return; }
  let job = null; try { job = r.job ? JSON.parse(r.job) : null; } catch(e){}
  const hour = parseInt(env.AGENCY_AUTO_HOUR_UTC); const startHour = isFinite(hour) ? hour : 10;
  const today = new Date().toISOString().slice(0, 10), due = new Date().getUTCHours() >= startHour && r.last_day !== today;
  if (!job && !due && !force) return;
  await autoSet(env, { lock_at: Date.now() });
  try {
    if (!job) job = await autoStart(env, tok, force ? "on request" : "daily");
    await autoStep(env, tok, job, budget || 240000);
  } catch(e){
    const msg = e.message === "LOGIN" ? "Suave login expired – open the Collection Agency page and click Connect auto-read again." : String(e && e.message || e).slice(0, 300);
    await autoSet(env, e.message === "LOGIN" ? { last_err: msg, job: "", token: "" } : { last_err: msg });   // other errors: the next cron run tries again
  } finally { await autoSet(env, { lock_at: 0 }); }
}

// ---------- Admin notes: after a message is sent via Intercom, add a note to that customer in Suave admin ----------
// Uses the same saved admin login as the auto-read. Table ic_notes remembers every send (key k), so one send gives one note.
const NOTES_SCHEMA = "CREATE TABLE IF NOT EXISTS ic_notes (k TEXT PRIMARY KEY, user_id TEXT NOT NULL, at TEXT NOT NULL)";
const NOTE_WHAT = { rem: "Payment reminder", final: "Final notice", agency: "Message before hand-over to agency" };
const NOTE_TPL = { "1_29days": "1–29 days", "30_59": "30–59 days", "60plus": "60+ days" };
function cleanNote(r){
  r = r && typeof r === "object" ? r : {};
  const at = new Date(r.at || Date.now());
  return { k: String(r.k || "").slice(0, 80), id: String(r.id == null ? "" : r.id), email: r.how === "email", g: NOTE_WHAT[r.g] ? r.g : "rem",
    tpl: NOTE_TPL[r.tpl] ? r.tpl : "", days: Math.max(0, Math.round(Number(r.days) || 0)), amount: Math.max(0, Number(r.amount) || 0), at: isNaN(at) ? new Date() : at };
}
function noteText(n){
  const day = n.at.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "America/Aruba" });
  return `${NOTE_WHAT[n.g]} sent via Intercom (${n.email ? "email" : "WhatsApp"}) on ${day}${n.tpl ? ", template " + NOTE_TPL[n.tpl] : ""}. ${n.days} days late, Fl ${n.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} past due.`;
}
async function addNotes(env, rows){
  await env.DB.prepare(NOTES_SCHEMA).run();
  const r = await autoRow(env), tok = r && r.token ? await openTok(env, r.token) : "";
  if (!tok) return { done: [], error: "Suave admin is not connected – click Connect auto-read." };
  const done = []; let error = "";
  for (const n of rows){
    // Claim the key first: a second request for the same send then never writes a second note.
    const c = await env.DB.prepare("INSERT OR IGNORE INTO ic_notes (k, user_id, at) VALUES (?1, ?2, ?3)").bind(n.k, n.id, new Date().toISOString()).run();
    if (!(c.meta && c.meta.changes)){ done.push(n.k); continue; }
    let status = 0;
    try {
      const x = await fetch(SUAVE_API + "/user-notes/" + n.id, { method: "PUT", headers: { "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + tok, "Origin": "https://admin.paywithsuave.com", "Referer": "https://admin.paywithsuave.com/" },
        body: JSON.stringify({ type: n.email ? "email" : "whatsapp_sms", note: noteText(n), promise_date: null }) });
      status = x.status;
      if (x.ok){ done.push(n.k); continue; }
    } catch(e){}
    await env.DB.prepare("DELETE FROM ic_notes WHERE k = ?1").bind(n.k).run();
    error = status === 401 ? "Suave login expired – click Connect auto-read again." : status ? "Suave did not save the note (error " + status + ")." : "Suave could not be reached.";
    if (status === 401 || status === 403 || status === 429 || !status) break;
  }
  return { done, error };
}

// The Suave admin may call /payslip/read (from the "Suave → Deurwaarder" bookmark).
const ALWAYS_ALLOWED = ["https://admin.paywithsuave.com"];
function cors(origin, env){
  const allowed = (env.ALLOWED_ORIGINS || "https://perezabimael01-boop.github.io").split(",").map(s => s.trim()).filter(Boolean).concat(ALWAYS_ALLOWED);
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Fraude-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
const json = (body, status, h) => new Response(JSON.stringify(body), { status, headers: { ...h, "Content-Type": "application/json", "Cache-Control": "no-store" } });

// Constant-time compare so the key can't be guessed by timing.
function sameKey(a, b){
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function maskName(n){
  const parts = String(n || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  return parts[0] + (parts.length > 1 ? " " + parts[parts.length - 1].charAt(0).toUpperCase() + "." : "");
}
function maskEmail(e){
  const [u, d] = String(e || "").split("@");
  if (!d) return "";
  return u.slice(0, 2) + "•••@" + d;
}
function maskPhone(p){
  const d = String(p || "").replace(/\D/g, "");
  return d ? "•••• " + d.slice(-3) : "";
}
function clean(r){
  return {
    email: String(r.email || "").trim().toLowerCase().slice(0, 200),
    name: String(r.name || "").trim().slice(0, 120),
    phone: String(r.phone || "").trim().slice(0, 30),
    monthly: Math.max(0, Math.round((Number(r.monthly) || 0) * 100) / 100)
  };
}

const AGENCY_SCHEMA = `CREATE TABLE IF NOT EXISTS agency_check (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  read_at    TEXT NOT NULL,
  saved_at   TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT '',
  users      INTEGER NOT NULL DEFAULT 0,
  data       TEXT NOT NULL
)`;

// Anonymous outcome stats per update (how many late users caught up since the previous list) – no names.
const AGENCY_STATS_SCHEMA = `CREATE TABLE IF NOT EXISTS agency_stats (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    TEXT NOT NULL,
  data  TEXT NOT NULL
)`;

// "ID nr check" results from the Suave → Deurwaarder bookmark: the ID nr on each user's payslip.
// A real ID nr never ends in 0, so flag = 1 marks a suspicious user. One row per user, kept until checked again.
const IDCHECK_SCHEMA = `CREATE TABLE IF NOT EXISTS id_check (
  user_id    TEXT PRIMARY KEY,
  id_nr      TEXT NOT NULL DEFAULT '',
  flag       INTEGER NOT NULL DEFAULT 0,
  reason     TEXT NOT NULL DEFAULT '',
  src        TEXT NOT NULL DEFAULT '',
  slip_date  TEXT NOT NULL DEFAULT '',
  slip_url   TEXT NOT NULL DEFAULT '',
  checked_at TEXT NOT NULL
)`;
async function idcheckGet(env){
  const { results } = await env.DB.prepare("SELECT user_id, id_nr, flag, reason, src, slip_date, slip_url, checked_at FROM id_check").all();
  return { rows: (results || []).map(r => ({ id: r.user_id, idNr: r.id_nr, flag: !!r.flag, reason: r.reason, src: r.src, slipDate: r.slip_date, slipUrl: r.slip_url, at: r.checked_at })) };
}

let schemaReady = false;
async function ensureSchema(env){
  if (schemaReady) return;
  await env.DB.prepare(SCHEMA).run();
  await env.DB.prepare(AGENCY_SCHEMA).run();
  await env.DB.prepare(AGENCY_STATS_SCHEMA).run();
  await env.DB.prepare(IDCHECK_SCHEMA).run();
  await ensureAuto(env);
  schemaReady = true;
}

// Extra decision signals per user: a small flat object of numbers / short text (max 12 keys).
function cleanSig(g){
  if (!g || typeof g !== "object" || Array.isArray(g)) return null;
  const o = {};
  for (const k of Object.keys(g).slice(0, 30)){
    const v = g[k], key = String(k).slice(0, 20);
    if (v === null || typeof v === "number" && isFinite(v)) o[key] = v;
    else if (typeof v === "boolean") o[key] = v ? 1 : 0;
    else if (typeof v === "string") o[key] = v.slice(0, 40);
  }
  return o;
}
// Keep only the fields the Agency Check page needs, with sane types and lengths.
function cleanAgencyUser(u){
  const n = v => { const x = Number(v); return isFinite(x) ? Math.round(x * 100) / 100 : 0; };
  return {
    id: String(u.id == null ? "" : u.id).slice(0, 30), name: String(u.name || "").slice(0, 120), email: String(u.email || "").trim().toLowerCase().slice(0, 200), phone: String(u.phone || "").slice(0, 30), cty: String(u.cty || "").slice(0, 4),
    dpd: n(u.dpd), pd: n(u.pd), op: n(u.op), rem: n(u.rem), paid: n(u.paid), tot: n(u.tot), last: String(u.last || "").slice(0, 10), lastAmt: u.lastAmt == null || u.lastAmt === "" ? null : n(u.lastAmt),
    a30: n(u.a30), a90: n(u.a90), notes: n(u.notes), stripe: u.stripe ? 1 : 0, sid: /^cus_[A-Za-z0-9]{1,60}$/.test(String(u.sid || "")) ? String(u.sid) : "", blocked: u.blocked ? 1 : 0, detailFailed: u.detailFailed ? 1 : 0,
    sig: cleanSig(u.sig)
  };
}
// ---------- Claude (AI insights) ----------
// AI insights send only anonymous totals to Claude (no names, e-mails or phone numbers).
// The payslip reader below does send the payslip file itself to Claude.
let cachedModel = "";
const apiKey = env => String(env.ANTHROPIC_API_KEY || "").trim();
async function pickModel(env){
  if (env.ANTHROPIC_MODEL) return String(env.ANTHROPIC_MODEL).trim();
  if (cachedModel) return cachedModel;
  const r = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": apiKey(env), "anthropic-version": "2023-06-01" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Claude API said: " + ((j.error && j.error.message) || ("error " + r.status)) + (r.status === 401 ? " – check that the ANTHROPIC_API_KEY secret is the full key from Claude Console." : ""));
  const ids = (j.data || []).map(m => m.id);
  cachedModel = ids.find(id => /sonnet/i.test(id)) || ids[0] || "";
  if (!cachedModel) throw new Error("No Claude model available for this API key");
  return cachedModel;
}
// Reading payslips and IDs uses a fast model (Haiku) by default; set READ_MODEL to override.
let cachedReadModel = "";
async function pickReadModel(env){
  if (env.READ_MODEL) return String(env.READ_MODEL).trim();
  if (cachedReadModel) return cachedReadModel;
  try {
    const r = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": apiKey(env), "anthropic-version": "2023-06-01" } });
    const j = await r.json().catch(() => ({}));
    cachedReadModel = ((j.data || []).map(m => m.id).find(id => /haiku/i.test(id))) || "";
  } catch(e){}
  return cachedReadModel || pickModel(env);
}
async function aiInsights(env, summary){
  const model = await pickModel(env);
  const system = "You are a senior credit-collections analyst for Suave, a buy-now-pay-later lender in Aruba, Curaçao and Sint Maarten (amounts in Fl). " +
    "You get anonymous totals from the Collection Agency Check tool, which decides per late customer whether to keep collecting internally or hand over to a collection agency (Fl 250 per case). " +
    "Write 4 to 7 short, concrete findings and recommendations for the collections team, most important first. Use only the numbers provided, never invent numbers. " +
    "Point out risks, patterns, where the assumptions may be off, and what to do this week. Plain English, one finding per line starting with '- ', at most 40 words each, no headings.";
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey(env), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 8000, system, messages: [{ role: "user", content: "Data (JSON):\n" + JSON.stringify(summary).slice(0, 60000) }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ("Claude error " + r.status));
  const text = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("\n").trim();
  if (!text) throw new Error("Claude returned no text (stop reason: " + (j.stop_reason || "unknown") + ")");
  return { text, model, stop: j.stop_reason };
}

// ---------- Payslip reader (Deurwaarder bookmark) ----------
// Downloads the user's latest payslip from Suave's S3 bucket and asks Claude to read
// the employee name, ID number, workplace and home address from it.
// Only links to the suave-payslip bucket are accepted.
function toB64(bytes){
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function readPayslip(env, link){
  let u;
  try { u = new URL(link); } catch(e){ throw new Error("Bad payslip link"); }
  if (u.protocol !== "https:" || u.hostname !== "suave-payslip.s3.amazonaws.com") throw new Error("Only Suave payslip links are allowed");
  const r = await fetch(u.toString());
  if (!r.ok) throw new Error("Could not download the payslip (" + r.status + ")");
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > 25e6) throw new Error("Payslip file is too large");
  const head = String.fromCharCode(...bytes.slice(0, 4));
  const b64 = toB64(bytes);
  let block;
  if (head === "%PDF") block = { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } };
  else if (bytes[0] === 0xFF && bytes[1] === 0xD8) block = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } };
  else if (bytes[0] === 0x89 && head.slice(1) === "PNG") block = { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } };
  else if (head === "RIFF") block = { type: "image", source: { type: "base64", media_type: "image/webp", data: b64 } };
  else throw new Error("The payslip is not a PDF or an image");
  const model = await pickReadModel(env);
  const system = "You read payslips (Aruba, Curaçao, Sint Maarten, Bonaire) for Suave's collections team. " +
    "Return ONLY a JSON object, no other text, with these string keys: " +
    "name (the employee's full name exactly as printed), " +
    "id_number (the employee's ID / cedula / persoonsnummer / ID number as printed; not the employee number unless that is the only ID), " +
    "workplace (the employer / company name), " +
    "address (the EMPLOYEE's home address as printed, on one line; never the employer's address; empty string if the employee's address is not on the payslip). " +
    "Use an empty string for anything that is not clearly visible. Never guess.";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey(env), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 1000, system, messages: [{ role: "user", content: [block, { type: "text", text: "Read this payslip and return the JSON." }] }] })
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 429 || res.status === 529){ const e = new Error("busy"); e.busy = true; throw e; }
  if (!res.ok) throw new Error((j.error && j.error.message) || ("Claude error " + res.status));
  const text = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
  const m = text.match(/\{[\s\S]*\}/);
  let p = {};
  try { p = JSON.parse(m ? m[0] : "{}"); } catch(e){ throw new Error("Could not understand Claude's answer"); }
  const s = v => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 300);
  return { payslip: { name: s(p.name), id_number: s(p.id_number), workplace: s(p.workplace), address: s(p.address) }, model };
}

// ---------- ID reader (Deurwaarder bookmark) ----------
// The bookmark sends the user's "Account overview" PDF from the admin (it ends with a photo
// of the customer's ID document). Claude reads the name and ID number on that ID document.
async function readIdDoc(env, b64, images){
  const blocks = [];
  if (Array.isArray(images) && images.length){
    // Fast path: the bookmark sends only the ID photo(s), cut out of the PDF and made smaller.
    for (const im of images.slice(0, 4)){
      const m = String(im || "").match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
      if (m) blocks.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
    }
  }
  if (!blocks.length){
    b64 = String(b64 || "").replace(/^data:[^,]*,/, "");
    if (!b64) throw new Error("No document sent");
    const head = atob(b64.slice(0, 8));
    if (!head.startsWith("%PDF")) throw new Error("The account overview is not a PDF");
    blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } });
  }
  const system = "You help Suave's collections team (a licensed lender) verify that a customer's ID document matches their account. " +
    "You get photos of the customer's own ID document (front/back) or their account overview PDF that contains those photos. " +
    "The ID can be a cedula / ID card (identiteitskaart), passport or driver's license from Aruba, Curaçao, Sint Maarten, Bonaire or elsewhere. " +
    "Return ONLY a JSON object, no other text, with these string keys: " +
    "id_name (the holder's full name exactly as printed ON THE ID DOCUMENT: given names and surname(s); on Dutch-Caribbean ID cards combine the given-names field and the surname field; the machine-readable zone at the bottom also contains SURNAME<<GIVEN<NAMES), " +
    "id_number (the personal number / persoonsnummer / ID number as printed), " +
    "document_type (e.g. ID card, passport, driver's license). " +
    "Use empty strings only if there is really no ID document or it is unreadable. Never guess.";
  // Fast model first; if it returns no name, try the stronger model once.
  const models = [await pickReadModel(env)];
  const strong = await pickModel(env).catch(() => "");
  if (strong && strong !== models[0]) models.push(strong);
  const s = v => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 200);
  let last = { name: "", number: "", type: "" }, used = models[0];
  for (const model of models){
    used = model;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey(env), "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 600, system, messages: [{ role: "user", content: [
        ...blocks,
        { type: "text", text: "Read the holder's name, number and document type from this ID document and return the JSON." }
      ] }] })
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 429 || res.status === 529){ const e = new Error("busy"); e.busy = true; throw e; }
    if (!res.ok) throw new Error((j.error && j.error.message) || ("Claude error " + res.status));
    const text = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
    const m = text.match(/\{[\s\S]*\}/);
    let p = {};
    try { p = JSON.parse(m ? m[0] : "{}"); } catch(e){ p = {}; }
    last = { name: s(p.id_name), number: s(p.id_number), type: s(p.document_type) };
    if (last.name) break;
  }
  return { id: last, model: used };
}

async function agencyStats(env){
  const { results } = await env.DB.prepare("SELECT at, data FROM agency_stats ORDER BY id DESC LIMIT 24").all();
  return (results || []).map(r => { try { return { at: r.at, ...JSON.parse(r.data) }; } catch(e){ return null; } }).filter(Boolean);
}
async function agencyGet(env){
  const r = await env.DB.prepare("SELECT read_at, saved_at, source, users, data FROM agency_check WHERE id = 1").first();
  if (!r) return { empty: true };
  let users = []; try { users = JSON.parse(r.data); } catch(e){}
  return { meta: { at: r.read_at, savedAt: r.saved_at, source: r.source, n: r.users }, users, stats: await agencyStats(env) };
}

async function list(env){
  const { results } = await env.DB.prepare("SELECT email, name, phone, monthly, added_at, updated_at, last_sent FROM fraud ORDER BY name COLLATE NOCASE, email").all();
  return results || [];
}

function upsertStmt(env, r, now){
  // Empty fields in the request never wipe out what is already stored.
  return env.DB.prepare(`INSERT INTO fraud (email, name, phone, monthly, added_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
    ON CONFLICT(email) DO UPDATE SET
      name    = CASE WHEN excluded.name  <> '' THEN excluded.name  ELSE fraud.name  END,
      phone   = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE fraud.phone END,
      monthly = CASE WHEN ?6 THEN excluded.monthly ELSE fraud.monthly END,
      updated_at = excluded.updated_at`).bind(r.email, r.name, r.phone, r.monthly, now, r._setMonthly ? 1 : 0);
}

// ---------- Intercom (read-only) for the Collection Agency Check ----------
// Customers are matched on the Intercom contact's external_id (= Suave user id), and on e-mail as a fallback.
const IC_API = "https://api.intercom.io";
const icToken = env => String(env.INTERCOM_TOKEN || "").trim();
async function icCall(env, path, body){
  const r = await fetch(IC_API + path, { method: body ? "POST" : "GET", headers: { "Authorization": "Bearer " + icToken(env), "Accept": "application/json", "Content-Type": "application/json", "Intercom-Version": "2.11" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Intercom " + r.status + ": " + ((j.errors && j.errors[0] && j.errors[0].message) || j.message || "error"));
  return j;
}
const icChunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const icText = h => String(h || "").replace(/<br\s*\/?>|<\/p>/gi, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
async function icSearchAll(env, path, query, max){
  const out = []; let after = null;
  for (let p = 0; p < max; p++){
    const j = await icCall(env, path, { query, pagination: Object.assign({ per_page: 150 }, after ? { starting_after: after } : {}) });
    out.push(...(j.data || j.conversations || []));
    after = j.pages && j.pages.next && j.pages.next.starting_after; if (!after) break;
  }
  return out;
}
// users: [{id, email}] (max 100). Returns { users: { [id]: summary } } – only users found in Intercom.
async function icLookup(env, users){
  const ids = [...new Set(users.map(u => String(u.id || "").trim()).filter(Boolean))].slice(0, 100);
  const emails = [...new Set(users.map(u => String(u.email || "").trim().toLowerCase()).filter(e => /^\S+@\S+\.\S+$/.test(e)))].slice(0, 100);
  const byEmail = {}; users.forEach(u => { const e = String(u.email || "").trim().toLowerCase(); if (e) byEmail[e] = String(u.id); });
  const filters = icChunks(ids, 15).map(v => ({ field: "external_id", operator: "IN", value: v }))
    .concat(icChunks(emails, 15).map(v => ({ field: "email", operator: "IN", value: v }))).slice(0, 15);
  if (!filters.length) return { users: {} };
  const contacts = await icSearchAll(env, "/contacts/search", { operator: "OR", value: filters }, 3);
  const owner = {};   // contact id -> suave user id
  const out = {};
  const sec = t => t ? new Date(t * 1000).toISOString() : null;
  contacts.forEach(c => {
    const uid = ids.includes(String(c.external_id || "")) ? String(c.external_id) : byEmail[String(c.email || "").toLowerCase()];
    if (!uid) return; owner[c.id] = uid;
    const a = c.custom_attributes || {}, o = out[uid] || (out[uid] = { cids: [], conv: [] });
    o.cids.push(c.id);
    if (!o.main || (String(c.external_id || "") === uid && c.role === "user")) o.main = c.id;
    const later = (x, y) => (!x || (y && y > x)) ? y : x;
    o.lastReplied = later(o.lastReplied, sec(c.last_replied_at));
    o.lastContacted = later(o.lastContacted, sec(c.last_contacted_at));
    if (a.suave_has_active_payment_plan != null) o.plan = !!a.suave_has_active_payment_plan;
    if (a.suave_has_valid_payment_method != null) o.card = !!a.suave_has_valid_payment_method;
    if (a.suave_days_past_due != null) o.dpd = Number(a.suave_days_past_due);
    if (a.suave_amount_due != null) o.due = Number(a.suave_amount_due);
    if (a.suave_synced_at) o.synced = sec(a.suave_synced_at);
    if (a.stripe_last_charge_at){ const t = sec(a.stripe_last_charge_at); if (!o.charge || t > o.charge.at) o.charge = { at: t, amt: Number(a.stripe_last_charge_amount || 0) }; }
    if (c.has_hard_bounced) o.bounced = true;
    if (c.unsubscribed_from_emails) o.unsub = true;
    if (c.phone && !o.phone) o.phone = c.phone;
  });
  const cids = Object.keys(owner);
  if (cids.length){
    const since = Math.floor(Date.now() / 1000) - 60 * 86400;
    const groups = icChunks(icChunks(cids, 15), 14);   // ≤14 IN-filters of ≤15 contacts per search
    for (const g of groups){
      const convs = await icSearchAll(env, "/conversations/search", { operator: "AND", value: [
        { field: "updated_at", operator: ">", value: since },
        { operator: "OR", value: g.map(v => ({ field: "contact_ids", operator: "IN", value: v })) } ] }, 2);
      convs.forEach(cv => {
        const cid = ((cv.contacts && cv.contacts.contacts) || []).map(x => x.id).find(x => owner[x]); if (!cid) return;
        const st = cv.statistics || {}, src = cv.source || {}, by = src.author && src.author.type;
        const lastIn = st.last_contact_reply_at || null, lastOut = Math.max(st.last_admin_reply_at || 0, (by === "admin" || by === "bot") ? cv.created_at : 0) || null;
        out[owner[cid]].conv.push({ id: String(cv.id), at: sec(cv.updated_at), created: sec(cv.created_at), open: cv.state === "open", state: cv.state,
          byUs: by === "admin" || by === "bot", ch: src.type || "", subj: icText(src.subject).slice(0, 80), text: icText(src.body).slice(0, 160),
          lastIn: sec(lastIn), lastOut: sec(lastOut), waiting: cv.state !== "closed" && !!lastIn && lastIn > (st.last_admin_reply_at || 0) ? sec(cv.waiting_since || lastIn) : null,
          admin: cv.admin_assignee_id || null, fin: !!cv.ai_agent_participated });
      });
    }
  }
  Object.values(out).forEach(o => { o.conv.sort((a, b) => String(b.at).localeCompare(String(a.at))); o.conv = o.conv.slice(0, 12); });
  return { users: out };
}
// Daily snapshot (no token needed on the worker): one row, JSON { checked: [user ids], users: { id: summary }, msgs: { conversationId: [parts] } }.
async function icSnapshot(env){
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS intercom_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL, data TEXT NOT NULL)").run();
  const r = await env.DB.prepare("SELECT at, data FROM intercom_snapshot WHERE id = 1").first();
  if (!r) return null;
  let d = {}; try { d = JSON.parse(r.data) || {}; } catch(e){}
  return { at: r.at, d };
}
// The last messages of one conversation (for Call mode).
async function icConversation(env, id){
  if (!/^\d+$/.test(String(id))) throw new Error("Bad conversation id");
  const c = await icCall(env, "/conversations/" + id + "?display_as=plaintext");
  const parts = ((c.conversation_parts && c.conversation_parts.conversation_parts) || [])
    .filter(p => p.body)
    .map(p => { const t = p.author && p.author.type; return { at: new Date(p.created_at * 1000).toISOString(), who: t === "user" || t === "lead" ? "customer" : t === "bot" ? "Fin" : (p.author && p.author.name) || "Suave", note: p.part_type === "note", text: icText(p.body).slice(0, 500) }; })
    .filter(p => p.text);
  const src = c.source || {}, first = { at: new Date(c.created_at * 1000).toISOString(), who: src.author && (src.author.type === "user" || src.author.type === "lead") ? "customer" : (src.author && src.author.name) || "Suave", note: false, text: icText(src.body).slice(0, 500) };
  return { id: String(c.id), state: c.state, parts: [first].concat(parts).slice(-10) };
}

export default {
  async scheduled(event, env, ctx){ ctx.waitUntil(autoTick(env, false, 240000)); },
  async fetch(request, env, ctx){
    const origin = request.headers.get("Origin") || "";
    const h = cors(origin, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/"){
      return json({ status: "Fraude worker is running.", database: !!env.DB, key: !!env.FRAUDE_KEY, claudeKey: apiKey(env) ? "set (" + apiKey(env).length + " chars, starts " + apiKey(env).slice(0, 7) + ")" : "missing", intercom: icToken(env) ? "set" : "missing", allowedOrigins: env.ALLOWED_ORIGINS || "(default)" }, 200, { "Access-Control-Allow-Origin": "*" });
    }
    if (h["Access-Control-Allow-Origin"] === "null") return json({ error: "Website not allowed: " + (origin || "(unknown)") }, 403, h);
    if (!env.DB || !env.FRAUDE_KEY) return json({ error: "Worker niet ingesteld: D1-binding DB en secret FRAUDE_KEY zijn nodig." }, 500, h);

    // The masked public view was removed: every page now needs the login (login-gate.js).
    if (!sameKey(request.headers.get("X-Fraude-Key"), env.FRAUDE_KEY)) return json({ error: "Verkeerd wachtwoord." }, 401, h);

    try {
      await ensureSchema(env);
      const now = new Date().toISOString();

      if (request.method === "GET" && url.pathname === "/auth"){
        return json({ ok: true }, 200, h);   // used by login-gate.js to check the password
      }
      if (request.method === "GET" && url.pathname === "/contacts"){
        return json({ rows: await list(env) }, 200, h);
      }
      if (request.method === "GET" && url.pathname === "/agency"){
        return json({ ...(await agencyGet(env)), auto: autoStatus(await autoRow(env)) }, 200, h);
      }
      if (request.method === "GET" && url.pathname === "/agency/auto"){
        return json({ auto: autoStatus(await autoRow(env)) }, 200, h);
      }
      if (request.method === "GET" && url.pathname === "/idcheck"){
        return json(await idcheckGet(env), 200, h);
      }
      if (request.method !== "POST") return json({ error: "Not found" }, 404, h);
      const maxLen = url.pathname === "/id/read" ? 30000000 : url.pathname === "/agency/save" ? 3000000 : 500000;
      if (Number(request.headers.get("Content-Length") || 0) > maxLen) return json({ error: "Te groot" }, 413, h);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "Bad request" }, 400, h);

      if (url.pathname === "/contacts/save"){
        // Add or update one contact. Edit mode sends replace:true to allow clearing fields.
        const r = clean(body);
        if (!EMAIL.test(r.email)) return json({ error: "Ongeldig e-mailadres" }, 400, h);
        if (body.replace){
          await env.DB.prepare(`INSERT INTO fraud (email, name, phone, monthly, added_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
            ON CONFLICT(email) DO UPDATE SET name = excluded.name, phone = excluded.phone, monthly = excluded.monthly, updated_at = excluded.updated_at`)
            .bind(r.email, r.name, r.phone, r.monthly, now).run();
        } else {
          r._setMonthly = body.monthly !== undefined && body.monthly !== "" && body.monthly !== null;
          await upsertStmt(env, r, now).run();
        }
        return json({ ok: true, rows: await list(env) }, 200, h);
      }
      if (url.pathname === "/agency/auto/token"){
        // Connect auto-read: the Suave admin login token, sent by the page after the Agency Check bookmark passed it over.
        const tok = String(body.token || "").trim();
        if (!/^[A-Za-z0-9|._\-]{20,400}$/.test(tok)) return json({ error: "That does not look like a Suave login token." }, 400, h);
        try { await suaveCall(tok, "/past-due-by-country", {}); } catch(e){ return json({ error: e.message === "LOGIN" ? "Suave did not accept this login – log in to admin again and retry." : "Suave could not be reached from Cloudflare: " + e.message }, 400, h); }
        await autoSet(env, { token: await sealTok(env, tok), token_at: now, last_err: "", job: "", lock_at: 0 });
        ctx.waitUntil(autoTick(env, true, 20000));   // first read starts now; the cron finishes it
        return json({ ok: true, auto: autoStatus(await autoRow(env)) }, 200, h);
      }
      if (url.pathname === "/agency/auto/run"){
        const r = await autoRow(env);
        if (!r || !r.token) return json({ error: "Auto-read is not connected." }, 400, h);
        ctx.waitUntil(autoTick(env, true, 20000));
        return json({ ok: true, auto: autoStatus(r) }, 200, h);
      }
      if (url.pathname === "/agency/auto/disconnect"){
        await autoSet(env, { token: "", job: "", lock_at: 0, last_err: "" });
        await env.DB.prepare("DELETE FROM agency_work").run();
        return json({ ok: true, auto: autoStatus(await autoRow(env)) }, 200, h);
      }
      if (url.pathname === "/agency/notes"){
        // Messages sent via Intercom: one admin note per customer (max 15 per call; the page sends the rest after that).
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 15).map(cleanNote).filter(n => n.k && /^\d{1,12}$/.test(n.id));
        if (!rows.length) return json({ error: "No valid notes" }, 400, h);
        return json({ ok: true, ...(await addNotes(env, rows)) }, 200, h);
      }
      if (url.pathname === "/agency/save"){
        // Replace the saved Agency Check list: the old one is deleted, the new one stored.
        const users = (Array.isArray(body.users) ? body.users : []).slice(0, 5000).map(cleanAgencyUser);
        if (!users.length) return json({ error: "Lege lijst" }, 400, h);
        const m = body.meta || {};
        const readAt = (d => isNaN(d) ? now : d.toISOString())(new Date(m.at || now));
        const st = body.stats && typeof body.stats === "object" ? JSON.stringify(body.stats) : "";
        const extra = st && st.length < 20000 ? [
          env.DB.prepare("INSERT INTO agency_stats (at, data) VALUES (?1, ?2)").bind(now, st),
          env.DB.prepare("DELETE FROM agency_stats WHERE id NOT IN (SELECT id FROM agency_stats ORDER BY id DESC LIMIT 24)")
        ] : [];
        await env.DB.batch([
          ...extra,
          env.DB.prepare("DELETE FROM agency_check"),
          env.DB.prepare("INSERT INTO agency_check (id, read_at, saved_at, source, users, data) VALUES (1, ?1, ?2, ?3, ?4, ?5)")
            .bind(readAt, now, String(m.source || "").slice(0, 200), users.length, JSON.stringify(users))
        ]);
        return json({ ok: true, ...(await agencyGet(env)) }, 200, h);
      }
      if (url.pathname === "/idcheck/save"){
        // Add/replace ID nr check results (one row per user).
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 2000)
          .map(r => ({ id: String(r.id == null ? "" : r.id).replace(/\D/g, "").slice(0, 20), idNr: String(r.idNr || "").slice(0, 20), flag: r.flag ? 1 : 0,
            reason: String(r.reason || "").slice(0, 120), src: String(r.src || "").slice(0, 60), slipDate: String(r.slipDate || "").slice(0, 10),
            slipUrl: /^https:\/\/suave-payslip\.s3\.amazonaws\.com\//.test(String(r.slipUrl || "")) ? String(r.slipUrl).slice(0, 500) : "" }))
          .filter(r => r.id);
        if (rows.length){
          const st = env.DB.prepare(`INSERT INTO id_check (user_id, id_nr, flag, reason, src, slip_date, slip_url, checked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(user_id) DO UPDATE SET id_nr = excluded.id_nr, flag = excluded.flag, reason = excluded.reason, src = excluded.src,
              slip_date = excluded.slip_date, slip_url = excluded.slip_url, checked_at = excluded.checked_at`);
          for (let i = 0; i < rows.length; i += 50)
            await env.DB.batch(rows.slice(i, i + 50).map(r => st.bind(r.id, r.idNr, r.flag, r.reason, r.src, r.slipDate, r.slipUrl, now)));
        }
        return json({ ok: true, saved: rows.length }, 200, h);
      }
      if (url.pathname === "/agency/ai"){
        if (!apiKey(env)) return json({ error: "No Claude API key yet: add the secret ANTHROPIC_API_KEY to this worker in Cloudflare." }, 400, h);
        try { return json({ ok: true, ...(await aiInsights(env, body.summary || {})), at: now }, 200, h); }
        catch (e){ return json({ error: String(e && e.message || e) }, 502, h); }
      }
      if (url.pathname === "/agency/intercom" || url.pathname === "/agency/intercom/conv"){
        if (!icToken(env)){
          // No token: serve the daily snapshot (written to table intercom_snapshot by the scheduled Intercom match).
          const snap = await icSnapshot(env);
          if (!snap) return json({ error: "NO_TOKEN", message: "No Intercom data yet: the daily Intercom match has not run." }, 400, h);
          if (url.pathname === "/agency/intercom"){
            const ids = (Array.isArray(body.users) ? body.users : []).map(u => String(u.id || ""));
            const all = snap.d.users || {}, checked = new Set(snap.d.checked || Object.keys(all)), users = {};
            ids.forEach(id => { if (all[id]) users[id] = all[id]; });
            return json({ ok: true, snapshot: true, at: snap.at, users, checked: ids.filter(id => checked.has(id)) }, 200, h);
          }
          const parts = snap.d.msgs && snap.d.msgs[String(body.id)];
          if (parts) return json({ ok: true, id: String(body.id), parts }, 200, h);
          return json({ error: "only the newest messages of open conversations are saved – use Open conversation" }, 404, h);
        }
        try {
          if (url.pathname === "/agency/intercom") return json({ ok: true, at: now, ...(await icLookup(env, Array.isArray(body.users) ? body.users : [])) }, 200, h);
          return json({ ok: true, ...(await icConversation(env, body.id)) }, 200, h);
        } catch (e){ return json({ error: String(e && e.message || e) }, 502, h); }
      }
      if (url.pathname === "/payslip/read"){
        if (!apiKey(env)) return json({ error: "No Claude API key yet: add the secret ANTHROPIC_API_KEY to this worker in Cloudflare." }, 400, h);
        try { return json({ ok: true, ...(await readPayslip(env, String(body.url || ""))) }, 200, h); }
        catch (e){ return json({ error: String(e && e.message || e) }, e && e.busy ? 429 : 502, h); }
      }
      if (url.pathname === "/id/read"){
        if (!apiKey(env)) return json({ error: "No Claude API key yet: add the secret ANTHROPIC_API_KEY to this worker in Cloudflare." }, 400, h);
        try { return json({ ok: true, ...(await readIdDoc(env, body.pdf, body.images)) }, 200, h); }
        catch (e){ return json({ error: String(e && e.message || e) }, e && e.busy ? 429 : 502, h); }
      }
      if (url.pathname === "/agency/delete"){
        await env.DB.prepare("DELETE FROM agency_check").run();
        await env.DB.prepare("DELETE FROM agency_stats").run();
        return json({ ok: true, empty: true }, 200, h);
      }
      if (url.pathname === "/contacts/delete"){
        const email = String(body.email || "").trim().toLowerCase();
        await env.DB.prepare("DELETE FROM fraud WHERE email = ?1").bind(email).run();
        return json({ ok: true, rows: await list(env) }, 200, h);
      }
      if (url.pathname === "/contacts/mark-sent"){
        const emails = (Array.isArray(body.emails) ? body.emails : []).map(e => String(e).trim().toLowerCase()).slice(0, 500);
        if (emails.length) await env.DB.batch(emails.map(e => env.DB.prepare("UPDATE fraud SET last_sent = ?1 WHERE email = ?2").bind(now, e)));
        return json({ ok: true, rows: await list(env) }, 200, h);
      }
      if (url.pathname === "/contacts/import"){
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 2000).map(x => {
          const r = clean({ ...x, monthly: x.monthly != null ? x.monthly : x.amount });
          r._setMonthly = r.monthly > 0;
          return r;
        }).filter(r => EMAIL.test(r.email));
        for (let i = 0; i < rows.length; i += 50) await env.DB.batch(rows.slice(i, i + 50).map(r => upsertStmt(env, r, now)));
        return json({ ok: true, imported: rows.length, rows: await list(env) }, 200, h);
      }
      return json({ error: "Not found" }, 404, h);
    } catch (err){
      console.error(err);
      return json({ error: "Databasefout: " + String(err && err.message || err) }, 500, h);
    }
  }
};
