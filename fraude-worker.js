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
// Optional variables: AGENCY_AUTO_HOUR_UTC (Text, default 10 = 6:00 in Aruba/Curaçao).
// Keep the reading logic in step with agencyCheck() in collection-agency.html.
const SUAVE_API = "https://admin.paywithsuave.com/api/v1/admin";
const AUTO_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS agency_auto (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL DEFAULT '', token_at TEXT NOT NULL DEFAULT '', last_ok TEXT NOT NULL DEFAULT '', last_err TEXT NOT NULL DEFAULT '', last_day TEXT NOT NULL DEFAULT '', job TEXT NOT NULL DEFAULT '', lock_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS agency_cache (user_id TEXT PRIMARY KEY, pd REAL NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agency_work (user_id TEXT PRIMARY KEY, pos INTEGER NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agency_todo (user_id TEXT PRIMARY KEY, pos INTEGER NOT NULL, prio INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, base TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0)"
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
  return { connected: !!r.token, tokenAt: r.token_at || "", lastOk: r.last_ok || "", lastErr: r.last_err || "", running: job && job.deadline ? { at: job.startedAt, done: r.done_n || 0, n: job.n, deadline: job.deadline } : null };
}
async function autoStat(env){
  const r = await autoRow(env);
  if (r && r.job){ const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM agency_todo WHERE done = 1").first(); r.done_n = c ? c.c : 0; }
  return autoStatus(r);
}
// ---------- Procesdossier (procesdossier.html): contracts, invoices of sale and statement of ONE customer, read with the login of the auto-read. Read only; nothing is stored. ----------
//   GET /dossier/info?uid=1            name, birth date, address and the contracts (id + status)
//   GET /dossier/zip?uid=1&ids=5,6,7   ZIP with contracts and invoices of sale (max 5 at a time)
//   GET /dossier/statement?uid=1       customer statement (PDF)
async function dossier(env, url, h, json){
  const uid = url.searchParams.get("uid") || "", part = url.pathname.slice(9);
  if (!/^\d{1,9}$/.test(uid)) return json({ error: "Unknown customer." }, 400, h);
  await ensureAuto(env); const a = await autoRow(env), tok = a && a.token ? await openTok(env, a.token) : "";
  if (!tok) return json({ error: "LOGIN" }, 409, h);
  const H = { "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + tok, "Origin": "https://admin.paywithsuave.com", "Referer": "https://admin.paywithsuave.com/" };
  const call = async (path, body) => { for (let k = 0; ; k++){ const r = await fetch(SUAVE_API + path, { method: "POST", headers: H, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(45000) }); if (r.status === 401 || r.status === 403) throw new Error("LOGIN"); if (r.status >= 500 && k < 2){ await new Promise(q => setTimeout(q, 1200 * (k + 1))); continue; } if (!r.ok) throw new Error("Suave error " + r.status); return r; } };
  const file = (r, type) => new Response(r.body, { status: 200, headers: { ...h, "Content-Type": type, "Cache-Control": "no-store" } });
  try {
    if (part === "info"){
      const M = (await (await call("/manage-user/" + uid)).json()).data || {}, u = M.user || {}; let c = {}; try { c = (await (await call("/manage-user/deurwaarder/" + uid + "/client-data")).json()).data.client || {}; } catch(e){ if (e.message === "LOGIN") throw e; }
      const subs = ((await (await call("/manage-user/" + uid + "/subscriptions-documents")).json()).data || {}).subscriptions || [];
      return json({ naam: u.name || "", geboren: String(u.birth_day || "").slice(0, 10), geslacht: u.gender == null ? null : u.gender, adres: c.address || "", subs: rdOnline(subs, M) }, 200, h);
    }
    if (part === "zip"){
      const ids = (url.searchParams.get("ids") || "").split(",").map(Number).filter(n => Number.isInteger(n) && n > 0); if (!ids.length || ids.length > 5) return json({ error: "1 to 5 contracts at a time." }, 400, h);
      return file(await call("/manage-user/" + uid + "/download-documents", { payment_history_ids: ids, document_types: ["contracts", "factoring"] }), "application/zip");
    }
    if (part === "statement"){
      const link = new URL((await (await call("/signed-link", { page: url.searchParams.get("v") === "overview" ? "account-overview" : "statement-updated", user_id: uid })).json()).data.url, "https://admin.paywithsuave.com"); if (link.origin !== "https://admin.paywithsuave.com") throw new Error("Unexpected statement link");
      const r = await rdDoc(link); if (!r.ok || !/pdf/.test(r.headers.get("content-type") || "")) throw new Error("No statement"); return file(r, "application/pdf");
    }
    return json({ error: "Not found" }, 404, h);
  } catch(e){ return json({ error: e.message }, e.message === "LOGIN" ? 409 : 502, h); }
}
const anum = s => +String(s == null ? 0 : s).replace(/,/g, "") || 0;
async function suaveCall(tok, path, body){
  const r = await fetch(SUAVE_API + path, { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + tok, "Origin": "https://admin.paywithsuave.com", "Referer": "https://admin.paywithsuave.com/" }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(45000) });
  if (r.status === 401 || r.status === 403) throw new Error("LOGIN");
  if (!r.ok) throw new Error("Suave error " + r.status);
  return r.json();
}
// Stripe customer ID (cus_…), for the link to the customer in Stripe.
const sidOf = o => { if (!o) return ""; const c = [o.stripe_id, o.user && o.user.stripe_id, o.method_default && o.method_default.customer]; return c.find(x => /^cus_[A-Za-z0-9]+$/.test(String(x || ""))) || ""; };
// The slow call: one user's account + payments, reduced to a small record that does not depend on today's date.
async function autoDetail(tok, id){
  let j = null, err = null;
  for (let t = 0; t < 2 && !(j && j.data && typeof j.data === "object" && Object.keys(j.data).length); t++){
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
  } catch(e){ if (e.message === "LOGIN") throw e; return null; }   // not read: try again, never save a zero balance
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
// ---------- The read: at most 5 minutes ----------
// 1. One call gives everybody's days late and past due. Customers whose past due did not change are ready at once (saved copy).
// 2. The others are read one by one, by several workers side by side (the page, when it is open, and the cron). Each worker
//    claims a customer in agency_todo, so nobody is read twice.
// 3. After READ_MS the list is saved. Customers not reached yet keep their previous details (with today's days late and
//    past due); the cron reads them afterwards and puts them in the saved list.
const READ_MS = 240000, CLAIM_MS = 100000, DAY = 864e5;
const parseJob = r => { try { const j = r && r.job ? JSON.parse(r.job) : null; return j && j.deadline ? j : null; } catch(e){ return null; } };
async function autoStart(env, tok, why){
  const startedAt = new Date().toISOString(), t0 = Date.now();
  const pj = await suaveCall(tok, "/past-due-by-country", {});
  const seen = new Set(), list = [];
  ((pj.data && pj.data.dataPastDue) || []).forEach(b => (b.datas || []).forEach(x => {
    const u = x.user || {}; if (!u.id || seen.has(u.id)) return; seen.add(u.id);
    list.push({ id: String(u.id), name: u.name, email: String(u.email || "").trim().toLowerCase(), cty: u.market_code, dpd: +x.diff || 0, pd: anum(x.total_past_due), notes: +x.notes_count || 0, stripe: x.stripe_subscription_ended ? 1 : 0, blocked: u.blocked ? 1 : 0, phone: u.phone_number ? String(u.phone_code || "") + String(u.phone_number) : "" });
  }));
  if (!list.length) throw new Error("Suave returned an empty past due list");
  const cache = {};
  ((await env.DB.prepare("SELECT user_id, pd, at, data FROM agency_cache").all()).results || []).forEach(r => cache[r.user_id] = r);
  const stm = [env.DB.prepare("DELETE FROM agency_work"), env.DB.prepare("DELETE FROM agency_todo")]; let reused = 0;
  const wk = env.DB.prepare("INSERT OR REPLACE INTO agency_work (user_id, pos, data) VALUES (?1, ?2, ?3)"), td = env.DB.prepare("INSERT OR REPLACE INTO agency_todo (user_id, pos, prio, seen, base, done) VALUES (?1, ?2, ?3, ?4, ?5, ?6)");
  list.forEach((u, pos) => {
    const c = cache[u.id], D = c ? JSON.parse(c.data) : null, same = c && Math.abs(anum(c.pd) - u.pd) < 0.01;
    const ready = !!(D && D.sid && D.lt && same && Date.now() - c.at < 7 * DAY);
    if (ready){ reused++; stm.push(wk.bind(u.id, pos, JSON.stringify(autoUser(u, D, D.lt)))); }
    stm.push(td.bind(u.id, pos, !D ? 0 : !same ? 1 : 2, c ? c.at : 0, JSON.stringify(u), ready ? 1 : 0));
  });
  for (let k = 0; k < stm.length; k += 100) await env.DB.batch(stm.slice(k, k + 100));
  await autoSet(env, { job: JSON.stringify({ startedAt, why, n: list.length, reused, deadline: t0 + READ_MS }), last_err: "" });
}
// Read claimed customers until the time is up or nothing is left. Returns how many were read.
async function autoWork(env, tok, until, lanes, hardStop){
  let n = 0, fatal = null;
  async function lane(){
    while (!fatal && Date.now() < until){
      const now = Date.now();
      const { results } = await env.DB.prepare("UPDATE agency_todo SET claimed = ?1 WHERE user_id = (SELECT user_id FROM agency_todo WHERE done = 0 AND claimed < ?2 AND (SELECT COUNT(*) FROM agency_todo WHERE done = 0 AND claimed > ?3) < 16 ORDER BY prio, seen, pos LIMIT 1) RETURNING user_id, pos, base").bind(now, now - CLAIM_MS, now - 30000).all();   // at most 16 at the same time, to go easy on Suave
      const c = results && results[0];
      if (!c) return;
      const u = JSON.parse(c.base);
      try {
        const [D, lt] = await Promise.all([autoDetail(tok, u.id), autoTape(tok, u.email)]);
        if (!D || !lt) continue;                                  // stays open: tried again after CLAIM_MS
        D.lt = lt; n++;
        await env.DB.batch([
          env.DB.prepare("INSERT OR REPLACE INTO agency_cache (user_id, pd, at, data) VALUES (?1, ?2, ?3, ?4)").bind(u.id, u.pd, Date.now(), JSON.stringify(D)),
          env.DB.prepare("INSERT OR REPLACE INTO agency_work (user_id, pos, data) VALUES (?1, ?2, ?3)").bind(u.id, c.pos, JSON.stringify(autoUser(u, D, lt))),
          env.DB.prepare("UPDATE agency_todo SET done = 1 WHERE user_id = ?1").bind(u.id)
        ]);
      } catch(e){ if (e.message === "LOGIN") fatal = e; else console.error(e); }
    }
  }
  // Customers being read may finish after 'until', but nobody waits for them once the list has to be saved (hardStop).
  const all = Promise.all(Array.from({ length: lanes || 4 }, lane));
  await (hardStop ? Promise.race([all, new Promise(x => setTimeout(x, Math.max(0, hardStop - Date.now())))]) : all);
  if (fatal) throw fatal;
  return n;
}
// Save the list when everybody is read or the time is up. Only one worker can win the job, so it is saved once.
async function autoFinish(env){
  const r = await autoRow(env), job = parseJob(r);
  if (!job) return false;
  const open = (await env.DB.prepare("SELECT COUNT(*) AS c FROM agency_todo WHERE done = 0").first()).c;
  if (open && Date.now() < job.deadline) return false;
  const won = await env.DB.prepare("UPDATE agency_auto SET job = '' WHERE id = 1 AND job = ?1 RETURNING id").bind(r.job).all();
  if (!(won.results || []).length) return false;
  try {
    const rows = async q => (await env.DB.prepare(q).all()).results || [];
    const todo = await rows("SELECT user_id, base FROM agency_todo ORDER BY pos"), work = {}, cache = {}, prev = {};
    (await rows("SELECT user_id, data FROM agency_work")).forEach(x => work[x.user_id] = JSON.parse(x.data));
    if (open) (await rows("SELECT user_id, data FROM agency_cache")).forEach(x => cache[x.user_id] = JSON.parse(x.data));
    if (open){ const a = await env.DB.prepare("SELECT data FROM agency_check WHERE id = 1").first(); if (a) JSON.parse(a.data).forEach(x => prev[x.id] = x); }
    const users = todo.map(x => {
      if (work[x.user_id]) return cleanAgencyUser(work[x.user_id]);
      const u = JSON.parse(x.base), D = cache[x.user_id], p = prev[x.user_id];
      const lt = D && D.lt || (p ? { op: p.op || 0, ib: (p.rem || 0) - (p.op || 0) } : null);
      if (D && lt) return cleanAgencyUser(autoUser(u, D, lt));
      return cleanAgencyUser(p ? Object.assign({}, p, u, { phone: u.phone || p.phone }) : autoUser(u, null, { op: 0, ib: 0 }));
    });
    const now = new Date().toISOString(), src = "read automatically from Suave (" + job.why + ", " + job.reused + " unchanged users reused" + (open ? ", " + open + " still being refreshed" : "") + ")";
    await env.DB.batch([
      env.DB.prepare("DELETE FROM agency_check"),
      env.DB.prepare("INSERT INTO agency_check (id, read_at, saved_at, source, users, data) VALUES (1, ?1, ?2, ?3, ?4, ?5)").bind(job.startedAt, now, src.slice(0, 200), users.length, JSON.stringify(users)),
      env.DB.prepare("DELETE FROM agency_work"),
      env.DB.prepare("DELETE FROM agency_cache WHERE user_id NOT IN (SELECT user_id FROM agency_todo)")
    ]);
    await autoSet(env, { last_ok: now, last_err: "", last_day: now.slice(0, 10) });
  } catch(e){ await autoSet(env, { job: r.job }); throw e; }       // not saved: the next run tries again
  return true;
}
// Customers read after the list was saved: put their fresh details in the saved list.
async function autoMerge(env){
  const { results } = await env.DB.prepare("SELECT user_id, data FROM agency_work").all();
  if (!(results || []).length) return;
  const a = await env.DB.prepare("SELECT saved_at, data FROM agency_check WHERE id = 1").first();
  if (!a) return;
  const fresh = {}; results.forEach(x => fresh[x.user_id] = cleanAgencyUser(JSON.parse(x.data)));
  const users = JSON.parse(a.data).map(u => fresh[u.id] || u);
  // saved_at is the guard: when somebody changed the list meanwhile, nothing is overwritten and the next run merges again.
  const ok = await env.DB.prepare("UPDATE agency_check SET data = ?1, saved_at = ?2 WHERE id = 1 AND saved_at = ?3 RETURNING id").bind(JSON.stringify(users), new Date().toISOString(), a.saved_at).all();
  if ((ok.results || []).length) for (let k = 0; k < results.length; k += 50) await env.DB.batch(results.slice(k, k + 50).map(x => env.DB.prepare("DELETE FROM agency_work WHERE user_id = ?1 AND data = ?2").bind(x.user_id, x.data)));
}
// Called by the Cron Trigger, by "Read Suave now" (force) and by the open page (budget = short turns).
async function autoTick(env, force, budget){
  await ensureSchema(env); await ensureAuto(env);
  let r = await autoRow(env);
  if (!r || !r.token) return;
  const tok = await openTok(env, r.token);
  if (!tok){ await autoSet(env, { last_err: "The saved Suave login cannot be read (was FRAUDE_KEY changed?). Connect auto-read again." }); return; }
  const until = Date.now() + (budget || 285000);
  try {
    let job = parseJob(r);
    if (!job){
      const hour = parseInt(env.AGENCY_AUTO_HOUR_UTC); const startHour = isFinite(hour) ? hour : 10;
      const due = new Date().getUTCHours() >= startHour && r.last_day !== new Date().toISOString().slice(0, 10);
      if (due || force || r.job){                                 // r.job without a deadline = a read of the previous version: start again
        const got = await env.DB.prepare("UPDATE agency_auto SET lock_at = ?1 WHERE id = 1 AND lock_at < ?2 RETURNING id").bind(Date.now(), Date.now() - 60000).all();
        if (!(got.results || []).length) return;                  // somebody else is starting it
        try { await autoStart(env, tok, force ? "on request" : "daily"); } finally { await autoSet(env, { lock_at: 0 }); }
        job = parseJob(await autoRow(env));
      }
    }
    if (job){
      while (Date.now() < until){
        await autoWork(env, tok, Math.min(until, job.deadline), 4, job.deadline + 2000);
        if (await autoFinish(env) || !parseJob(await autoRow(env))) break;
        await new Promise(x => setTimeout(x, 2000));              // the last customers are being read by another worker
      }
    } else if (!budget && r.last_ok && Date.now() - new Date(r.last_ok).getTime() < DAY / 12){                                          // cron, no read running: finish the customers that were not reached
      if (await autoWork(env, tok, Date.now() + 200000, 4) || (await env.DB.prepare("SELECT 1 AS x FROM agency_work LIMIT 1").first())) if (!parseJob(await autoRow(env))) await autoMerge(env);
    }
  } catch(e){
    const msg = e.message === "LOGIN" ? "Suave login expired – open the Collection Agency page and click Connect auto-read again." : String(e && e.message || e).slice(0, 300);
    await autoSet(env, e.message === "LOGIN" ? { last_err: msg, job: "", token: "" } : { last_err: msg });   // other errors: the next cron run tries again
  }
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
  await env.DB.prepare(DEUR_SCHEMA).run();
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
// A real ID nr (sedula / cedula) is the birth date + 2 digits: yy.mm.dd.nn (8 digits) or yyyy.mm.dd.nn (10 digits).
// Anything else (persoonsnr, employee nr, bank account, crib, …) is never returned as an ID nr.
function idNrOf(v){
  const s = String(v == null ? "" : v), d = "[.\\-\\s\\/]{0,3}", tail = d + "(0[1-9]|1[0-2])" + d + "(0[1-9]|[12]\\d|3[01])" + d + "(\\d{2})(?![.\\-\\/]?\\d)";
  const m = s.match(new RegExp("(?<!\\d[.\\-\\/]?)(19[2-9]\\d|20[0-2]\\d)" + tail)) || s.match(new RegExp("(?<!\\d[.\\-\\/]?)(\\d{2})" + tail));
  if (!m || (m[1].length === 2 && /\d{2}[.\-\/ ]\d{2}[.\-\/ ](19|20)\d{2}(?!\d)/.test(s))) return "";   // 28.05.1978 is a date, not an ID nr
  return m.slice(1, 5).join(".");
}
// Labels that never belong to an ID nr. A number printed with one of these is dropped, even if it happens to look like a date.
const NOT_ID = /pers(oon|onnel|oneel)?s?[ ._-]*(n[ro]|num|code)|personeel|employee|emp[ ._-]*n|werkn|medew|staff|badge|account|rekening|bank|iban|crib|loon|payroll|azv|svb|tax|belasting|phone|tel/i;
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
    "id_number (the employee's national ID number, exactly as printed. It is ALWAYS the birth date plus 2 digits, so 8 digits (yy.mm.dd.nn, e.g. 78.05.28.01) or 10 digits (yyyy.mm.dd.nn, e.g. 1978.05.28.01), with or without dots, dashes or spaces. " +
    "It is usually printed under the employee's address, or next to a label such as Sedula, Cedula, Ced. nr, ID nr, ID no or Identiteitsnr. " +
    "NEVER use the persoonsnr / persoonsnummer, personnel or employee number, bank account number, account number, crib / tax number, AZV / SVB number, phone number or a plain date or pay period. If no number fits, return an empty string), " +
    "id_label (the label printed next to that number, or 'under address', or an empty string), " +
    "person_number (the persoonsnr / persoonsnummer if the payslip prints one, otherwise an empty string), " +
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
  const idNr = NOT_ID.test(s(p.id_label)) ? "" : idNrOf(p.id_number), pn = s(p.person_number).slice(0, 30);
  return { payslip: { name: s(p.name), id_number: idNr, person_number: /\d{3}/.test(pn) ? pn : "", workplace: s(p.workplace), address: s(p.address) }, model };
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
    "id_number (the national ID number: ALWAYS the birth date plus 2 digits, so 8 digits yy.mm.dd.nn or 10 digits yyyy.mm.dd.nn. Never the document / card / licence number, a BSN or persoonsnummer, or a plain date. If no number fits, return an empty string), " +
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
    last = { name: s(p.id_name), number: idNrOf(p.id_number), type: s(p.document_type) };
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

// ---------- Deurwaarder list (Suave admin → Loan tape → Deurwaarder) ----------
// The whole list is read with a few quick calls and kept as one saved copy, so the page opens at once.
// Refreshed by the cron every hour, and by the page when the copy is older than 10 minutes.
const DEUR_SCHEMA = "CREATE TABLE IF NOT EXISTS deur_list (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL DEFAULT '', err TEXT NOT NULL DEFAULT '', busy INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '[]')";
async function deurRow(env){ return env.DB.prepare("SELECT at, err, busy, data FROM deur_list WHERE id = 1").first(); }
async function deurGet(env){ const r = await deurRow(env); return { at: r ? r.at : "", err: r ? r.err : "", rows: r ? JSON.parse(r.data || "[]") : [] }; }
function deurClean(x, inAW, inCW, payRows, prev){
  const r2 = v => Math.round(anum(v) * 100) / 100, s = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const deur = s(x.deurwaarder, 40);
  // Island: the admin filter puts Mycomputer cases in every island; those follow the deurwaarder (ROOS = Aruba, the others = Curaçao).
  const cty = inAW !== inCW ? (inAW ? "AW" : "CW") : (!deur || /^roos$/i.test(deur) ? "AW" : "CW");
  let pays = (payRows || x.user_deurwaarder_payments || []).filter(q => anum(q.amount) > 0).map(q => [s(q.created_at, 10), r2(q.amount)]).sort((a, b) => a[0] < b[0] ? -1 : 1);
  if (!pays.length && prev && prev.pays && Math.abs(prev.paid - r2(x.user_paid)) < 0.01) pays = prev.pays;
  return { id: x.id, src: x.created_at ? "M" : "S", uid: s(x.user_id, 20), name: s(x.user_name, 120), email: s(x.email, 200).toLowerCase(), phone: s(x.phone, 30), cty, dos: s(x.id_number, 60), deur, at: s(x.deurwaarder_at, 10),
    bal: r2(x.deurwaarder_balance), obal: r2(x.origin_deurwaarder_balance), int: r2(x.interest_balance), pr: r2(x.principal_balance), paid: r2(x.user_paid), pays,
    sid: /^cus_[A-Za-z0-9]{1,60}$/.test(s(x.stripe_id, 70)) ? s(x.stripe_id, 70) : "" };
}
async function deurRefresh(env, maxAgeMs){
  const r = await deurRow(env), t = Date.now();
  if (r && r.at && t - new Date(r.at).getTime() < maxAgeMs) return;
  if (r && r.busy && t - r.busy < 90000) return;                       // another refresh is running
  const a = await autoRow(env), tok = a && a.token ? await openTok(env, a.token) : "";
  if (!tok) return;
  await env.DB.prepare("INSERT INTO deur_list (id, busy) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET busy = excluded.busy").bind(t).run();
  try {
    const get = async country => { const j = await suaveCall(tok, "/deurwaarder/list-get-all", { search: "", type: "suave", orderBy: "", order: "", empty_payment: false, country, filter_deurwaarder: "all", no_dossier_number: false, no_deurwaarder: false }); if (!Array.isArray(j.data)) throw new Error("Suave returned no deurwaarder list"); return j.data; };
    const [all, aw, cw] = await Promise.all([get("all"), get(1), get(2)]);
    if (!all.length) throw new Error("Suave returned an empty deurwaarder list");
    // The export has no payment dates for Suave cases (only Mycomputer). The normal list has them: sorted by amount paid, so only the pages with payers are read.
    const pay = {}; let pg = 0, last = 200, stop = false;
    const lane = async () => { while (!stop && pg < last){
      const j = await suaveCall(tok, "/deurwaarder/list", { page: ++pg, search: "", type: "suave", orderBy: "user_paid", order: "desc", empty_payment: false, country: "all", filter_deurwaarder: "all", no_dossier_number: false, no_deurwaarder: false });
      if (j.pagination && j.pagination.last_page) last = Math.min(last, j.pagination.last_page);
      const D = j.data || []; if (!D.length) stop = true;
      D.forEach(x => { if (anum(x.user_paid) > 0) pay[x.id] = x.user_deurwaarder_payments || []; else stop = true; });
    } };
    await Promise.all([lane(), lane(), lane(), lane()]);
    const prev = {}; if (r) JSON.parse(r.data || "[]").forEach(x => prev[x.id] = x);
    const A = new Set(aw.map(x => x.id)), C = new Set(cw.map(x => x.id));
    await env.DB.prepare("UPDATE deur_list SET at = ?1, err = '', busy = 0, data = ?2 WHERE id = 1").bind(new Date().toISOString(), JSON.stringify(all.map(x => deurClean(x, A.has(x.id), C.has(x.id), pay[x.id], prev[x.id])))).run();
  } catch(e){
    const msg = e.message === "LOGIN" ? "Suave login expired – click ↻ → Reconnect auto-read." : String(e && e.message || e).slice(0, 200);
    await env.DB.prepare("UPDATE deur_list SET err = ?1, busy = 0 WHERE id = 1").bind(msg).run();   // the last good list is kept
  }
}

export default {
  async scheduled(event, env, ctx){ ctx.waitUntil(autoTick(env, false)); ctx.waitUntil(ensureSchema(env).then(() => deurRefresh(env, 3500000)).catch(e => console.error(e))); },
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
    const k = await keyCheck(request, env); if (k !== 200) return json({ error: k === 429 ? "Too many wrong passwords. Try again in an hour." : "Verkeerd wachtwoord." }, k, h);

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
        return json({ ...(await agencyGet(env)), auto: (await autoStat(env)) }, 200, h);
      }
      if (request.method === "GET" && url.pathname === "/agency/auto"){
        return json({ auto: (await autoStat(env)) }, 200, h);
      }
      if (request.method === "GET" && url.pathname === "/idcheck"){
        return json(await idcheckGet(env), 200, h);
      }
      if (request.method === "GET" && url.pathname.startsWith("/dossier/")) return await dossier(env, url, h, json);
      if (request.method === "GET" && url.pathname === "/deur"){
        return json(await deurGet(env), 200, h);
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
        return json({ ok: true, auto: (await autoStat(env)) }, 200, h);
      }
      if (url.pathname === "/deur/refresh"){
        await deurRefresh(env, 60000);
        return json(await deurGet(env), 200, h);
      }
      if (url.pathname === "/agency/auto/run"){
        const r = await autoRow(env);
        if (!r || !r.token) return json({ error: "Auto-read is not connected." }, 400, h);
        ctx.waitUntil(autoTick(env, true, 20000));
        return json({ ok: true, auto: await autoStat(env) }, 200, h);
      }
      if (url.pathname === "/agency/auto/work"){
        // The open page helps the read along: each call reads customers for about 20 seconds. Never starts a new read.
        if (parseJob(await autoRow(env))) await autoTick(env, false, 20000);
        return json({ ok: true, auto: await autoStat(env) }, 200, h);
      }
      if (url.pathname === "/agency/auto/disconnect"){
        await autoSet(env, { token: "", job: "", lock_at: 0, last_err: "" });
        await env.DB.prepare("DELETE FROM agency_work").run(); await env.DB.prepare("DELETE FROM agency_todo").run();
        return json({ ok: true, auto: (await autoStat(env)) }, 200, h);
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
// Limit on wrong passwords: 10 per hour per internet connection. Every try from an unknown connection is counted before it is judged.
const TRY_MAX = 10, TRY_MS = 3600000; let tryReady = false;
async function keyCheck(request, env){ const key = request.headers.get("X-Fraude-Key"); if (!key) return 401; if (!tryReady){ await env.DB.prepare("CREATE TABLE IF NOT EXISTS key_try (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0)").run(); tryReady = true; } const a = request.headers.get("CF-Connecting-IP") || "?", ip = a.includes(":") ? a.split(":").slice(0, 4).join(":") : a, t = Date.now(), good = sameKey(key, env.FRAUDE_KEY); const r = await env.DB.prepare("SELECT n, at, ok FROM key_try WHERE ip = ?1").bind(ip).first(); if (r && r.n >= TRY_MAX && t - r.at < TRY_MS) return 429; if (good && r && t - r.ok < 30 * 86400000) return 200; const x = await env.DB.prepare("INSERT INTO key_try (ip, n, at) VALUES (?1, 1, ?2) ON CONFLICT(ip) DO UPDATE SET n = CASE WHEN ?2 - at < ?3 THEN n + 1 ELSE 1 END, at = CASE WHEN ?2 - at < ?3 THEN at ELSE ?2 END RETURNING n").bind(ip, t, TRY_MS).first(); if (x.n > TRY_MAX) return 429; if (!good) return 401; await env.DB.prepare("UPDATE key_try SET n = 0, ok = ?2 WHERE ip = ?1").bind(ip, t).run(); return 200; }
// Procesdossier through the website: not reachable from the internet, only from the site Worker (gate-worker.js, service binding DATA) after it checked the website login.
import { WorkerEntrypoint } from "cloudflare:workers";
export class SiteData extends WorkerEntrypoint { async fetch(request){ const env = this.env, url = new URL(request.url), get = request.method === "GET"; try { await ensureSchema(env); if (get && url.pathname === "/deur") return json(await deurGet(env), 200, {}); if (request.method === "POST" && url.pathname === "/deur/refresh"){ await deurRefresh(env, 60000); return json(await deurGet(env), 200, {}); } const more = await dossierMore(env, url, request); if (more) return more; if (get && url.pathname.startsWith("/dossier/")) return await dossier(env, url, {}, json); return json({ error: "Not found" }, 404, {}); } catch(e){ console.error(e); return json({ error: "Data error" }, 500, {}); } } }// Request Documents (request-documents.html): find one debtor by exact dossier number or e-mail, and the payslips of that debtor. Read only; nothing is stored.
const rdNorm = v => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, ""), rdMail = v => String(v || "").trim().toLowerCase();
const rdRow = (id, name, dos, email) => ({ uid: String(id || ""), name: String(name || ""), dos: String(dos || ""), email: String(email || "") });
async function rdPastDue(env, q){ const g = await env.DB.prepare("SELECT data FROM agency_check WHERE id = 1").first(); return g ? JSON.parse(g.data).filter(x => rdMail(x.email) === q).map(x => rdRow(x.id, x.name, "", q)) : []; }
async function rdTape(tok, q){ const j = await suaveCall(tok, "/subscription/list", { search: q }); return (j.data || []).filter(x => rdMail(x.email) === q).map(x => rdRow(x.user_id || (x.user && x.user.id), x.user_name || x.name || (x.user && x.user.name), "", q)); }
async function rdFind(env, tok, q){ const A = (await deurGet(env)).rows, mail = q.includes("@"), D = A.filter(x => mail ? x.email === q : rdNorm(x.dos) === rdNorm(q)), mc = D.length > 0 && D.every(x => x.src === "M"), seen = new Set(), ok = x => /^\d{1,9}$/.test(x.uid) && !seen.has(x.uid) && seen.add(x.uid), row = x => rdRow(x.uid, x.name, x.dos, x.email); let L = D.map(row).filter(ok); if (!L.length) for (const m of mail ? [q] : [...new Set(D.map(x => x.email).filter(Boolean))].slice(0, 3)) L = L.concat((await rdByMail(env, tok, A.filter(x => x.email === m).map(row), m)).filter(ok)); return { rows: L.slice(0, 10), mc }; }
const rdLink = x => [x.textractPayslip && x.textractPayslip.path, x.path, x.url].find(v => String(v || "").startsWith("https://suave-payslip.s3.amazonaws.com/"));
async function rdSlips(tok, uid){ const d = (await suaveCall(tok, "/manage-user/detail/" + uid, {})).data || {}, seen = new Set(), M = [].concat(d.payslip || [], d.payslip_past || []).filter(x => x && typeof x === "object").map(x => ({ at: String(x.created_at || "").slice(0, 10), link: rdLink(x) })); return { miss: M.filter(x => !x.link).length, L: M.filter(x => x.link && !seen.has(x.link) && seen.add(x.link)).sort((x, y) => x.at < y.at ? 1 : -1) }; }
async function rdFile(env, k){ const link = rdLink({ path: await openTok(env, k || "") }); if (!link) return json({ error: "Not found" }, 404, {}); const r = await fetch(link, { signal: AbortSignal.timeout(45000) }); if (!r.ok) throw new Error("Payslip error " + r.status); return new Response(r.body, { status: 200, headers: { "Content-Type": r.headers.get("Content-Type") || "application/octet-stream", "Cache-Control": "no-store" } }); }
async function rdAnswer(env, tok, part, url, request){ if (part === "payslip") return rdFile(env, url.searchParams.get("k")); if (part === "find"){ const b = await request.json().catch(() => null), q = rdMail(b && b.q).slice(0, 200); return rdNorm(q).length < 4 ? json({ error: "SHORT" }, 400, {}) : json(await rdFind(env, tok, q), 200, {}); } const uid = url.searchParams.get("uid") || ""; if (!/^\d{1,9}$/.test(uid)) return json({ error: "Unknown customer." }, 400, {}); const S = await rdSlips(tok, uid); return json({ rows: await Promise.all(S.L.map(async x => ({ at: x.at, k: await sealTok(env, x.link) }))), miss: S.miss }, 200, {}); }
async function dossierMore(env, url, request){ const part = url.pathname.slice(9); if (!["find", "payslips", "payslip"].includes(part)) return null; const a = await autoRow(env), tok = a && a.token ? await openTok(env, a.token) : ""; if (!tok) return json({ error: "LOGIN" }, 409, {}); try { return await rdAnswer(env, tok, part, url, request); } catch(e){ return json({ error: e.message }, e.message === "LOGIN" ? 409 : 502, {}); } }
async function rdByMail(env, tok, L, m){ L = L.filter(x => /^\d{1,9}$/.test(x.uid)); if (!L.length) L = await rdPastDue(env, m); return L.length ? L : rdTape(tok, m); }
// How a contract was bought: online = paid with the virtual card (eBay, Amazon, …), not by scanning a QR code in a shop. null = Suave does not say.
function rdOnline(subs, M){ const P = new Map([].concat((M.user && M.user.payment_history) || [], M.payment_history || []).map(p => [p.id, p])); return subs.map(s => { const p = P.get(s.id) || s; return { id: s.id, status: s.status_name, ref: String(p.name_order || ""), online: typeof p.is_issuing === "boolean" ? p.is_issuing : null }; }); }
// Opens a signed Suave link and keeps the login it gives along the way.
async function rdDoc(link){ const ck = new Map(); let u = link, r; for (let i = 0; i < 6; i++){ r = await fetch(u, { redirect: "manual", headers: ck.size ? { Cookie: [...ck].map(x => x.join("=")).join("; ") } : {}, signal: AbortSignal.timeout(45000) }); if (r.status < 300 || r.status > 399) return r; for (const c of r.headers.getSetCookie()){ const m = /^([^=;]+)=([^;]*)/.exec(c); if (m) ck.set(m[1].trim(), m[2]); } u = new URL(r.headers.get("location") || "", u); if (u.origin !== "https://admin.paywithsuave.com") throw new Error("Unexpected link"); } return r; }
