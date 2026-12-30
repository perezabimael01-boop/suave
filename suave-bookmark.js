// The one bookmark "Suave" for all tools (Book Payments, Reminders, Intercom, Agency Check, deurwaarder / ID check).
// Each tool is one function, because it is turned into the bookmark. Used by betalingen-boeken.html, herinneringen.html and collection-agency.html.
// After a change here, everyone has to drag the button to the bookmarks bar again.
(function(){
function suaveLijst(){
  if (window.__suaveLijst){ window.__suaveLijst.show(); return; }
  if (!/paywithsuave\.com$/.test(location.hostname)){ alert("Open eerst admin.paywithsuave.com en klik dan op Suave."); return; }
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let rows = [];

  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    .p{ position:fixed; top:0; right:0; z-index:2147483647; width:460px; max-width:100vw; height:100vh; background:#fff; color:#1d2a36;
        font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; box-shadow:-8px 0 30px rgba(0,0,0,.18); display:flex; flex-direction:column; }
    .h{ display:flex; align-items:center; padding:12px 14px; background:#2E8B7A; color:#fff; } .h b{ flex:1; font-size:15px; }
    .h button{ background:none; border:0; color:#fff; font-size:20px; cursor:pointer; }
    .b{ flex:1; overflow:auto; padding:12px 14px; }
    .btn{ background:#2E8B7A; color:#fff; border:0; border-radius:6px; padding:9px 14px; font:inherit; font-weight:600; cursor:pointer; }
    .btn:disabled{ opacity:.5; cursor:default; }
    .msg{ margin:10px 0; padding:8px 10px; border-radius:6px; background:#eef3f6; font-size:13px; }
    .msg.err{ background:#fdecea; color:#922; } .msg.good{ background:#e3f4f0; color:#1f6e60; }
    table{ width:100%; border-collapse:collapse; font-size:12.5px; margin-top:8px; }
    th,td{ text-align:left; padding:4px; border-bottom:1px solid #edf1f4; } th{ color:#6b7884; font-weight:600; } td.r{ text-align:right; }
    .f{ border-top:1px solid #e3e8ec; padding:10px 14px; display:flex; gap:8px; }
  </style>
  <div class="p">
    <div class="h"><b>Suave</b><button id="x" title="Sluiten">×</button></div>
    <div class="b"><div id="info"></div><div id="list"></div></div>
    <div class="f"><button class="btn" id="load">Lijst ophalen</button><button class="btn" id="copy" disabled>Kopieer voor Intercom</button></div>
  </div>`;
  document.body.appendChild(host);
  const $ = id => root.getElementById(id);
  const info = (h, c) => { $("info").innerHTML = h ? `<div class="msg ${c || ""}">${h}</div>` : ""; };

  function token(){ let t = localStorage.getItem("accessToken") || ""; try { const p = JSON.parse(t); if (typeof p === "string") t = p; } catch(e){} return t; }
  const H = () => ({ "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + token() });

  function findPhone(o, depth){
    if (!o || typeof o !== "object" || depth > 4) return "";
    for (const k of Object.keys(o)) if (/^(telephone|phone|phone_number|mobile|mobile_number|cellphone)$/i.test(k) && o[k] && typeof o[k] !== "object" && /\d{6,}/.test(String(o[k]).replace(/\D/g, ""))) return String(o[k]);
    for (const k in o){ const v = findPhone(o[k], depth + 1); if (v) return v; }
    return "";
  }
  async function phoneOf(email){
    try {
      const r = await fetch("/api/v1/admin/mc/user/" + encodeURIComponent(email), { method: "POST", headers: H(), body: "{}" });
      if (!r.ok) return "";
      return findPhone(await r.json(), 0);
    } catch(e){ return ""; }
  }
  function dateOf(d){ if (d && typeof d === "object") d = d.date || d.value || Object.values(d)[0]; return String(d || "").slice(0, 10); }

  $("load").addEventListener("click", async () => {
    $("load").disabled = true; $("copy").disabled = true;
    try {
      const all = []; let page = 1, last = 1;
      do {
        info(`Lijst ophalen… pagina ${page}${last > 1 ? " van " + last : ""}`);
        const r = await fetch("/api/v1/admin/mc/past-due?page=" + page, { method: "POST", headers: H(), body: JSON.stringify({ page }) });
        if (r.status === 401) throw new Error("Je bent niet (meer) ingelogd in Suave. Log opnieuw in.");
        if (!r.ok) throw new Error("Suave gaf fout " + r.status + ".");
        const j = await r.json();
        (j.data || []).forEach(x => all.push(x));
        last = Number(j.pagination && j.pagination.last_page) || 1;
        page++; await sleep(150);
      } while (page <= last);
      // The list has one row per open invoice: add them up per customer, keep the oldest (most days late).
      const by = new Map();
      for (const r of all){
        const email = String(r.customer_email || "").trim().toLowerCase();
        if (!email) continue;
        const days = Number(r.days_difference != null ? r.days_difference : r.aging) || 0;
        const amt = Number(r.subtotal_fl) || 0;
        const p = by.get(email);
        if (!p) by.set(email, { user_id: r.user_id, name: String(r.fullname || "").trim().replace(/\s+/g, " "), email, days, total: amt, invoices: 1, due: dateOf(r.due_date), phone: "" });
        else { p.total += amt; p.invoices++; if (days > p.days){ p.days = days; p.due = dateOf(r.due_date); } }
      }
      rows = [...by.values()].map(p => ({ ...p, amount: p.total.toFixed(2) }));
      rows.forEach(p => delete p.total);
      let n = 0;
      for (const p of rows){ n++; info(`Telefoonnummers ophalen… ${n} van ${rows.length}`); p.phone = await phoneOf(p.email); await sleep(120); }
      const withPhone = rows.filter(p => p.phone).length;
      info(`${rows.length} klanten gevonden, ${withPhone} met telefoon. Klik nu <b>Kopieer voor Intercom</b>.`, "good");
      $("list").innerHTML = `<table><tr><th>Naam</th><th>Telefoon</th><th class="r">Dagen</th><th class="r">Afl.</th></tr>${
        rows.map(p => `<tr><td>${esc(p.name)}</td><td>${esc(p.phone || "–")}</td><td class="r">${p.days}</td><td class="r">${p.amount}</td></tr>`).join("")}</table>`;
      $("copy").disabled = !rows.length;
    } catch (e){ info(esc(e.message || e), "err"); }
    $("load").disabled = false;
  });

  $("copy").addEventListener("click", async () => {
    const text = "SUAVE-HERINNERINGEN:" + JSON.stringify({ at: new Date().toISOString(), rows });
    try { await navigator.clipboard.writeText(text); }
    catch(e){ const ta = document.createElement("textarea"); ta.value = text; root.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    info(`Gekopieerd: ${rows.length} klanten. Open nu <b>app.intercom.com</b> en klik op <b>Suave</b>.`, "good");
  });
  $("x").addEventListener("click", () => { host.style.display = "none"; });
  window.__suaveLijst = { show(){ host.style.display = ""; } };
}
function intercomVersturen(){
  if (window.__icVersturen){ window.__icVersturen.show(); window.__icVersturen.check(); return; }
  if (!/(^|\.)intercom\.com$/.test(location.hostname)){ alert("Open eerst app.intercom.com en klik dan op Suave."); return; }

  // ---- Suave's Intercom settings (from your workspace) ----
  const APP_ID = (location.pathname.match(/\/(?:apps|inbox)\/([a-z0-9]{6,})/) || [])[1] || "ka42edsc";
  const ADMIN_ID = 8698880;            // David — the teammate the messages come from
  const WA_INTEGRATION_ID = 6781;      // WhatsApp number Suave (+1 555 763 9010)
  const EMAIL_SENDER_ID = "398115";    // support@paywithsuave.com
  const TEMPLATES = [
    { min: 1,  max: 29,    key: "1_29days", label: "1–29 dagen",
      wa: "1_29days", params: p => ["Afl.", p.amount, p.first, String(p.days)],
      title: "Your payment is late",
      text: p => `Hi ${p.first} you missed your payment. It's now ${p.days} day past due.\n\nYou owe: Afl. ${p.amount}\n\nPlease pay today to keep your account in good standing.` },
    { min: 30, max: 59,    key: "30_59", label: "30–59 dagen",
      wa: "30_59days_past_template", params: p => [p.first, String(p.days), "Afl.", p.amount],
      title: "Your payment is past due",
      text: p => `Hi ${p.first}, your payment is ${p.days} days late.\n\nYou owe: Afl. ${p.amount}\n\nYou will be charged 25 FL every day for each late invoice. Please pay today to stop the late fees.` },
    { min: 60, max: 99999, key: "60plus", label: "60+ dagen",
      wa: "60_days_", params: p => [p.first, "Afl.", p.amount, String(p.days)],
      title: "Final notice: please pay now",
      text: p => `Hi ${p.first}, you owe Afl. ${p.amount}. Your payment is more than ${p.days} days late.\n\nWe have tried to reach you several times about this.\n\nPlease pay all late invoices within 14 days. Until you pay, you will be charged 25 FL every day for each late invoice.` },
    // Used only for lists from the Fraude Contacten page (never picked by days).
    { min: -2, max: -2, key: "fraude", label: "Fraude",
      wa: "collection_template", params: p => [p.first],
      title: "Important: Account Past Due",
      text: p => `Hi ${p.first},\n\nMy name is David from the Collections Department at Suave Solutions.\n\nThis is a formal notification that your account is significantly past due.${Number(p.amount) > 0 ? ` Your monthly payment is Afl. ${p.amount}.` : ""}\n\nTo prevent further administrative action, restrictions on your services, or referral to external agencies, please contact us immediately.` }
  ];

  const LS = "suaveIc.";
  const get = (k, d) => { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch(e){ return d; } };
  const put = (k, v) => { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch(e){} };
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const S = { rows: [], log: get("log", {}), running: false, stop: false };

  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    .p{ position:fixed; top:0; right:0; z-index:2147483647; width:540px; max-width:100vw; height:100vh; background:#fff; color:#1d2a36;
        font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; box-shadow:-8px 0 30px rgba(0,0,0,.18); display:flex; flex-direction:column; }
    .h{ display:flex; align-items:center; padding:12px 14px; background:#1F5F92; color:#fff; } .h b{ flex:1; font-size:15px; }
    .h button{ background:none; border:0; color:#fff; font-size:20px; cursor:pointer; }
    .b{ flex:1; overflow:auto; padding:12px 14px; }
    .row{ display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
    .btn{ background:#1F5F92; color:#fff; border:0; border-radius:6px; padding:9px 14px; font:inherit; font-weight:600; cursor:pointer; }
    .btn.sec{ background:#eef3f6; color:#1d2a36; } .btn.red{ background:#c0392b; } .btn:disabled{ opacity:.5; cursor:default; }
    label.c{ display:flex; gap:6px; align-items:center; font-size:13.5px; }
    textarea{ width:100%; box-sizing:border-box; min-height:70px; margin-top:8px; font:12px monospace; border:1px solid #c9d3db; border-radius:6px; padding:6px; }
    .msg{ margin:10px 0; padding:8px 10px; border-radius:6px; background:#eef3f6; font-size:13px; }
    .msg.err{ background:#fdecea; color:#922; } .msg.good{ background:#e3f4f0; color:#1f6e60; }
    .muted{ color:#6b7884; font-size:12px; }
    table{ width:100%; border-collapse:collapse; font-size:13px; margin-top:8px; }
    th,td{ text-align:left; padding:5px 4px; border-bottom:1px solid #edf1f4; vertical-align:top; }
    th{ font-size:12px; color:#6b7884; font-weight:600; position:sticky; top:-12px; background:#fff; }
    td.r{ text-align:right; white-space:nowrap; } td.n{ cursor:pointer; color:#1f5f92; }
    .pill{ font-size:11.5px; padding:1px 7px; border-radius:999px; white-space:nowrap; }
    .b0{ background:#e3f4f0; color:#1f6e60; } .b1{ background:#fff3d6; color:#8a5a00; } .b2{ background:#fdecea; color:#922; } .b3{ background:#2b2f36; color:#fff; }
    .st{ font-size:12px; } .st.ok{ color:#1f6e60; } .st.err{ color:#c0392b; }
    .prev{ white-space:pre-wrap; background:#f7f9fa; border:1px solid #e3e8ec; border-radius:6px; padding:8px; margin-top:4px; font-size:12.5px; color:#1d2a36; }
    .f{ border-top:1px solid #e3e8ec; padding:10px 14px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; } .f .sp{ flex:1; }
  </style>
  <div class="p">
    <div class="h"><b>Suave</b><button id="x" title="Sluiten">×</button></div>
    <div class="b">
      <div class="row">
        <button class="btn" id="paste">Plak lijst</button>
        <label class="c"><input type="checkbox" id="test"> Testrun (niets versturen of wijzigen)</label>
      </div>
      <div class="muted" style="margin-top:6px">Plakken lukt niet? Plak de lijst hieronder met Ctrl+V.</div>
      <textarea id="manual" placeholder="Hier plakken (Ctrl+V)…"></textarea>
      <div id="info"></div>
      <div id="notes"></div>
      <div id="list"></div>
    </div>
    <div class="f">
      <span id="count" class="muted"></span><span class="sp"></span>
      <button class="btn sec" id="report" disabled>Rapport</button>
      <button class="btn red" id="stop" hidden>Stoppen</button>
      <button class="btn" id="send" disabled>Versturen</button>
    </div>
  </div>`;
  document.body.appendChild(host);
  const $ = id => root.getElementById(id);
  const info = (h, c) => { $("info").innerHTML = h ? `<div class="msg ${c || ""}">${h}</div>` : ""; };

  // ---------- Intercom (same requests the inbox itself makes) ----------
  const csrf = () => (document.querySelector("meta[name=csrf-token]") || {}).content || "";
  async function ic(method, path, body){
    const r = await fetch(path, { method, credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "X-CSRF-Token": csrf() },
      body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch(e){}
    if (!r.ok){
      const m = j && (j.errors ? (j.errors[0] && (j.errors[0].message || j.errors[0])) : j.message);
      throw new Error("Intercom " + r.status + (m ? ": " + m : ""));
    }
    return j || {};
  }
  async function findContact(email){
    const j = await ic("POST", "/ember/users/search.json", { app_id: APP_ID,
      predicates: [{ attribute: "email", comparison: "eq", value: email, type: "string" }], page: 1, per_page: 5, include_count: false });
    return (j.users || [])[0] || null;
  }
  async function createContact(p){
    const j = await ic("POST", "/ember/users", { user_id: "", app_id: APP_ID, name: p.name || "", name_masked: false, role: "user_role",
      email: p.email, email_masked: false, phone: p.phone || "", phone_masked: false, whatsapp_number_masked: false,
      recent_page_views: [], user_event_summaries: [], segment_ids: [], taggings: [] });
    if (!j.user || !j.user.id) throw new Error("Intercom kon het contact niet aanmaken");
    return j.user;
  }
  async function setAttr(id, attr, value){
    return ic("PUT", "/ember/user_attributes/" + id, { app_id: APP_ID, id, attribute_identifier: attr, attribute_value: value, attribute_belongs_to_type: "user" });
  }
  const html = s => esc(s).replace(/\n/g, "<br />");
  function recipients(id){ return { to: { ids: [id], emails: [] }, cc: { ids: [], emails: [] }, bcc: { ids: [], emails: [] } }; }
  async function sendWhatsApp(id, t, p){
    return ic("POST", "/ember/users/send_support_conversation.json", {
      type: 115, admin_assignee_id: ADMIN_ID, team_assignee_id: 0, sender_id: String(ADMIN_ID), sender_type: 0,
      recipients: recipients(id), user_ids: [id],
      data: { whatsapp: { integration_id: WA_INTEGRATION_ID, template_name: t.wa, template_language: "en",
        template_components: [{ type: "body", parameters: t.params(p).map(text => ({ type: "text", text })) }] } },
      app_id: APP_ID,
      blocks: [{ type: "subheading", text: html(t.title) }, { type: "paragraph", text: html(t.text(p)), class: "no-margin" }]
    });
  }
  async function sendEmail(id, t, p){
    return ic("POST", "/ember/users/send_support_conversation.json", {
      type: 8, subject: t.title, admin_assignee_id: ADMIN_ID, team_assignee_id: 0, sender_id: EMAIL_SENDER_ID, sender_type: 3,
      recipients: recipients(id), user_ids: [id], app_id: APP_ID,
      blocks: t.text(p).split(/\n{2,}/).map(par => ({ type: "paragraph", text: html(par), class: "no-margin" }))
    });
  }
  function normPhone(raw){
    // Keep a number that already has a country code (+… or 00…); otherwise it is Aruban: add +297.
    const t = String(raw || "").trim();
    let d = t.replace(/\D/g, "");
    if (!d) return "";
    if (t.includes("+")) return "+" + d;
    if (d.startsWith("00")) return "+" + d.slice(2);
    if (d.startsWith("297") && d.length === 10) return "+" + d;
    return "+297" + d.replace(/^0+/, "");
  }

  // ---------- admin notes: tell the Collection Agency Check page who got a message; it adds the note in Suave admin ----------
  const SITE = "https://suave.davidadvice.uk";
  const N = { wait: new Map(), ok: 0, err: "" };
  function noteSent(p, how){
    if (!S.notes || !/^\d+$/.test(String(p.user_id || ""))) return;
    const row = { k: S.notes.id + ":" + p.user_id, id: String(p.user_id), how, g: S.notes.group, tpl: TEMPLATES[p.tpl].key, days: p.days, amount: p.amount, at: new Date().toISOString() };
    N.wait.set(row.k, row); postNotes([row]);
  }
  function postNotes(rows){ try { if (window.opener && rows.length) window.opener.postMessage({ type: "suave-ic-sent", rows }, SITE); } catch(e){} }
  function drawNotes(){
    if (!N.ok && !N.wait.size) return;
    $("notes").innerHTML = `<div class="msg ${N.wait.size ? "" : "good"}">Notities in Suave admin: <b>${N.ok}</b> opgeslagen${N.wait.size ? `, <b>${N.wait.size}</b> nog niet${N.err ? " (" + esc(N.err) + ")" : ""}. <button class="btn sec" id="noteGo">Notities opslaan</button>` : "."}</div>`;
    const b = $("noteGo");
    // Opens the Collection Agency Check page with the missing notes (only ids and amounts, no names).
    if (b) b.addEventListener("click", () => window.open(SITE + "/collection-agency#ic-notes=" + encodeURIComponent(JSON.stringify([...N.wait.values()])), "_blank"));
  }
  window.addEventListener("message", e => {
    if (e.origin !== SITE || !e.data || e.data.type !== "suave-ic-noted") return;
    (Array.isArray(e.data.done) ? e.data.done : []).forEach(k => { if (N.wait.delete(k)) N.ok++; });
    N.err = String(e.data.error || ""); if (!S.running) drawNotes();
  });

  // ---------- list ----------
  function tplOf(days){ return TEMPLATES.findIndex(t => days >= t.min && days <= t.max); }
  function recently(p){ const l = S.log[(p.user_id || p.email) + ":" + p.tpl]; return l && (Date.now() - new Date(l).getTime()) < 7 * 864e5; }
  function load(text){
    text = String(text || "").trim();
    if (!text.startsWith("SUAVE-HERINNERINGEN:")) { info("Dit is geen lijst van <b>Suave</b>, de <b>Collection Agency Check</b> of de <b>Fraude Contacten</b>-pagina. Klik daar eerst op <b>Kopieer voor Intercom</b>.", "err"); return; }
    let data; try { data = JSON.parse(text.slice(20)); } catch(e){ info("De lijst is niet compleet gekopieerd. Probeer opnieuw.", "err"); return; }
    const fraud = data.kind === "fraude";
    S.notes = data.kind === "agency-check" && data.id ? { id: String(data.id), group: String(data.group || "rem") } : null;
    S.rows = (data.rows || []).map(r => {
      const name = String(r.name || "").trim();
      const w = name.split(" ")[0] || "";
      const p = { ...r, first: w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : "there", phone: normPhone(r.phone), status: "", open: false };
      p.email = String(p.email || "").trim().toLowerCase();
      // Fraud list amounts are entered in US$; messages use Aruban florin at 1.79.
      if (fraud){ p.usd = (Number(p.amount) || 0).toFixed(2); p.amount = ((Number(p.amount) || 0) * 1.79).toFixed(2); }
      else p.amount = (Number(p.amount) || 0).toFixed(2);
      p.days = Number(p.days) || 0;
      // A list from the Collection Agency Check page may ask for a specific template (e.g. the final notice).
      const forced = r.tpl ? TEMPLATES.findIndex(t => t.key === r.tpl) : -1;
      p.tpl = fraud ? TEMPLATES.findIndex(t => t.key === "fraude") : (forced >= 0 ? forced : tplOf(p.days));
      p.on = p.tpl >= 0 && !recently(p);
      return p;
    }).sort((a, b) => (b.days - a.days) || (Number(b.amount) - Number(a.amount)));  // most past due first
    const age = data.at ? Math.round((Date.now() - new Date(data.at).getTime()) / 60000) : 0;
    S.rows = S.rows.filter(p => p.email);
    info(`${S.rows.length} ${fraud ? "fraude-contacten" : "klanten"} geladen${age > 60 ? ` (lijst is ${Math.round(age / 60)} uur oud — haal hem liever opnieuw op)` : ""}.`, age > 60 ? "" : "good");
    $("manual").value = "";
    render();
  }
  $("paste").addEventListener("click", async () => {
    try { load(await navigator.clipboard.readText()); }
    catch(e){ info("Chrome liet plakken niet toe. Plak de lijst in het vak hieronder met Ctrl+V.", "err"); $("manual").focus(); }
  });
  $("manual").addEventListener("paste", e => { setTimeout(() => load($("manual").value), 0); });
  $("manual").addEventListener("change", () => { if ($("manual").value.trim()) load($("manual").value); });

  function render(){
    const rows = S.rows;
    $("list").innerHTML = !rows.length ? "" : `<table>
      <thead><tr><th><input type="checkbox" id="all"></th><th>Naam</th><th class="r">Dagen</th><th class="r">Afl.</th><th>Template</th><th></th></tr></thead>
      <tbody>${rows.map((p, i) => { const t = TEMPLATES[p.tpl]; return `<tr>
        <td><input type="checkbox" data-on="${i}" ${p.on ? "checked" : ""} ${p.tpl < 0 ? "disabled" : ""}></td>
        <td class="n" data-open="${i}">${esc(p.name || p.email)}<div class="muted">${esc(p.email)} · ${esc(p.phone || "geen telefoon → e-mail")}${recently(p) ? " · al gestuurd deze week" : ""}</div>
          ${p.open && t ? `<div class="prev"><b>${esc(t.title)}</b>\n\n${esc(t.text(p))}</div>` : ""}</td>
        <td class="r">${t && t.key === "fraude" ? "–" : p.days}</td><td class="r">${esc(p.amount)}${p.usd ? `<div class="muted">$${esc(p.usd)}</div>` : ""}</td>
        <td>${t ? `<span class="pill b${p.tpl}">${esc(t.label)}</span>` : `<span class="muted">geen</span>`}</td>
        <td class="st ${/^(WhatsApp|E-mail|Test)/.test(p.status) ? "ok" : p.status ? "err" : ""}">${esc(p.status)}</td></tr>`; }).join("")}</tbody></table>`;
    root.querySelectorAll("[data-on]").forEach(el => el.addEventListener("change", () => { S.rows[+el.dataset.on].on = el.checked; count(); }));
    root.querySelectorAll("[data-open]").forEach(el => el.addEventListener("click", () => { const p = S.rows[+el.dataset.open]; p.open = !p.open; render(); }));
    const all = $("all"); if (all) all.addEventListener("change", e => { S.rows.forEach(p => { if (p.tpl >= 0) p.on = e.target.checked; }); render(); });
    count();
  }
  const selected = () => S.rows.filter(p => p.on && p.tpl >= 0);
  function count(){
    const n = selected().length;
    $("count").textContent = S.rows.length ? `${n} van ${S.rows.length} geselecteerd` : "";
    $("send").disabled = S.running || !n;
    $("send").textContent = $("test").checked ? `Testrun (${n})` : `Versturen (${n})`;
    $("report").disabled = !S.rows.length;
  }
  $("test").addEventListener("change", count);

  // ---------- send ----------
  $("send").addEventListener("click", async () => {
    const list = selected(), test = $("test").checked;
    if (!list.length) return;
    // Auto-send from the Collection Agency Check page: the user already confirmed there.
    const pre = S.autoConfirmed; S.autoConfirmed = false;
    if (!test && !pre && !confirm(`${list.length} klanten een herinnering sturen via Intercom (WhatsApp, of e-mail als dat niet kan)?`)) return;
    S.running = true; S.stop = false; $("stop").hidden = false; $("paste").disabled = true; count();
    let wa = 0, em = 0, bad = 0;
    for (const p of list){
      if (S.stop) break;
      const t = TEMPLATES[p.tpl];
      p.status = "Bezig…"; render();
      try {
        let c = await findContact(p.email);
        const notes = [];
        if (!c){
          if (test){ p.status = `Test: nieuw contact aanmaken, daarna ${t.key === "fraude" ? (p.phone ? "WhatsApp " + t.wa + " + e-mail" : "e-mail") : (p.phone ? "WhatsApp " + t.wa : "e-mail")}`; wa++; render(); continue; }
          c = await createContact(p); c._new = true; notes.push("nieuw contact");
        }
        if (!c._new && !c.name && p.name){ if (!test) await setAttr(c.id, "name", p.name); notes.push("naam"); }
        let phone = c.whatsapp_number || c.phone || "";
        if (!c._new && !c.phone && p.phone){ if (!test) await setAttr(c.id, "phone", p.phone); phone = p.phone; notes.push("telefoon"); }
        const added = notes.length ? ` (${notes.join(", ")}${c._new ? "" : " ingevuld"})` : "";
        if (test){ p.status = `Test: ${t.key === "fraude" ? (phone ? "WhatsApp " + t.wa + " + e-mail" : "e-mail") : (phone ? "WhatsApp " + t.wa : "e-mail")}${added}`; wa++; render(); continue; }
        let how = "";
        if (t.key === "fraude"){
          // Fraud users get both: the collection_template on WhatsApp (if there is a phone) and an email.
          const parts = [];
          if (phone){
            try { await sendWhatsApp(c.id, t, p); parts.push("WhatsApp"); wa++; }
            catch(e){ parts.push("WhatsApp mislukt (" + e.message + ")"); }
            await sleep(500);
          }
          await sendEmail(c.id, t, p); parts.push("e-mail"); em++;
          how = parts.join(" + ");
        } else if (phone){
          try { await sendWhatsApp(c.id, t, p); how = "WhatsApp"; wa++; }
          catch(e){ await sleep(500); await sendEmail(c.id, t, p); how = "E-mail (WhatsApp mislukt: " + e.message + ")"; em++; }
        } else { await sendEmail(c.id, t, p); how = "E-mail (geen telefoon)"; em++; }
        p.status = how + added; p.on = false;
        noteSent(p, /^WhatsApp/.test(how) ? "whatsapp" : "email");
        S.log[(p.user_id || p.email) + ":" + p.tpl] = new Date().toISOString(); put("log", S.log);
      } catch (e){ p.status = "Fout: " + (e.message || e); bad++; }
      render(); await sleep(1200);
    }
    S.running = false; $("stop").hidden = true; $("paste").disabled = false;
    info(test ? `Testrun klaar: ${wa} klanten zouden een bericht krijgen. Vink Testrun uit om echt te sturen.`
              : `Klaar: ${wa} via WhatsApp, ${em} via e-mail${bad ? ", " + bad + " niet gelukt" : ""}${S.stop ? " (gestopt)" : ""}.`, bad ? "err" : "good");
    count();
    if (!test && N.wait.size) setTimeout(() => { postNotes([...N.wait.values()]); setTimeout(drawNotes, 6000); }, 3000); else drawNotes();
  });
  $("stop").addEventListener("click", () => { S.stop = true; });

  $("report").addEventListener("click", () => {
    const q = v => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
    const lines = [["Naam","E-mail","Telefoon","User ID","Dagen te laat","Bedrag (Afl.)","Vervaldatum","Template","Resultaat"].map(q).join(";")]
      .concat(S.rows.map(p => [p.name, p.email, p.phone, p.user_id, p.days, String(p.amount).replace(".", ","), p.due, TEMPLATES[p.tpl] ? TEMPLATES[p.tpl].wa : "", p.status].map(q).join(";")));
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = "herinneringen-" + new Date().toISOString().slice(0, 10) + ".csv"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  $("x").addEventListener("click", () => { host.style.display = "none"; });
  window.__icVersturen = { show(){ host.style.display = ""; },
    // Load a list and start sending right away (the user already confirmed on the Collection Agency Check page).
    auto(text, confirmed){ host.style.display = ""; $("test").checked = false; load(text); S.autoConfirmed = !!confirmed;
      if (selected().length) setTimeout(() => $("send").click(), 400); else info("Niemand om te versturen (iedereen kreeg deze week al hetzelfde bericht).", "good"); },
    // When the bookmark is clicked: if the clipboard holds a list from the Collection Agency Check page
    // that was marked "send now" in the last 15 minutes (and not sent yet), start sending it immediately.
    async check(){
      let text = ""; try { text = String(await navigator.clipboard.readText() || "").trim(); } catch(e){ return; }
      if (!text.startsWith("SUAVE-HERINNERINGEN:")) return;
      let d; try { d = JSON.parse(text.slice(20)); } catch(e){ return; }
      if (!d.autostart || !d.id) return;
      const used = get("autoUsed", []);
      if (used.includes(d.id)) return;
      if (Date.now() - new Date(d.at).getTime() > 15 * 60000){ info("De lijst van de Agency Check is ouder dan 15 minuten. Klik daar opnieuw op de knop, of klik hier op <b>Plak lijst</b>.", "err"); return; }
      put("autoUsed", used.concat(d.id).slice(-50));
      window.__icVersturen.auto(text, true);
    } };
  window.__icVersturen.check();
}
function agencyCheck(){
  if (window.__agencyCheck){ window.__agencyCheck.show(); return; }
  if (!/paywithsuave\.com$/.test(location.hostname)){ alert("Open admin.paywithsuave.com first, then click Suave."); return; }
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    .p{ position:fixed; top:0; right:0; z-index:2147483647; width:420px; max-width:100vw; height:100vh; background:#fff; color:#1d2a36;
        font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; box-shadow:-8px 0 30px rgba(0,0,0,.18); display:flex; flex-direction:column; }
    .h{ display:flex; align-items:center; padding:12px 14px; background:#B42318; color:#fff; } .h b{ flex:1; font-size:15px; }
    .h button{ background:none; border:0; color:#fff; font-size:20px; cursor:pointer; }
    .b{ flex:1; overflow:auto; padding:14px; }
    .btn{ background:#B42318; color:#fff; border:0; border-radius:6px; padding:9px 14px; font:inherit; font-weight:600; cursor:pointer; }
    .btn:disabled{ opacity:.5; cursor:default; }
    .msg{ margin:10px 0; padding:8px 10px; border-radius:6px; background:#eef3f6; font-size:13px; }
    .msg.err{ background:#fdecea; color:#922; } .msg.good{ background:#e3f4f0; color:#1f6e60; }
    .bar{ height:8px; background:#edf1f4; border-radius:9px; overflow:hidden; margin-top:10px; } .bar div{ height:100%; width:0; background:#B42318; transition:width .3s; }
    .f{ border-top:1px solid #e3e8ec; padding:10px 14px; display:flex; gap:8px; }
  </style>
  <div class="p">
    <div class="h"><b>Agency Check</b><button id="x" title="Close">×</button></div>
    <div class="b"><div id="info"><div class="msg">Click <b>Read list</b> to read the past due list, every user's loans and their last payment. The first read takes a few minutes; after that only changed users are read again (about 1 minute).</div></div><div class="bar"><div id="prog"></div></div></div>
    <div class="f"><button class="btn" id="load">Read list</button><button class="btn" id="copy" disabled>Copy for analysis</button></div>
  </div>`;
  document.body.appendChild(host);
  const $ = id => root.getElementById(id);
  const info = (h, c) => { $("info").innerHTML = `<div class="msg ${c || ""}">${h}</div>`; };
  function token(){ let t = localStorage.getItem("accessToken") || ""; try { const p = JSON.parse(t); if (typeof p === "string") t = p; } catch(e){} return t; }
  const H = () => ({ "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + token() });
  const num = s => +String(s == null ? 0 : s).replace(/,/g, "") || 0;
  // Opened from the Collection Agency page ("Connect auto-read")? Hand the admin login to that page, so Cloudflare can read Suave every morning.
  if (window.opener && token()){
    ["https://suave.davidadvice.uk", "https://perezabimael01-boop.github.io"].forEach(o => { try { window.opener.postMessage({ type: "suave-agency-token", token: token() }, o); } catch(e){} });
    info("Connecting automatic morning updates… <br>When the Collection Agency page says <b>Connected</b>, you can close this tab.");
    window.addEventListener("message", e => { if (e.data && e.data.type === "suave-agency-connected" && /^https:\/\/(suave\.davidadvice\.uk|perezabimael01-boop\.github\.io)$/.test(e.origin)) info("✔ Connected. The Collection Agency list now updates by itself every morning. You can close this tab.", "good"); });
  }
  let out = null;

  $("load").addEventListener("click", async () => {
    $("load").disabled = true; $("copy").disabled = true;
    try {
      info("Reading the past due list…");
      const r = await fetch("/api/v1/admin/past-due-by-country", { method: "POST", headers: H(), body: "{}" });
      if (r.status === 401) throw new Error("You are not logged in to Suave (anymore). Log in again.");
      if (!r.ok) throw new Error("Suave returned error " + r.status + ".");
      const pj = await r.json();
      const seen = new Set(), list = [];
      ((pj.data && pj.data.dataPastDue) || []).forEach(b => (b.datas || []).forEach(x => {
        const u = x.user || {}; if (!u.id || seen.has(u.id)) return; seen.add(u.id);
        list.push({ id: u.id, name: u.name, email: String(u.email || "").trim().toLowerCase(), cty: u.market_code, dpd: +x.diff || 0, pd: num(x.total_past_due), notes: +x.notes_count || 0, stripe: x.stripe_subscription_ended ? 1 : 0, blocked: u.blocked ? 1 : 0, phone: u.phone_number ? String(u.phone_code || "") + String(u.phone_number) : "" });
      }));
      const today = new Date().toISOString().slice(0, 10), d30 = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), d90 = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10), d180 = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
      let i = 0, done = 0, fails = 0, reused = 0;
      let queue = list;
      // Cache (kept in this admin browser): account + payment details per user. Reused when the past due amount did not change
      // since the last read (no payment and no new installment) and the read is less than 7 days old – that is what makes a list fast.
      const CK = "suave.agencyCheck.cache.v1"; let cache = {};
      try { cache = JSON.parse(localStorage.getItem(CK) || "{}") || {}; } catch(e){ cache = {}; }
      const t0 = Date.now(), WEEK = 7 * 864e5;
      // Stripe customer ID (cus_…), for the link to the customer in Stripe
      const sidOf = o => { if (!o) return ""; const c = [o.stripe_id, o.user && o.user.stripe_id, o.method_default && o.method_default.customer]; return c.find(x => /^cus_[A-Za-z0-9]+$/.test(String(x || ""))) || ""; };
      // Read one user's account + payment details (the slow call) into a compact, date-independent record
      async function readDetail(id){
        let j = null;
        for (let t = 0; t < 3 && !(j && j.data && typeof j.data === "object" && Object.keys(j.data).length); t++){
          if (t) await new Promise(r => setTimeout(r, 1500 * t));
          try { const r = await fetch("/api/v1/admin/manage-user/detail/" + id, { method: "POST", headers: H(), body: "{}" }); j = r.ok ? await r.json() : null; } catch(e){ j = null; }
        }
        if (!(j && j.data && typeof j.data === "object" && Object.keys(j.data).length)) throw new Error("detail not read");
        const dd = j.data, D = { paid: 0, tot: 0, pays: [], fails: [], done: 0, onTime: 0, paidN: 0, late30: 0, left: 0, firstDue: [], inst: 0, decl: "", declAt: "" };
        const slips = [].concat(dd.payslip || [], dd.payslip_past || []);
        D.emp = slips.some(x => x && x.company_name) ? 1 : 0;
        D.phoneStr = dd.phone_number ? String(dd.phone_code || "") + String(dd.phone_number) : "";
        D.smallClaim = dd.has_small_claim ? 1 : 0;
        D.since = String(dd.created_at || "").slice(0, 10);
        D.sid = sidOf(dd);
        if (!D.sid) try { const r = await fetch("/api/v1/admin/manage-user/" + id, { method: "POST", headers: H(), body: "{}" }); if (r.ok) D.sid = sidOf((await r.json()).data); } catch(e){}
        const cd = dd.method_default && dd.method_default.card;
        D.noCard = cd ? 0 : 1; D.cardYm = cd && cd.exp_year ? +cd.exp_year * 100 + +cd.exp_month : 0;
        const appr = slips.filter(x => x && /approv/i.test(x.status_name || "")).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
        if (appr){ D.slip = String(appr.created_at || "").slice(0, 10); const sal = num(appr.textractPayslip && (appr.textractPayslip.salary || appr.textractPayslip.salary_declared)); if (sal > 0) D.sal = Math.round(sal); }
        (dd.payment_history || []).forEach(pl => {
          if (pl.is_completed || pl.is_paid_off) D.done++;
          const ms = (pl.payment_monthly || []).filter(m => !m.is_canceled);
          D.paid += ms.filter(m => m.status === 1).length; D.tot += ms.length;
          if (!pl.is_completed && !pl.is_paid_off && !pl.is_canceled){ /* principal + interest come from the loan tape; here only the next installment */ const nx = ms.find(m => m.status !== 1); if (nx) D.inst += num(nx.amount); D.left += ms.filter(m => m.status !== 1).length; const f1 = ms.slice().sort((a, b) => String(a.payable_date).localeCompare(String(b.payable_date)))[0]; if (f1 && f1.status !== 1 && f1.payable_date) D.firstDue.push(String(f1.payable_date).slice(0, 10)); }
          ms.forEach(m => {
            if (m.status === 1 && m.payment_date){ D.pays.push([String(m.payment_date).slice(0, 10), num(m.amount)]); if (m.payable_date){ const late = (new Date(m.payment_date) - new Date(m.payable_date)) / 864e5; D.paidN++; if (late <= 7) D.onTime++; if (late > 30) D.late30++; } }
            if (m.status === -1) D.fails.push(String(m.updated_at || "").slice(0, 10));
            if (m.status === -1 && m.decline_code && String(m.updated_at || "") >= D.declAt){ D.decl = String(m.decline_code).slice(0, 40); D.declAt = String(m.updated_at || ""); }
          });
        });
        D.fails = D.fails.filter(x => x >= d180);
        return D;
      }
      // Loan tape (Suave admin → Loan tape): principal balance, interest balance and the history of every loan of this user (fast call, always fresh).
      async function readTape(email){
        const lt = { n: 0, open: 0, done: 0, paid: 0, months: 0, ia: 0, op: 0, ib: 0, first: "", got: 0 };
        if (!email) return lt;
        try {
          const lj = await (await fetch("/api/v1/admin/subscription/list", { method: "POST", headers: H(), body: JSON.stringify({ search: email }) })).json();
          (lj.data || []).filter(x => String(x.email || "").trim().toLowerCase() === email).forEach(x => {
            const st = String(x.status || "").toLowerCase(); if (/cancel/.test(st)) return;
            const N = parseInt(x.months) || 0, pc = Math.min(+x.paid_count || 0, N || 1e9);
            lt.n++; lt.paid += pc; lt.months += N; lt.ia += num(x.interest);
            const sd = String(x.start_date || "").slice(0, 10); if (sd && (!lt.first || sd < lt.first)) lt.first = sd;
            if (st === "active" || st === "collection"){
              lt.open++;
              lt.got = 1; lt.op += num(x.principal_balance); lt.ib += num(x.interest_balance); // straight from the loan tape – never calculated
            } else if ((N && pc >= N) || /complet|paid|finish|closed/.test(st)) lt.done++;
          });
        } catch(e){}
        return lt;
      }
      async function worker(){
        while (i < queue.length){
          const u = queue[i++]; delete u.detailFailed;
          const c = cache[u.id], fresh = c && c.D && c.D.sid && Math.abs(num(c.pd) - u.pd) < 0.01 && (Date.now() - (c.at || 0)) < WEEK && queue === list;
          let D = null;
          const [dRes, lt] = await Promise.all([fresh ? Promise.resolve(c.D) : readDetail(u.id).catch(() => null), readTape(u.email)]);
          if (dRes){ D = dRes; if (fresh) reused++; else cache[u.id] = { pd: u.pd, at: Date.now(), D }; }
          else { fails++; u.detailFailed = 1; }
          // date-dependent figures are always recalculated from the (cached or fresh) payment list
          let last = "", a30 = 0, a90 = 0, lastAmt = 0; const m6 = new Set();
          const P = D ? D.pays.filter(x => x[0] && x[0] <= today) : [];
          P.forEach(([d, a]) => { if (d > last) last = d; if (d >= d30) a30 += a; if (d >= d90) a90 += a; if (d >= d180) m6.add(d.slice(0, 7)); });
          P.forEach(([d, a]) => { if (d === last) lastAmt += a; });
          const nw = new Date(), ymNow = nw.getFullYear() * 100 + nw.getMonth() + 1;
          u.sid = D && D.sid || "";
          if (D && D.phoneStr) u.phone = D.phoneStr; else if (!u.phone) u.phone = "";
          const op = lt.op, rem = lt.op + lt.ib;   // principal balance + interest balance from the loan tape (Suave admin → Loan tape)
          u.lt = { n: lt.n, open: lt.open, done: lt.done, paid: lt.paid, months: lt.months, ia: Math.round(lt.ia), ib: Math.round(lt.ib * 100) / 100, first: lt.first, src: lt.got ? "tape" : "missing" };
          Object.assign(u, { op: Math.round(op * 100) / 100, rem: Math.round(Math.max(rem, op) * 100) / 100, paid: D ? D.paid : 0, tot: D ? D.tot : 0, last, lastAmt: Math.round(lastAmt * 100) / 100, a30: Math.round(a30 * 100) / 100, a90: Math.round(a90 * 100) / 100,
            sig: D ? { done: D.done, ontime: D.paidN ? Math.round(100 * D.onTime / D.paidN) / 100 : null, emp: D.emp, phone: D.phoneStr ? 1 : 0, since: D.since, cardExp: D.cardYm && D.cardYm < ymNow ? 1 : 0, noCard: D.noCard, decl: D.decl, sal: D.sal || null, slip: D.slip || "", inst: Math.round(D.inst || 0), fails90: D.fails.filter(x => x >= d90).length, late30: D.late30, left: D.left, firstMissed: D.firstDue.some(x => x < today) ? 1 : 0, m6: m6.size, smallClaim: D.smallClaim || 0 }
                   : { done: 0, ontime: null, emp: 0, phone: u.phone ? 1 : 0, since: "", cardExp: 0, noCard: 0, decl: "", sal: null, slip: "", inst: 0, fails90: 0, late30: 0, left: 0, firstMissed: 0, m6: 0, smallClaim: 0 } });
          done++; info(`Reading loans & payments: ${done} of ${list.length} users${reused ? ` (${reused} unchanged, from the last read)` : ""}… ${Math.round((Date.now() - t0) / 1000)} s`); $("prog").style.width = (100 * done / list.length) + "%";
        }
      }
      await Promise.all(Array.from({ length: 12 }, worker));
      // Second pass, one at a time: users whose account/payments could not be read (busy server) – never leave them as "never paid"
      const again = list.filter(u => u.detailFailed);
      if (again.length){ info(`Reading ${again.length} users again that failed the first time…`); await new Promise(r => setTimeout(r, 3000)); queue = again; i = 0; fails = 0; done = list.length - again.length; await worker(); }
      // keep the cache small: only users on today's list
      try { const keep = {}; list.forEach(u => { if (cache[u.id]) keep[u.id] = cache[u.id]; }); localStorage.setItem(CK, JSON.stringify(keep)); } catch(e){}
      out = JSON.stringify({ kind: "suave-agency-check", at: new Date().toISOString(), users: list });
      info(`Done in ${Math.round((Date.now() - t0) / 1000)} s: ${list.length} users read${reused ? ` (${reused} unchanged since the last read)` : ""}${fails ? ` (${fails} could not be read)` : ""}. Click <b>Copy for analysis</b>, then click <b>Paste list</b> on the Collection Agency Check page.`, "good");
      $("copy").disabled = false;
    } catch(e){ info(e.message, "err"); }
    $("load").disabled = false;
  });
  $("copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(out); info("Copied. Now click <b>Paste list</b> on the Collection Agency Check page.", "good"); }
    catch(e){ info("Copying failed – click Copy for analysis again.", "err"); }
  });
  $("x").addEventListener("click", () => { host.style.display = "none"; });
  window.__agencyCheck = { show(){ host.style.display = ""; } };
}
function suaveBoeker(){
(() => {
if (window.__suaveBooker) { window.__suaveBooker.show(); return; }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const vis = el => {
if (!el) return false;
const r = el.getBoundingClientRect();
return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
};
const txt = el => (el.innerText || el.value || "").trim();
const BTN = "button, a.vs-button, .vs-button, [type=submit], [role=button]";
const findBtn = (re, root = document) => [...root.querySelectorAll(BTN)].find(b => vis(b) && re.test(txt(b)));
const findAny = (re, sel) => {
const all = [...document.querySelectorAll(sel)].filter(e => vis(e) && re.test(txt(e)));
const deepest = all.find(e => !all.some(o => o !== e && e.contains(o)));
return deepest ? (deepest.closest("a, button") || deepest) : null;
};
async function waitFor(fn, timeout = 8000, every = 250) {
const end = Date.now() + timeout;
while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(every); }
return null;
}
const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
function setValue(el, v) {
el.focus();
valueSetter.call(el, v);
el.dispatchEvent(new Event("input", { bubbles: true }));
el.dispatchEvent(new Event("change", { bubbles: true }));
}
function pressKey(el, key) {
const code = key === "Enter" ? 13 : 27;
for (const t of ["keydown", "keypress", "keyup"])
el.dispatchEvent(new KeyboardEvent(t, { key, code: key, keyCode: code, which: code, bubbles: true }));
}
const money = a => Number(a).toLocaleString("nl-NL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
class Fail extends Error { constructor(status, note) { super(note); this.status = status; } }
async function inflate(bytes) {
const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
return new Uint8Array(await new Response(s).arrayBuffer());
}
async function unzip(buf) {
const dv = new DataView(buf), u8 = new Uint8Array(buf), td = new TextDecoder();
let e = -1;
for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--)
if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
if (e < 0) throw new Error("Dit is geen geldig Excel-bestand (.xlsx).");
const count = dv.getUint16(e + 10, true);
let off = dv.getUint32(e + 16, true);
const files = {};
for (let k = 0; k < count; k++) {
const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
const nlen = dv.getUint16(off + 28, true), xlen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
const loff = dv.getUint32(off + 42, true);
files[td.decode(u8.subarray(off + 46, off + 46 + nlen))] = { method, csize, loff };
off += 46 + nlen + xlen + clen;
}
return {
names: Object.keys(files),
async read(name) {
const f = files[name];
if (!f) return null;
const start = f.loff + 30 + dv.getUint16(f.loff + 26, true) + dv.getUint16(f.loff + 28, true);
const data = u8.subarray(start, start + f.csize);
return td.decode(f.method === 0 ? data : await inflate(data));
},
};
}
const xml = s => new DOMParser().parseFromString(s, "application/xml");
const colIndex = ref => { let n = 0; for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
async function readXlsx(file) {
if (/\.xls$/i.test(file.name)) throw new Error("Oud .xls-formaat: sla het bestand in Excel op als .xlsx.");
const z = await unzip(await file.arrayBuffer());
const ss = await z.read("xl/sharedStrings.xml");
const strings = ss ? [...xml(ss).getElementsByTagName("si")].map(si => [...si.getElementsByTagName("t")].map(t => t.textContent).join("")) : [];
const sheet = z.names.includes("xl/worksheets/sheet1.xml") ? "xl/worksheets/sheet1.xml"
: z.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
if (!sheet) throw new Error("Geen werkblad gevonden in dit bestand.");
const rows = [];
for (const row of xml(await z.read(sheet)).getElementsByTagName("row")) {
const vals = [];
for (const c of row.getElementsByTagName("c")) {
const t = c.getAttribute("t"), v = c.getElementsByTagName("v")[0];
let val = null;
if (t === "s") val = strings[Number(v?.textContent)] ?? "";
else if (t === "inlineStr") val = [...c.getElementsByTagName("t")].map(x => x.textContent).join("");
else if (t === "str" || t === "b" || t === "e") val = v ? v.textContent : null;
else if (v) val = Number(v.textContent);
vals[colIndex(c.getAttribute("r") || "A")] = val;
}
rows.push(vals);
}
return rows;
}
const COLS = { dossier: "Ons dossier", amount: "Saldo af te dragen", date: "Datum van betaling", name: "Debiteur", ref: "Uw referentie" };
const fmtDossier = v => typeof v === "number" ? v.toFixed(5) : String(v).trim();
function fmtAmount(v) {
if (typeof v === "number") return v.toFixed(2);
let s = String(v).replace(/AWG|€|\s/g, "");
s = s.includes(",") && s.includes(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(",", ".");
const n = parseFloat(s);
return isNaN(n) ? null : n.toFixed(2);
}
const fmtDate = v => typeof v === "number"
? new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10)
: (v == null ? "" : String(v));
async function readPayments(file) {
const rows = await readXlsx(file);
const h = rows.findIndex(r => r && r.some(c => typeof c === "string" && c.trim() === COLS.dossier));
if (h < 0) throw new Error(`Kolom "${COLS.dossier}" niet gevonden in dit bestand.`);
const head = rows[h].map(c => (typeof c === "string" ? c.trim() : c));
const col = name => head.indexOf(name);
if (col(COLS.amount) < 0) throw new Error(`Kolom "${COLS.amount}" niet gevonden in dit bestand.`);
const list = [];
for (const r of rows.slice(h + 1)) {
if (!r) continue;
const d = r[col(COLS.dossier)], a = r[col(COLS.amount)];
if (d == null || d === "" || a == null || a === "") continue;      // slaat de TOTAAL-regel over
const amount = fmtAmount(a);
if (amount === null) continue;
list.push({
dossier: fmtDossier(d), amount, date: fmtDate(r[col(COLS.date)]),
name: r[col(COLS.name)] || "", ref: r[col(COLS.ref)] || "", status: "pending", note: "",
});
}
if (!list.length) throw new Error("Geen betalingen gevonden in dit bestand.");
return list;
}
const SEARCH = "input[placeholder='Search' i], input[placeholder='Zoeken' i], header.header-table .vs-con-input input";
const DIALOG = ".vs-popup, .vs-dialog, [role=dialog], .modal-dialog";
const listReady = () =>
[...document.querySelectorAll("h1, h2, h3, h4, h5, h6, div, span, p")].some(e => vis(e) && /^\s*deurwaarder list\s*$/i.test(e.innerText || ""))
&& [...document.querySelectorAll(SEARCH)].some(vis);
const searchBox = () => [...document.querySelectorAll(SEARCH)].find(vis);
const openDialog = () => [...document.querySelectorAll(DIALOG)].filter(vis).pop();
async function ensureList() {
if (listReady()) return;
let tab = findBtn(/^deurwaarder$/i) || findAny(/^deurwaarder$/i, "a, li, [role=tab]");
if (!tab) {
const loan = findAny(/^loan tape$/i, "a, li, button, span");
if (loan) { loan.click(); await sleep(1500); }
tab = await waitFor(() => findBtn(/^deurwaarder$/i) || findAny(/^deurwaarder$/i, "a, li, [role=tab]"), 5000);
}
if (tab) { tab.click(); if (await waitFor(listReady, 8000, 400)) return; }
throw new Fail("stop", "De Deurwaarder-lijst staat niet open. Open in Suave: Loan tape → Deurwaarder, en druk opnieuw op Start.");
}
async function chooseList(name) {
const b = findBtn(name === "Suave" ? /^suave$/i : /^my\s*co[mn]puter$/i);
if (!b) return false;
b.click();
await sleep(1500);
return true;
}
function matchRows(d) {
const re = new RegExp(`(^|[^0-9A-Za-z])${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^0-9A-Za-z])`);
return [...document.querySelectorAll("tbody tr")].filter(r => vis(r) && re.test(r.innerText));
}
async function search(d) {
const box = searchBox();
if (!box) return -1;
setValue(box, d);
pressKey(box, "Enter");
const sb = findBtn(/^(search|zoeken)$/i);
if (sb) sb.click();
if (!(await waitFor(() => matchRows(d).length, 8000, 400))) return 0;
await sleep(500);
return matchRows(d).length;
}
async function closeDialog(dlg) {
pressKey(document.activeElement || document.body, "Escape");
pressKey(document, "Escape");
await sleep(300);
if (vis(dlg)) {
const c = findBtn(/^(cancel|annuleren|sluiten|close)$/i, dlg) || dlg.querySelector(".vs-popup--close, .close, [aria-label=Close]");
if (c) c.click();
}
await waitFor(() => !vis(dlg), 4000);
}
async function bookOne(p, opts) {
await ensureList();
let n = 0, where = "";
for (const list of ["Suave", "Myconputer"]) {
const switched = await chooseList(list);
if (!switched && list === "Myconputer") break;
n = await search(p.dossier);
if (n === -1) throw new Fail("failed", "Zoekvak van de Deurwaarder-lijst niet gevonden");
if (n > 0) { where = list; break; }
}
if (!n) throw new Fail("not_found", `Niet gevonden in Suave en Myconputer (gezocht op ${p.dossier})`);
if (n > 1) throw new Fail("failed", `${n} regels gevonden voor ${p.dossier} in ${where}, niet geboekt om fouten te voorkomen`);
const row = matchRows(p.dossier)[0];
const add = findBtn(/^(add|toevoegen|\+)$/i, row);
if (!add) throw new Fail("failed", `Gevonden in ${where}, maar de add-knop niet`);
const before = openDialog();
add.click();
const dlg = await waitFor(() => { const d = openDialog(); return d && d !== before ? d : null; }, 8000);
if (!dlg) throw new Fail("failed", `Op add geklikt (${where}), maar er kwam geen popup`);
await sleep(300);
const input = [...dlg.querySelectorAll("input")].find(i => vis(i) && !/checkbox|radio|hidden|file|button|submit/i.test(i.type));
if (!input) { await closeDialog(dlg); throw new Fail("failed", "Popup geopend, maar geen bedragveld gevonden"); }
const amount = (input.type || "").toLowerCase() === "number" ? p.amount : p.amount.replace(".", ",");
setValue(input, amount);
await sleep(300);
if (opts.dryRun) { await sleep(700); await closeDialog(dlg); return { status: "test", note: `Ingevuld in ${where} (${amount}), OK niet gedrukt` }; }
if (opts.confirmEach) {
const choice = await askConfirm(p, where, amount);
if (choice === "skip") { await closeDialog(dlg); return { status: "failed", note: "Overgeslagen door jou" }; }
if (choice === "stop") { await closeDialog(dlg); throw new Fail("stop", "Gestopt"); }
if (!vis(dlg)) return { status: "check", note: "De popup was al gesloten. Controleer dit dossier in Suave." };
}
const ok = findBtn(/^ok$/i, dlg) || dlg.querySelector(".vs-dialog-accept-button");
if (!ok) throw new Fail("failed", "Bedrag ingevuld, maar de OK-knop niet gevonden (popup staat nog open)");
ok.click();
if (!(await waitFor(() => !vis(dlg), 10000))) return { status: "check", note: "OK geklikt, maar de popup bleef open. Controleer dit dossier in Suave." };
await sleep(600);
return { status: "booked", note: `Geboekt in ${where}` };
}
const host = document.createElement("div");
host.id = "suave-booker-host";
host.style.cssText = "position:fixed;top:12px;right:12px;z-index:2147483647;";
const root = host.attachShadow({ mode: "open" });
document.body.appendChild(host);
root.innerHTML = `
<style>
*{box-sizing:border-box}
.panel{width:380px;max-height:calc(100vh - 24px);display:flex;flex-direction:column;background:#FFFDF6;color:#232A3B;
border:1px solid #DED2AE;border-radius:10px;box-shadow:0 18px 40px -16px rgba(35,42,59,.45);
font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overflow:hidden}
.head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;background:#6B4A86;color:#FFFDF6}
.head b{font-family:Georgia,serif;font-size:16px}
.head button{background:transparent;border:0;color:#FFFDF6;font-size:18px;cursor:pointer;padding:0 6px;line-height:1}
.body{padding:14px;overflow:auto}
.min .body{display:none}
label.file{display:block;border:2px dashed #DED2AE;border-radius:8px;padding:14px;text-align:center;cursor:pointer}
label.file:hover{border-color:#6B4A86;background:#EEE7F3}
label.file input{position:absolute;width:1px;height:1px;opacity:0}
.sub{color:#5B6178;font-size:12.5px}
.opts{margin:12px 0;display:grid;gap:6px}
.opts label{display:flex;gap:8px;align-items:center;font-size:13.5px}
.opts input{accent-color:#6B4A86;width:16px;height:16px}
.btns{display:flex;gap:8px}
.btn{flex:1;font:inherit;font-weight:700;border-radius:6px;padding:9px 12px;cursor:pointer;border:1px solid #6B4A86;background:#6B4A86;color:#FFFDF6}
.btn.ghost{background:transparent;color:#6B4A86}
.btn:disabled{opacity:.4;cursor:not-allowed}
.msg{margin-top:10px;padding:9px 11px;border-radius:6px;background:#F6E6E1;color:#B0472E;font-weight:600;font-size:13px}
.ask{margin-top:12px;padding:12px;border:2px solid #6B4A86;border-radius:8px;background:#EEE7F3}
.ask p{margin:0 0 10px}
.state{margin:14px 0 6px;font-weight:600}
.bar{display:flex;height:8px;border-radius:4px;overflow:hidden;background:#E7DFC7;margin-bottom:8px}
.bar i{display:block;height:100%}
.counts{display:flex;gap:10px;flex-wrap:wrap;font-size:12.5px;margin-bottom:8px}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:4px}
.rows{border:1px solid #DED2AE;border-radius:8px;background:#fff;max-height:300px;overflow:auto}
.row{padding:7px 10px;border-bottom:1px solid #EFE8D3;font-size:12.5px}
.row:last-child{border-bottom:0}
.row.now{background:#EEE7F3}
.top{display:flex;justify-content:space-between;gap:8px}
.pill{font-weight:700;white-space:nowrap}
.note{color:#5B6178}
:focus-visible{outline:3px solid #9DC1DD;outline-offset:2px}
</style>
<div class="panel" id="panel">
<div class="head"><b>Betalingen boeken</b><span><button id="min" title="Klein maken" aria-label="Klein maken">–</button><button id="close" title="Sluiten" aria-label="Sluiten">×</button></span></div>
<div class="body">
<label class="file"><input type="file" id="file" accept=".xlsx"><b id="fileLabel">Kies het Excel-bestand</b><div class="sub" id="fileSub">Kolommen: Ons dossier en Saldo af te dragen</div></label>
<div class="opts">
<label><input type="checkbox" id="dry"> Testrun: bedrag invullen, niet op OK drukken</label>
<label><input type="checkbox" id="confirm"> Bij elke betaling eerst zelf controleren</label>
</div>
<div class="btns"><button class="btn" id="start" disabled>Start</button><button class="btn ghost" id="stop" hidden>Stoppen</button><button class="btn ghost" id="report" hidden>Rapport</button></div>
<div class="msg" id="msg" hidden></div>
<div class="ask" id="ask" hidden><p id="askText"></p><div class="btns"><button class="btn" id="askOk">Boeken (OK)</button><button class="btn ghost" id="askSkip">Overslaan</button><button class="btn ghost" id="askStop">Stop</button></div></div>
<div id="results" hidden>
<div class="state" id="state"></div>
<div class="bar" id="bar"></div>
<div class="counts" id="counts"></div>
<div class="rows" id="rows"></div>
</div>
</div>
</div>`;
const $ = id => root.getElementById(id);
const STATUS = {
pending: ["Wacht", "#8a8f9e"], busy: ["Bezig…", "#6B4A86"], booked: ["Geboekt", "#2E7D6B"], test: ["Test OK", "#2E7D6B"],
not_found: ["Niet gevonden", "#B0472E"], failed: ["Niet geboekt", "#B0472E"], check: ["Controleren", "#1f6fa8"],
};
const GROUPS = [["Geboekt", ["booked", "test"], "#2E7D6B"], ["Niet geboekt", ["not_found", "failed"], "#B0472E"], ["Controleren", ["check"], "#1f6fa8"]];
let payments = [], fileName = "", running = false, stopAsked = false, state = "";
function render() {
$("results").hidden = !payments.length;
const done = payments.filter(p => !["pending", "busy"].includes(p.status)).length;
const total = payments.reduce((s, p) => s + Number(p.amount), 0);
$("state").textContent = `${done} van ${payments.length} verwerkt. ${state}`;
$("bar").innerHTML = GROUPS.map(([, st, c]) => `<i style="width:${100 * payments.filter(p => st.includes(p.status)).length / payments.length}%;background:${c}"></i>`).join("");
$("counts").innerHTML = `<span>Totaal AWG ${money(total)}</span>` + GROUPS.map(([l, st, c]) => {
const n = payments.filter(p => st.includes(p.status)).length;
return n || l !== "Controleren" ? `<span><i class="dot" style="background:${c}"></i>${l} ${n}</span>` : "";
}).join("");
$("rows").innerHTML = payments.map(p => `<div class="row ${p.status === "busy" ? "now" : ""}"><div class="top">
<span><b>${esc(p.dossier)}</b> ${esc(p.name)}</span><span>${money(p.amount)}</span></div>
<div class="top"><span class="note">${esc(p.note)}</span><span class="pill" style="color:${STATUS[p.status][1]}">${STATUS[p.status][0]}</span></div></div>`).join("");
const busy = root.querySelector(".row.now");
if (busy) busy.scrollIntoView({ block: "nearest" });
}
const showMsg = t => { $("msg").textContent = t; $("msg").hidden = !t; };
let decide = null;
function askConfirm(p, where, amount) {
$("askText").innerHTML = `Kijk naar de popup in Suave:<br><b>${esc(amount)}</b> voor <b>${esc(p.dossier)}</b> ${esc(p.name)} (${where}).<br>Klopt het? Je kunt het bedrag in Suave ook nog aanpassen.`;
$("ask").hidden = false;
$("askOk").focus();
return new Promise(res => { decide = v => { decide = null; $("ask").hidden = true; res(v); }; });
}
$("askOk").onclick = () => decide && decide("ok");
$("askSkip").onclick = () => decide && decide("skip");
$("askStop").onclick = () => decide && decide("stop");
$("file").onchange = async e => {
const f = e.target.files[0];
if (!f || running) return;
showMsg("");
try {
payments = await readPayments(f);
fileName = f.name;
$("fileLabel").textContent = f.name;
$("fileSub").textContent = `${payments.length} betalingen. Klik om een ander bestand te kiezen.`;
$("start").disabled = false; $("report").hidden = true;
state = "Klaar om te starten.";
render();
} catch (err) { payments = []; render(); $("start").disabled = true; showMsg(err.message); }
};
$("start").onclick = async () => {
if (!payments.length || running) return;
const opts = { dryRun: $("dry").checked, confirmEach: $("confirm").checked };
if (!opts.dryRun && !opts.confirmEach && !confirm(`${payments.length} betalingen boeken in Suave?`)) return;
showMsg(""); running = true; stopAsked = false;
$("start").disabled = true; $("stop").hidden = false; $("report").hidden = true; $("file").disabled = true;
payments.forEach(p => { if (!["booked", "check"].includes(p.status)) { p.status = "pending"; p.note = ""; } });
try {
for (const p of payments) {
if (stopAsked) break;
if (p.status !== "pending") continue;
p.status = "busy"; state = `${opts.dryRun ? "Testen" : "Boeken"}: ${p.dossier}`; render();
try {
const r = await bookOne(p, opts);
p.status = r.status; p.note = r.note;
} catch (err) {
if (err.status === "stop") { p.status = "pending"; p.note = ""; if (err.message !== "Gestopt") showMsg(err.message); stopAsked = true; break; }
p.status = err.status || "failed"; p.note = err.status ? err.message : "Onverwachte fout: " + err.message;
}
render();
}
state = stopAsked ? "Gestopt. Druk op Start om verder te gaan." : opts.dryRun ? "Testrun klaar, er is niets geboekt." : "Klaar.";
} finally {
running = false;
payments.forEach(p => { if (p.status === "busy") p.status = "pending"; });
$("start").disabled = false; $("start").textContent = "Start"; $("stop").hidden = true; $("file").disabled = false; $("report").hidden = false;
render();
}
};
$("stop").onclick = () => { stopAsked = true; state = "Stoppen na deze betaling…"; if (decide) decide("stop"); render(); };
$("report").onclick = () => {
const line = a => a.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(";");
const csv = [line(["Dossier", "Uw referentie", "Debiteur", "Datum van betaling", "Bedrag", "Status", "Opmerking"]),
...payments.map(p => line([p.dossier, p.ref, p.name, p.date, money(p.amount), STATUS[p.status][0], p.note]))].join("\r\n");
const a = document.createElement("a");
a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
a.download = `${fileName.replace(/\.xlsx?$/i, "")} - boekingsrapport.csv`;
document.body.appendChild(a); a.click(); a.remove();
};
$("min").onclick = () => $("panel").classList.toggle("min");
$("close").onclick = () => {
if (running && !confirm("Er wordt nog geboekt. Toch sluiten?")) return;
stopAsked = true; if (decide) decide("stop"); host.remove(); delete window.__suaveBooker;
};
window.__suaveBooker = { show: () => { $("panel").classList.remove("min"); } };
})();
}
function deurwaarder(){
(async()=>{const __idn=(v,b,strict)=>{const x=String(v??"");if(/pers(oon|onnel|oneel)?s?[ ._-]*(n[ro]|num)|employee|werkn|bank|account|rekening|crib/i.test(x))return"";const d="[.\\-\\s\\/]{0,3}",tl=d+"(0[1-9]|1[0-2])"+d+"(0[1-9]|[12]\\d|3[01])"+d+"(\\d{2})(?![.\\-\\/]?\\d)",hit=[];for(const y of["(19[2-9]\\d|20[0-2]\\d)","(\\d{2})"])for(const m of x.matchAll(new RegExp("(?<!\\d[.\\-\\/]?)"+y+tl,"g")))hit.push({n:m.slice(1,5).join("."),bd:m[1].slice(-2)+m[2]+m[3],bare:/^\d+$/.test(m[0]),dt:2===m[1].length&&/^\d{2}[.\-\/ ]\d{2}[.\-\/ ](19|20)\d{2}$/.test(m[0])});const w=b&&8===b.length?b.slice(2):"",ok=hit.find(z=>w&&z.bd===w);if(ok)return ok.n;if(strict)return"";const o=hit.find(z=>!z.dt&&(!z.bare||!w));return o?o.n:""},__bd=x=>{const z=new Date(x);return isNaN(z)?"":String(z.getFullYear())+String(z.getMonth()+1).padStart(2,"0")+String(z.getDate()).padStart(2,"0")},__pn=p=>{const x=String(p&&p.person_number||"").trim();return x?x+" (persoonsnr)":""};const e="Deurwaarder Roos",t=/fraud/i,n="https://suave.davidadvice.uk",a="sdw.fraudeKey";if(!/(^|\.)admin\.paywithsuave\.com$/.test(location.hostname))return void alert("Open admin.paywithsuave.com first, then click this bookmark.");document.getElementById("sdw-panel")?.remove(),document.getElementById("sdw-frame")?.remove(),document.getElementById("sdw-idcheck")?.remove();const s=e=>new Promise(t=>setTimeout(t,e));async function o(e,t=6e4){const n=Date.now();for(;Date.now()-n<t;){try{const t=e();if(t)return t}catch(e){}await s(250)}throw new Error("Timed out waiting for the admin page")}const i=e=>String(e??"").replace(/[&<>"]/g,e=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[e]));function r(e){const t=[],n=String(e||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/([a-z])([A-Z][a-z])/g,"$1 $2"),a=/[a-z]/.test(n);n.split(/[^A-Za-z]+/).filter(Boolean).forEach(e=>{a&&e.length>1&&e.length<=3&&e===e.toUpperCase()?e.split("").forEach(e=>t.push(e.toLowerCase())):t.push(e.toLowerCase())});const s=["de","del","la","las","los","le","van","der","den","von","da","do","dos","das","di","du","y","e","el"],o=t.filter(e=>!s.includes(e));return o.length?o:t}function l(e,t){const n=Array.from({length:e.length+1},(e,t)=>[t]);for(let e=1;e<=t.length;e++)n[0][e]=e;for(let a=1;a<=e.length;a++)for(let s=1;s<=t.length;s++)n[a][s]=Math.min(n[a-1][s]+1,n[a][s-1]+1,n[a-1][s-1]+(e[a-1]===t[s-1]?0:1)),a>1&&s>1&&e[a-1]===t[s-2]&&e[a-2]===t[s-1]&&(n[a][s]=Math.min(n[a][s],n[a-2][s-2]+1));return n[e.length][t.length]}function d(e,t){return e===t?"full":1===e.length||1===t.length?e[0]===t[0]?"initial":"":Math.min(e.length,t.length)>=3&&(e.startsWith(t.slice(0,4))||t.startsWith(e.slice(0,4)))&&e.slice(0,3)===t.slice(0,3)?Math.min(e.length,t.length)>=4&&l(e,t)<=(Math.max(e.length,t.length)>=7?2:1)?"full":"initial":Math.min(e.length,t.length)>=4&&l(e,t)<=(Math.max(e.length,t.length)>=7?2:1)?"full":""}function c(e,t){const n=r(e),a=r(t);if(!n.length||!a.length)return"unknown";const s=(e,t)=>{const n=new Set;let a=0,s=0;const o=new Set;for(const i of["full","initial"])e.forEach((e,r)=>{if(o.has(r))return;const l=t.findIndex((t,a)=>!n.has(a)&&d(e,t)===i);l>=0&&(n.add(l),o.add(r),"full"===i?a++:s++)});const i=e.filter(e=>e.length>1).length,r=e.length-a-s;return a>=Math.min(2,Math.max(1,i))&&(0===r||e.length>=3&&r<=1)?"match":a>=2||a>=1&&a+s>=2?"partial":"no"},o={match:2,partial:1,no:0},i=s(n.length<=a.length?n:a,n.length<=a.length?a:n),l=s(n.length<=a.length?a:n,n.length<=a.length?n:a);return o[i]>=o[l]?i:l}function p(e,t){const n=e.ownerDocument.defaultView.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(n,"value").set.call(e,t),e.dispatchEvent(new Event("input",{bubbles:!0})),e.dispatchEvent(new Event("change",{bubbles:!0}))}const h=await async function(){return window.opener?await new Promise(e=>{const t=t=>{window.removeEventListener("message",a),e(t)},a=e=>{e.origin===n&&e.data&&"sdw-data"===e.data.type&&t(e.data)};window.addEventListener("message",a);try{window.opener.postMessage({type:"sdw-request"},n)}catch(e){}setTimeout(()=>t(null),2e3)}):null}();let m=h&&Array.isArray(h.list)&&h.list.length?h.list:null;const f=location.hash.match(/suave-dw=([^&]+)/);if(f){if(!m)try{m=JSON.parse(decodeURIComponent(f[1]))}catch(e){}history.replaceState(null,"",location.pathname+location.search)}if(!m){const e=prompt('No user list in this tab.\n\nBest: on the Collection Agency page click the red "Send to deurwaarder in admin" button, then click this bookmark in the admin tab that it opens.\n\nAlready clicked that button? It copied the list: press Ctrl+V here and click OK.');if(!e)return;try{m=JSON.parse(e)}catch(t){m=e.split(/[\s,;]+/).filter(e=>/^\d+$/.test(e)).map(e=>({id:e}))}}if(m=(m||[]).filter(e=>e&&/^\d+$/.test(String(e.id))),!m.length)return void alert("No users in the list.");const u=m.map(e=>({...e,id:String(e.id),state:"waiting",reasons:[],warnings:[]})),w=h&&h.mode||"deurwaarder",g=document.createElement("div");g.id="sdw-panel",g.innerHTML=`\n  <style>\n    #sdw-panel{position:fixed;inset:16px;z-index:2147483000;background:#fff;color:#222;font:13px/1.4 system-ui,sans-serif;\n      border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}\n    #sdw-panel header{display:flex;gap:12px;align-items:center;padding:12px 16px;border-bottom:1px solid #eee;flex-wrap:wrap}\n    #sdw-panel h2{font-size:16px;margin:0 auto 0 0}\n    #sdw-panel button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #ccc;background:#f7f7f7;cursor:pointer}\n    #sdw-panel button.primary{background:#ea5455;color:#fff;border-color:#ea5455}\n    #sdw-panel button:disabled{opacity:.5;cursor:default}\n    #sdw-panel .body{overflow:auto;flex:1}\n    #sdw-panel table{border-collapse:collapse;width:100%}\n    #sdw-panel th,#sdw-panel td{padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:left;vertical-align:top}\n    #sdw-panel th{position:sticky;top:0;background:#fafafa;font-weight:600;font-size:12px}\n    #sdw-panel input[type=text]{width:100%;min-width:110px;padding:3px 5px;border:1px solid #ccc;border-radius:4px;font:inherit}\n    #sdw-panel .ok{color:#1b8a3a}#sdw-panel .bad{color:#c62828}#sdw-panel .warn{color:#b26a00}\n    #sdw-panel .note{padding:8px 16px;background:#fff8e1;font-size:12px}\n    #sdw-panel tr.skip td{opacity:.55}\n    #sdw-panel footer{padding:10px 16px;border-top:1px solid #eee;display:flex;gap:10px;align-items:center}\n    #sdw-log{margin-left:auto;font-size:12px;color:#555}\n  </style>\n  <header>\n    <h2>Suave · ${u.length} users <small style="font-weight:400;color:#888">v16</small></h2>\n    <label>Curaçao (+599 9) office:\n      <select id="sdw-cw"><option value="">— choose —</option>${["ACCS","Kirindongo","Deurwaarder Roos"].map(e=>`<option>${e}</option>`).join("")}</select>\n    </label>\n    <span>Aruba (+297) → ${e}</span>\n    <button id="sdw-check" class="primary">1 · Check users</button>\n    <button id="sdw-close">Close</button>\n  </header>\n  <div class="note">Nothing is sent until you tick a user and click “Send ticked”. Name, ID nr, workplace and address are read from the latest submitted payslip (by Claude, through the Suave worker) —\n    the name on the ID (Statement → Account overview) is read too and must match the account and the payslip. Check before ticking.</div>\n  <div class="body"><table>\n    <thead><tr><th>Send</th><th>User</th><th>Island / office</th><th>Past due</th><th>Last paid</th><th>Notes</th>\n      <th>Names (account / payslip / ID)</th><th>ID nr</th><th>Workplace</th><th>Address</th><th>Status</th></tr></thead>\n    <tbody id="sdw-rows"></tbody></table></div>\n  <footer>\n    <button id="sdw-tickready">Tick all ready</button>\n    <button id="sdw-send" class="primary" disabled>2 · Send ticked to deurwaarder</button>\n    <span id="sdw-log"></span>\n  </footer>`,document.body.appendChild(g),"idcheck"===w&&(g.style.display="none");const y=e=>g.querySelector(e),x=e=>{y("#sdw-log").textContent=e};y("#sdw-close").onclick=()=>{g.style.display="none"};const b=document.createElement("iframe");function k(){y("#sdw-rows").innerHTML=u.map((e,t)=>{const n="skip"===e.state?"skip":"",a=e.nameCheck||"",s="match"===a?"ok":"no"===a?"bad":"warn",o="skip"===e.state?`<span class="bad">Skip: ${i(e.reasons.join("; "))}</span>`:"ready"===e.state?'<span class="ok">Ready</span>'+(e.warnings.length?`<br><span class="warn">${i(e.warnings.join("; "))}</span>`:""):"check"===e.state?`<span class="warn">Check: ${i(e.warnings.join("; "))}</span>`:"sent"===e.state?'<span class="ok">✔ Sent</span>'+(e.warnings.length?`<br><span class="warn">${i(e.warnings.join("; "))}</span>`:""):"error"===e.state?`<span class="bad">Error: ${i(e.error)}</span>`:i(e.state),r=["ready","check"].includes(e.state);return`<tr class="${n}" data-i="${t}">\n        <td><input type="checkbox" class="sdw-tick" ${e.ticked?"checked":""} ${r?"":"disabled"}></td>\n        <td><a href="/admin/users/${i(e.id)}" target="_blank">${i(e.accName||e.name||e.id)}</a><br><small>${i(e.phone||"")}</small></td>\n        <td>${i(e.island||e.islandSite||"")}<br><b>${i(e.office||"")}</b></td>\n        <td>${i(e.pastDue||"")}</td>\n        <td>${null!=e.lastPaid?i(e.lastPaid>=9999?"never":e.lastPaid+" days ago"):""}${e.recentPaid?`<br><span class="bad">admin: paid ${i(e.recentPaid)}</span>`:""}</td>\n        <td>${e.fraud?'<span class="bad">FRAUD note</span>':e.notesChecked?`<span class="ok">ok (${e.notesCount||0})</span>`:""}</td>\n        <td>${e.accName?`<span class="${s}">${i(a||"?")}</span><br><small>${e.payslipName?"payslip: "+i(e.payslipName):"flag: "+i(e.flagNameEq||"?")}${e.payslipUrl?` · <a href="${i(e.payslipUrl)}" target="_blank">payslip${e.payslipDate?" "+i(e.payslipDate):""}</a>`:""}${null!=e.idDocName?`<br>ID: <span class="${"match"===e.idDocCheck?"ok":"no"===e.idDocCheck?"bad":"warn"}">${i(e.idDocName||"?")}</span> · <a href="/account-overview/${i(e.id)}" target="_blank">open</a>`:""}</small>`:""}</td>\n        <td><input type="text" class="sdw-f" data-k="idNr" value="${i(e.idNr||"")}">${e.idNrSource?"<br><small>from "+i(e.idNrSource)+"</small>":""}</td>\n        <td><input type="text" class="sdw-f" data-k="company" value="${i(e.company||"")}"></td>\n        <td><input type="text" class="sdw-f" data-k="address" value="${i(e.address||"")}"></td>\n        <td>${o}</td></tr>`}).join(""),g.querySelectorAll(".sdw-tick").forEach(e=>e.onchange=()=>{u[+e.closest("tr").dataset.i].ticked=e.checked,v()}),g.querySelectorAll(".sdw-f").forEach(e=>e.oninput=()=>{u[+e.closest("tr").dataset.i][e.dataset.k]=e.value.trim()}),v()}b.id="sdw-frame",b.style.cssText="position:fixed;left:-4000px;top:0;width:1400px;height:1000px;border:0;",document.body.appendChild(b);const v=()=>{y("#sdw-send").disabled=!u.some(e=>e.ticked&&["ready","check"].includes(e.state))};async function $(e,t,n=25e3){t=String(t);const a=()=>e.contentDocument,s=()=>{const e=a();if(!e||!e.body||!/Total past due/.test(e.body.innerText))return!1;const n=function(e){try{return[...e.querySelectorAll("*")].map(e=>e.__vue__).find(e=>e&&e.$data&&e.$data.payslip&&Array.isArray(e.$data.payslip.payslip))}catch(e){return null}}(e);return!(!n||String(n.$data.payslip.id)!==t)&&e};let i=null;try{i=a().querySelector("#app").__vue__}catch(e){}if(i&&i.$router&&/^\/admin\//.test(e.contentWindow.location.pathname)){try{await i.$router.push("/admin/notifications")}catch(e){}i.$router.push("/admin/users/"+t).catch(()=>{});const a=await o(s,n).catch(()=>null);if(a)return a}return e.src="/admin/users/"+t,await o(s,6e4)}async function N(e,t=b){const n=await $(t,e);return await o(()=>/Invoice due date|No data Available/.test(n.body.innerText),15e3).catch(()=>{}),await s(300),n}k();let D=h&&h.key?String(h.key):null;if(h&&"id00"===h.mode)return g.remove(),b.remove(),void await async function(e){const t=e=>String(e??"").replace(/[&<>"]/g,e=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[e])),a=e.map((e,t)=>({...e,id:String(e.id),n:t+1,state:"waiting"})),s=document.createElement("div");s.id="sdw-idcheck",s.innerHTML=`<style>\n#sdw-idcheck{position:fixed;inset:16px;z-index:2147483000;background:#fff;color:#222;font:13px/1.4 system-ui,sans-serif;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}\n#sdw-idcheck header{display:flex;gap:10px;align-items:center;padding:12px 16px;border-bottom:1px solid #eee;flex-wrap:wrap}\n#sdw-idcheck h2{font-size:16px;margin:0 auto 0 0}\n#sdw-idcheck button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #ccc;background:#f7f7f7;cursor:pointer}\n#sdw-idcheck button.primary{background:#347AF0;color:#fff;border-color:#347AF0}\n#sdw-idcheck button:disabled{opacity:.5;cursor:default}\n#sdw-idcheck .body{overflow:auto;flex:1}\n#sdw-idcheck table{border-collapse:collapse;width:100%}\n#sdw-idcheck th,#sdw-idcheck td{padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:left;vertical-align:top}\n#sdw-idcheck th{position:sticky;top:0;background:#fafafa;font-weight:600;font-size:12px}\n#sdw-idcheck .ok{color:#1b8a3a}#sdw-idcheck .bad{color:#c62828;font-weight:600}#sdw-idcheck .warn{color:#b26a00}\n#sdw-idcheck tr.flag td{background:#fdecea}\n#sdw-idcheck footer{padding:10px 16px;border-top:1px solid #eee;display:flex;gap:10px;align-items:center;flex-wrap:wrap}\n#sdw-i0-log{margin-left:auto;font-size:12px;color:#555}\n</style>\n<header>\n  <h2>ID nr check · ${a.length} past-due users <small style="font-weight:400;color:#888">read-only · v16</small></h2>\n  <button id="sdw-i0-start" class="primary">Start check</button>\n  <button id="sdw-i0-stop" disabled>Stop</button>\n  <button id="sdw-i0-csv">Download Excel</button>\n  <button id="sdw-i0-close">Close</button>\n</header>\n<div class="body"><table><thead><tr><th>#</th><th>User</th><th>Days late</th><th>Past due</th><th>ID nr (payslip)</th><th>Payslip</th><th>Result</th></tr></thead><tbody id="sdw-i0-rows"></tbody></table></div>\n<footer><span>Reads only the ID nr (birth date + 2 digits: 78.05.28.01 or 1978.05.28.01 – never the persoonsnr, employee or bank nr) on each user's latest payslip, with your admin login; if it isn't in the payslip data, the payslip itself is read. Nothing is sent or changed. Each run takes at most 1 minute (click Continue for the rest); ID nrs found are remembered, so next time only new users are checked. A real ID nr never ends in 00, so only users whose ID nr ends in 00 are listed.</span><span id="sdw-i0-save" style="font-size:12px;color:#555"></span><span id="sdw-i0-log"></span></footer>`,document.body.appendChild(s);const o=e=>s.querySelector(e);let i=!1,r=!1;function l(){const e=a.filter(e=>e.flag||/^error/.test(e.state));o("#sdw-i0-rows").innerHTML=(e.length?"":`<tr><td colspan="7" style="color:#888">No flagged users${a.some(e=>"done"===e.state)?" so far":" yet – click Start check"}.</td></tr>`)+e.map(e=>{const n="done"!==e.state?`<span class="warn">${t(e.state)}</span>`:e.flag?`<span class="bad">FLAG · ${t(e.flagWhy)}</span>`:e.idNr?'<span class="ok">ok</span>':`<span class="warn">${t(e.err||"no ID nr on payslips")}</span>`;return`<tr class="${e.flag?"flag":""}"><td>${e.n}</td>\n            <td><a href="/admin/users/${t(e.id)}" target="_blank">${t(e.accName||e.name||e.id)}</a><br><small>#${t(e.id)}</small></td>\n            <td>${t(e.dpd??"")}</td>\n            <td>${t(e.pastDue||(null!=e.pd?Number(e.pd).toFixed(2)+" Fl":""))}</td>\n            <td>${t(e.idNr||"")}${e.idSrc?`<br><small>${t(e.idSrc)}</small>`:""}</td>\n            <td>${e.slipUrl?`<a href="${t(e.slipUrl)}" target="_blank">payslip ${t(e.slipDate||"")}</a>`:""}</td>\n            <td>${n}</td></tr>`}).join("");const n=a.filter(e=>"done"===e.state).length,s=a.filter(e=>e.flag).length;o("#sdw-i0-log").textContent=`${n}/${a.length} checked · ${s} flagged · ${a.filter(e=>"done"===e.state&&!e.idNr).length} without a readable ID nr`}const d="[.\\-\\s\\/]?",c=new RegExp(`(?<!\\d)(19[2-9]\\d|20[0-2]\\d)${d}(0[1-9]|1[0-2])${d}(0[1-9]|[12]\\d|3[01])${d}(\\d{2})(?!\\d)`),p=new RegExp(`(?<!\\d)(\\d{2})${d}(0[1-9]|1[0-2])${d}(0[1-9]|[12]\\d|3[01])${d}(\\d{2})(?!\\d)`),h=(e,t,n)=>__idn(e,n,!t),m=(e,t,n=0)=>{if(null==e||n>4)return"";if("object"!=typeof e)return h(e,!1,t);for(const a in e){if(/path|url|date|created|updated|period|service|salary|phone|bank|account|employee|personeel|persoon|person_|crib|azv|svb/i.test(a))continue;const s=m(e[a],t,n+1);if(s)return s}return""};let f=!0;const u=new Set;const w="sdw.idnr2.",g=e=>{const t=e.idNr;t?t.endsWith("00")?(e.flag=!0,e.flagWhy="ID nr ends in 00"):e.flag=!1:(e.flag=!1,e.err=e.err||"no ID nr found on payslip"),e.state="done"};async function y(e){e.state="checking…";const t=await async function(e){let t="";try{t=localStorage.getItem("accessToken")||""}catch(e){}if(t=t.replace(/^"|"$/g,""),!t){const e=new Error("no admin login – log in to the admin first");throw e.fatal=!0,e}const n=decodeURIComponent((document.cookie.match(/XSRF-TOKEN=([^;]+)/)||[])[1]||"");for(let a=0;;a++){const s=await fetch("/api/v1/admin/manage-user/"+e,{method:"POST",credentials:"include",headers:{Authorization:"Bearer "+t,Accept:"application/json","Content-Type":"application/json","X-Requested-With":"XMLHttpRequest",...n?{"X-XSRF-TOKEN":n}:{}},body:"{}"});if([401,403,419].includes(s.status)){const e=new Error("admin login expired ("+s.status+")");throw e.fatal=!0,e}if(429===s.status&&a<5){await new Promise(e=>setTimeout(e,1500+1500*a));continue}if(!s.ok)throw new Error("admin data "+s.status);const o=await s.json(),i=o&&o.data&&o.data.user||null;if(!i)throw new Error("user not in answer");return i}}(e.id);t.name&&(e.accName=String(t.name).trim()),"number"==typeof t.total_past_due&&(e.pastDue=t.total_past_due.toFixed(2)+" Fl");const n=[...t.payslip||[],...t.payslip_past||[]].filter(e=>e&&e.textractPayslip).sort((e,t)=>String(t.created_at||"").localeCompare(String(e.created_at||"")))[0];if(!n)return e.idNr="",e.flag=!1,e.err="no payslip",void(e.state="done");const a=n.textractPayslip;e.slipUrl=/^https:\/\//.test(a.path||"")?a.path:"",e.slipDate=String(n.created_at||"").slice(0,10);const s=String(t.birth_day||"").replace(/\D/g,"").slice(0,8);let o=h(a.id_number,!0,s),i="ID nr field";if(o||(o=m(a,s),i="payslip text"),!o&&e.slipUrl&&f)try{const t=await E(e.slipUrl);o=h(t&&t.id_number,!0,s)||m(t,s),i="payslip read",!o&&__pn(t)&&(e.err="no ID nr, only "+__pn(t))}catch(t){/password/i.test(t.message)&&(f=!1),e.err="payslip not read ("+t.message+")"}if(e.idNr=o,e.idSrc=o?i+" ✓":"",o||!/not read/.test(e.err||""))try{localStorage.setItem(w+e.id,JSON.stringify({idNr:o,err:o?"":e.err||"no ID nr found on payslip",idSrc:e.idSrc,slipUrl:e.slipUrl,slipDate:e.slipDate,accName:e.accName,at:Date.now()}))}catch(e){}g(e)}function x(e){let t,n=-1;for(let a=0;a<e.length;a++){t=255&(n^e[a]);for(let e=0;e<8;e++)t=1&t?t>>>1^3988292384:t>>>1;n=n>>>8^t}return~n>>>0}a.forEach(e=>{if(e.known&&e.known.idNr)return Object.assign(e,{idNr:e.known.idNr,idSrc:(e.known.src||"")+" · saved",slipUrl:e.known.slipUrl||"",slipDate:e.known.slipDate||""}),void g(e);try{const t=JSON.parse(localStorage.getItem(w+e.id)||"null");t&&t.idNr?(Object.assign(e,{idNr:t.idNr,idSrc:(t.idSrc||"")+" · remembered",slipUrl:t.slipUrl||"",slipDate:t.slipDate||"",accName:t.accName||e.accName}),g(e)):t&&!t.idNr&&Date.now()-t.at<6048e5&&(Object.assign(e,{idNr:"",err:t.err||"no ID nr found on payslip"}),g(e))}catch(e){}}),o("#sdw-i0-close").onclick=()=>{i=!0,s.remove()},o("#sdw-i0-stop").onclick=()=>{i=!0},o("#sdw-i0-start").onclick=async()=>{if(r)return;r=!0,i=!1,o("#sdw-i0-start").disabled=!0,o("#sdw-i0-stop").disabled=!1;const e=a.filter(e=>"done"!==e.state);let t=0,s=null;const d=Date.now()+6e4;await Promise.all(Array.from({length:16},async()=>{for(;!i&&!s&&t<e.length&&Date.now()<d;){const n=e[t++];try{await y(n)}catch(e){n.state="error: "+e.message,e.fatal&&(s=e)}l()}})),e.forEach(e=>{"checking…"===e.state&&(e.state="stopped")}),await async function(){const e=a.filter(e=>"done"===e.state&&!u.has(e.id)&&!/saved$/.test(e.idSrc||"")).map(e=>({id:e.id,idNr:e.idNr||"",flag:!!e.flag,reason:e.flag?e.flagWhy:e.idNr?"":e.err||"",src:(e.idSrc||"").replace(/ · remembered$/,""),slipDate:e.slipDate||"",slipUrl:e.slipUrl||""}));if(e.length){try{window.opener&&window.opener.postMessage({type:"sdw-idnr",rows:e},n)}catch(e){}try{await C("/idcheck/save",{rows:e}),e.forEach(e=>u.add(e.id)),o("#sdw-i0-save").textContent="Saved on the website ✓"}catch(e){o("#sdw-i0-save").textContent="Not saved on the website ("+e.message+")"}}}(),r=!1,o("#sdw-i0-start").disabled=!1;const c=a.filter(e=>"done"!==e.state).length;o("#sdw-i0-start").textContent=c?`Continue (${c} left, max 1 min)`:"Done",o("#sdw-i0-start").disabled=!c,o("#sdw-i0-stop").disabled=!0,l(),s&&alert(s.message)},o("#sdw-i0-csv").onclick=()=>{const e=a.filter(e=>e.flag);if(!e.length)return void alert("No flagged users to export.");const t=e.map(e=>{const t=e.flag?2:"done"===e.state&&e.idNr?0:3,n=parseFloat(String(e.pastDue||e.pd||"").replace(/[^\d.\-]/g,""));return[{v:e.n},{v:Number(e.id)||e.id},{v:e.accName||e.name||""},{v:Number(e.dpd)||""},{v:isFinite(n)?n:""},{v:e.idNr||"",s:t},{v:e.slipDate||""},{v:"done"!==e.state?"not checked":e.flag?"YES":"no",s:t},{v:e.flag?e.flagWhy:"done"===e.state?e.idNr?"":e.err||"":e.state,s:t},{v:"Account",link:location.origin+"/admin/users/"+e.id},e.slipUrl?{v:"Payslip",link:e.slipUrl}:{v:""}]}),n=document.createElement("a");n.href=URL.createObjectURL(function(e,t){const n=e=>String(e??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,""),a=e=>{let t="";for(e++;e;){const n=(e-1)%26;t=String.fromCharCode(65+n)+t,e=Math.floor((e-1)/26)}return t},s=[],o=[e.map(e=>({v:e,s:1})),...t].map((e,t)=>`<row r="${t+1}">${e.map((e,o)=>((e,t,o)=>{const i=a(o)+t,r=e.s?` s="${e.s}"`:"";return e.link?(s.push({ref:i,url:e.link}),`<c r="${i}" s="4" t="inlineStr"><is><t>${n(e.v)}</t></is></c>`):"number"==typeof e.v&&isFinite(e.v)?`<c r="${i}"${r}><v>${e.v}</v></c>`:`<c r="${i}"${r} t="inlineStr"><is><t xml:space="preserve">${n(e.v)}</t></is></c>`})(e,t+1,o)).join("")}</row>`).join(""),i=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${[6,10,30,30,34,50,9,11,10,10,12,10].map((e,t)=>`<col min="${t+1}" max="${t+1}" width="${e}" customWidth="1"/>`).join("")}</cols><sheetData>${o}</sheetData><autoFilter ref="A1:${a(e.length-1)}${t.length+1}"/>${s.length?"<hyperlinks>"+s.map((e,t)=>`<hyperlink ref="${e.ref}" r:id="rIdL${t+1}"/>`).join("")+"</hyperlinks>":""}</worksheet>`,r=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${s.map((e,t)=>`<Relationship Id="rIdL${t+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${n(e.url)}" TargetMode="External"/>`).join("")}</Relationships>`;return function(e){const t=new TextEncoder,n=[],a=[];let s=0;const o=e=>[255&e,e>>>8&255],i=e=>[255&e,e>>>8&255,e>>>16&255,e>>>24&255];for(const r of e){const e=t.encode(r.name),l=t.encode(r.text),d=x(l),c=[...i(67324752),...o(20),...o(2048),...o(0),...o(0),...o(33),...i(d),...i(l.length),...i(l.length),...o(e.length),...o(0)];n.push(new Uint8Array(c),e,l),a.push(new Uint8Array([...i(33639248),...o(20),...o(20),...o(2048),...o(0),...o(0),...o(33),...i(d),...i(l.length),...i(l.length),...o(e.length),...o(0),...o(0),...o(0),...o(0),...i(0),...i(s)]),e),s+=c.length+e.length+l.length}const r=a.reduce((e,t)=>e+t.length,0),l=new Uint8Array([...i(101010256),...o(0),...o(0),...o(e.length),...o(e.length),...i(r),...i(s),...o(0)]);return new Blob([...n,...a,l],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"})}([{name:"[Content_Types].xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'},{name:"_rels/.rels",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'},{name:"xl/workbook.xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ID check" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'ID check\'!$A$1:$'+a(e.length-1)+"$"+(t.length+1)+"</definedName></definedNames></workbook>"},{name:"xl/_rels/workbook.xml.rels",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'},{name:"xl/worksheets/sheet1.xml",text:i},{name:"xl/worksheets/_rels/sheet1.xml.rels",text:r},{name:"xl/styles.xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts><fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFDECEA"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF4E0"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8F0FE"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="5"><xf/><xf fontId="1" fillId="4" applyFont="1" applyFill="1"/><xf fillId="2" applyFill="1"/><xf fillId="3" applyFill="1"/><xf fontId="2" applyFont="1"/></cellXfs></styleSheet>'}])}(["#","User ID","Name","Days late","Past due","ID nr (payslip)","Payslip date","Flag","Reason","Account","Payslip"],t)),n.download="id-nr-check-"+(new Date).toISOString().slice(0,10)+".xlsx",document.body.appendChild(n),n.click(),n.remove()};{const e=a.filter(e=>"done"!==e.state).length;o("#sdw-i0-start").textContent=e?`Start check (${e} to check, max 1 min)`:"Done – all remembered",o("#sdw-i0-start").disabled=!e}l()}(m);async function S(){if(D)return D;if(!D)try{D=localStorage.getItem(a)||""}catch(e){}if(D||(D=(prompt("Password of the Suave tools site (same as on suave.davidadvice.uk), needed to read payslips:")||"").trim()),D)try{localStorage.setItem(a,D)}catch(e){}return D}function I(e){try{const t=[...e.querySelectorAll("*")].map(e=>e.__vue__).find(e=>e&&e.$data&&e.$data.payslip&&Array.isArray(e.$data.payslip.payslip));if(t){const e=t.$data.payslip.payslip.filter(e=>e&&e.textractPayslip&&/^https:\/\/suave-payslip\.s3\.amazonaws\.com\//.test(e.textractPayslip.path||"")).sort((e,t)=>String(t.created_at).localeCompare(String(e.created_at)));if(e.length)return{url:e[0].textractPayslip.path,date:String(e[0].created_at||"").slice(0,10),ocrName:String(e[0].textractPayslip.name||"").trim()}}}catch(e){}const t=[...e.querySelectorAll("a")].find(e=>/^https:\/\/suave-payslip\.s3\.amazonaws\.com\//.test(e.href));return t?{url:t.href,date:""}:null}async function C(e,t){const n=await S();if(!n)throw new Error("no site password");for(let o=0;;o++){const i=await fetch("https://suave-fraude.perezabimael01.workers.dev"+e,{method:"POST",headers:{"Content-Type":"application/json","X-Fraude-Key":n},body:JSON.stringify(t)}),r=await i.json().catch(()=>({}));if(401===i.status){D=null;try{localStorage.removeItem(a)}catch(e){}throw new Error("wrong site password")}if(!(429===i.status&&o<5)){if(!i.ok)throw new Error(r.error||"worker error "+i.status);return r}await s(2e3+2e3*o+1500*Math.random())}}async function T(e){const t=await fetch("/account-overview/"+e,{credentials:"include"});if(!t.ok)throw new Error("account overview "+t.status);const n=((t.headers.get("content-disposition")||"").match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)||[])[1],a=await t.arrayBuffer();let s=[];try{s=await async function(e){const t=new Uint8Array(e),n=new TextDecoder("latin1").decode(t),a=[],s=/\/Subtype\s*\/Image/g;let o;for(;(o=s.exec(n))&&a.length<3;){const s=n.lastIndexOf("<<",o.index),i=n.indexOf("stream",o.index);if(s<0||i<0)continue;const r=n.slice(s,i);if(!/DCTDecode/.test(r))continue;const l=+(r.match(/\/Width\s+(\d+)/)||[])[1],d=+(r.match(/\/Height\s+(\d+)/)||[])[1];if(!(l>=600&&d>=400))continue;let c=i+6;"\r"===n[c]&&c++,"\n"===n[c]&&c++;const p=+(r.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/)||[])[1],h=p?c+p:n.indexOf("endstream",c);try{const e=await createImageBitmap(new Blob([t.slice(c,h)],{type:"image/jpeg"})),n=Math.min(1,1600/Math.max(e.width,e.height)),s=document.createElement("canvas");s.width=Math.round(e.width*n),s.height=Math.round(e.height*n),s.getContext("2d").drawImage(e,0,0,s.width,s.height),a.push(s.toDataURL("image/jpeg",.85))}catch(e){}}return a}(a)}catch(e){}let o=null;const i=new TextDecoder("latin1").decode(new Uint8Array(a)),r=/\/Subtype\s*\/Image[\s\S]{0,400}?\/Width\s+([6-9]\d\d|\d{4,})/.test(i);if(!s.length&&!r){const e=new Error("no ID photo in Statement");throw e.noPhoto=!0,e}if(s.length&&(o=await C("/id/read",{images:s})),!o||!o.id||!o.id.name){const e=await new Promise((e,t)=>{const n=new FileReader;n.onload=()=>e(n.result),n.onerror=t,n.readAsDataURL(new Blob([a],{type:"application/pdf"}))});o=await C("/id/read",{pdf:e})}if(!o.id)throw new Error("no answer");if(!o.id.name){const e=new Error("ID photo not readable");throw e.unreadable=!0,e}return n&&(o.id.accountName=decodeURIComponent(n).replace(/\.pdf$/i,"").trim()),o.id}async function E(e){const t=await C("/payslip/read",{url:e});if(!t.payslip)throw new Error("no answer");return t.payslip}async function F(n,a){const i=async function(e){let t=null,n="";for(let a=0;a<2&&(!t||!t.name);a++)try{t=await T(e)}catch(e){if(n=e.message,e.noPhoto)break}if(t&&t.name)try{localStorage.setItem("sdw.idname."+e,JSON.stringify({name:t.name,at:Date.now()}))}catch(e){}return{idDoc:t,err:n}}(n.id);let r;try{r=await N(n.id,a)}catch(e){r=await N(n.id,a)}const l=r.body.innerText,d=e=>((l.match(e)||[])[1]||"").trim();n.accName=d(/(?:^|\n)\s*Name:\s*([^\n\t]+)/),n.phone=d(/Phone:\s*([^\n\t]+)/),n.pastDue=d(/Total past due:\s*([^\n\t]+)/),n.flagNameEq=d(/Name on card equals payslip:\s*(Yes|No)/i),n.company=n.company||d(/Company name:\s*([^\n\t]+)/),n.__bd=__bd(d(/Birth day:?\s+([^\n\t]+)/)),n.idNr=n.idNr||__idn(d(/ID number:\s*([^\n\t]+)/),n.__bd),n.collection=d(/Collection agency:\s*(True|False)/i);const p=n.phone.replace(/\D/g,"");n.island=p.startsWith("297")?"Aruba":p.startsWith("5999")?"Curaçao":"Other",n.office="Aruba"===n.island?e:"Curaçao"===n.island?y("#sdw-cw").value:"";const h=[...r.querySelectorAll("tr")].map(e=>[...e.children].map(e=>e.innerText.trim())).filter(e=>/^\d{4}-\d{2}-\d{2}$/.test(e[0]||"")),m=h.filter(e=>{return t=e[3]||"",/paid|succe/i.test(t)&&!/cancel|fail|uncollect|void/i.test(t);var t}).filter(e=>{const t=(n=e[0],Math.floor((Date.now()-new Date(n+"T12:00:00").getTime())/864e5));var n;return t>=0&&t<60});n.recentPaid=m.length?`${m[0][3]} ${m[0][0]}`:"",n.inCollection=h.some(e=>/collection/i.test(e[3]||"")),n.pastDueNum=parseFloat(String(n.pastDue).replace(/[^\d.]/g,""))||0;const f=[...r.querySelectorAll("button")].find(e=>/^Notes/.test(e.textContent.trim()));n.notesCount=f?parseInt(f.textContent.replace(/\D/g,"")||"0",10):0;let u="";if(f){f.click(),await o(()=>/History \(\d+\)/.test(r.body.innerText),8e3).catch(()=>{}),await s(400);const e=r.body.innerText,t=e.indexOf("History (");u=t>=0?e.slice(t,e.indexOf("Referrals",t)>t?e.indexOf("Referrals",t):t+5e3):""}n.notesChecked=!0,n.fraud=t.test(u);const w=I(r);n.payslipUrl=w?w.url:"",n.payslipDate=w?w.date:"";let g=null;if(n.payslipUrl)try{g=await E(n.payslipUrl)}catch(e){n.warnings.push("payslip not read ("+e.message+")")}else n.warnings.push("no payslip found");if(g){g.id_number=__idn(g.id_number,n.__bd),n.__pn=__pn(g),n.payslipName=g.name,n.nameCheck=g.name?c(n.accName,g.name):"unknown",n.address||(n.address=g.address),n.idNr||(n.idNr=g.id_number),n.company||(n.company=g.workplace);const e=e=>String(e||"").replace(/\D/g,"");g.id_number&&n.idNr&&e(g.id_number)!==e(n.idNr)&&n.warnings.push(`ID nr on payslip is ${g.id_number}`),g.workplace&&n.company&&"no"===c(n.company,g.workplace)&&n.warnings.push(`workplace on payslip is ${g.workplace}`),g.address||n.warnings.push("no address on payslip")}else n.nameCheck=/^yes$/i.test(n.flagNameEq)?"match":"unknown";{const{idDoc:e,err:t}=await i;if(!e&&t&&n.warnings.push("ID not read ("+t+")"),e){n.idDocName=e.name,n.idDocCheck=e.name?c(n.accName,e.name):"unknown";const t=e.name&&n.payslipName?c(n.payslipName,e.name):"unknown";if("no"===n.idDocCheck?n.reasons.push(`name on ID (${e.name}) does not match the account`):"no"===t?n.reasons.push(`name on ID (${e.name}) does not match the payslip`):("match"!==n.idDocCheck&&n.warnings.push("ID name: "+n.idDocCheck),n.payslipName&&"match"!==t&&n.warnings.push("ID vs payslip name: "+t)),e.name||n.warnings.push("no readable ID in account overview"),e.number=__idn(e.number,n.__bd)){const t=e=>String(e||"").replace(/\D/g,""),a=n.idNr;a&&t(a)!==t(e.number)&&n.warnings.push(`ID nr on ID document is ${e.number}, payslip/admin has ${a}`),n.idNr=e.number,n.idNrSource="ID document"}}}n.fraud&&n.reasons.push("fraud in notes"),(/^true$/i.test(n.collection)||n.inCollection)&&n.reasons.push("already with collection agency"),n.pastDueNum<=0&&n.reasons.push("nothing past due"),"no"===n.nameCheck&&n.reasons.push(`name on payslip (${n.payslipName||"?"}) does not match the account`),n.recentPaid&&n.reasons.push("paid in last 60 days"),null!=n.lastPaid&&n.lastPaid<60&&n.reasons.push("paid in last 60 days (site)"),"Other"===n.island&&n.reasons.push("phone is not +297 / +599 9"),n.history&&!/^(poor|average)$/i.test(n.history)&&n.reasons.push("history is "+n.history),"match"!==n.nameCheck&&n.warnings.push("name: "+n.nameCheck),n.idNr||(n.__pn?(n.idNr=n.__pn,n.idNrSource="payslip – no ID nr on it",n.warnings.push("no ID nr, only persoonsnr")):n.warnings.push("no ID nr")),n.company||n.warnings.push("no workplace"),n.address||n.warnings.push("no address"),"Curaçao"!==n.island||n.office||n.warnings.push("choose Curaçao office"),n.state=n.reasons.length?"skip":!n.warnings.length&&"match"===n.nameCheck&&"match"===n.idDocCheck&&n.idNr&&n.company&&n.address&&n.office?"ready":"check"}function U(e){return[...e.querySelectorAll("tr")].map(e=>[...e.children].map(e=>e.innerText.trim())).filter(e=>/^\d{4}-\d{2}-\d{2}$/.test(e[0]||"")).some(e=>/collection/i.test(e[3]||""))||/Subscription information[^\n]* is collection/i.test(e.body.innerText)}async function A(e){if(!e.office)throw new Error("no office chosen");const t=await N(e.id);if(U(t))throw new Error('already with the deurwaarder (invoices say "is collection") – not sent again');const n=await o(()=>[...t.querySelectorAll("button")].find(e=>"Deurwaarder"===e.textContent.trim()),3e4).catch(()=>null);if(!n)throw new Error("Deurwaarder button not found");n.click();const a=await o(()=>[...t.querySelectorAll(".vs-dialog")].find(e=>e.offsetParent&&/Deurwaarder user/.test(e.innerText)));(await o(()=>[...a.querySelectorAll("button")].find(t=>t.textContent.trim()===e.office))).click(),await o(()=>/Workplace/.test(a.innerText)&&/Address/.test(a.innerText)),await s(400);const i={};if(a.querySelectorAll("input.vs-input--input, input[type=text]").forEach(e=>{if(e.classList.contains("vs-select--input"))return;let t=e,n="";for(let e=0;e<4&&t&&!n;e++){t=t.parentElement;const e=t&&t.querySelector("label");e&&(n=e.textContent.trim())}/^ID/i.test(n)?i.id=e:/work/i.test(n)?i.work=e:/address/i.test(n)&&(i.addr=e)}),!i.id||!i.work||!i.addr){const e=[...a.querySelectorAll("input[type=text]")].filter(e=>!e.classList.contains("vs-select--input"));[i.id,i.work,i.addr]=e.slice(-3)}if(p(i.id,e.idNr||""),p(i.work,e.company||""),p(i.addr,e.address||""),await s(400),i.id.value!==(e.idNr||"")||i.work.value!==(e.company||"")||i.addr.value!==(e.address||""))throw new Error("could not fill the fields");[...a.querySelectorAll("button")].filter(e=>"Deurwaarder"===e.textContent.trim()).pop().click(),await o(()=>!a.offsetParent||!t.body.contains(a),6e4),e.submitted=!0,await s(3e3);let r=!1;try{r=U(await N(e.id))}catch(e){}if(!r)throw new Error("submitted – the admin page did not confirm yet; open the user and check before sending again")}y("#sdw-check").onclick=async()=>{if(u.some(e=>/^c/i.test(e.islandSite||""))&&!y("#sdw-cw").value&&!confirm("No Curaçao office chosen yet. Continue anyway? (Curaçao users will need an office before sending.)"))return;if(y("#sdw-check").disabled=!0,!await S())return void(y("#sdw-check").disabled=!1);let e=0,t=0;async function n(){const n=function(){const e=document.createElement("iframe");return e.style.cssText="position:fixed;left:-4000px;top:0;width:1400px;height:1000px;border:0;",document.body.appendChild(e),e}();for(;e<u.length;){const a=u[e++];a.reasons=[],a.warnings=[],a.idDocName=void 0,a.idDocCheck=void 0,a.idNrSource="",a.state="checking…",k();try{await F(a,n)}catch(e){a.state="error",a.error=e.message}t++,x(`Checked ${t}/${u.length}…`),k()}n.remove()}await Promise.all([n(),n()]);const a=e=>u.filter(t=>t.state===e).length;x(`Done: ${a("ready")} ready, ${a("check")} need a check, ${a("skip")} skipped, ${a("error")} errors.`),y("#sdw-check").disabled=!1},y("#sdw-cw").onchange=()=>{u.filter(e=>"Curaçao"===e.island&&!["sent","skip"].includes(e.state)).forEach(e=>{e.office=y("#sdw-cw").value,e.warnings=e.warnings.filter(e=>"choose Curaçao office"!==e),e.office||e.warnings.push("choose Curaçao office")}),k()},y("#sdw-tickready").onclick=()=>{u.forEach(e=>{"ready"===e.state&&(e.ticked=!0)}),k()},y("#sdw-send").onclick=async()=>{const e=u.filter(e=>e.ticked&&["ready","check"].includes(e.state)),t=e.map(e=>`• ${e.accName||e.id} → ${e.office||"(no office!)"}`).join("\n");if(confirm(`Send ${e.length} user(s) to the deurwaarder?\nThis marks their subscriptions "collection paused" and open invoices "uncollectible", and emails the case file.\n\n${t}`)){y("#sdw-send").disabled=!0,y("#sdw-check").disabled=!0;for(let t=0;t<e.length;t++){const n=e[t];x(`Sending ${t+1}/${e.length}: ${n.accName}…`);try{await A(n),n.state="sent",n.ticked=!1}catch(e){n.ticked=!1,n.submitted?(n.state="sent",n.warnings=[e.message]):(n.state="error",n.error=e.message)}k()}x(`Finished: ${e.filter(e=>"sent"===e.state).length} sent, ${e.filter(e=>"error"===e.state).length} errors.`),y("#sdw-check").disabled=!1}},"idcheck"===w&&(g.remove(),b.remove(),await async function(e){const t="sdw.idcheck.",n=document.createElement("div");n.id="sdw-idcheck",n.innerHTML=`\n    <style>\n      #sdw-idcheck{position:fixed;inset:16px;z-index:2147483000;background:#fff;color:#222;font:13px/1.4 system-ui,sans-serif;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}\n      #sdw-idcheck header{display:flex;gap:10px;align-items:center;padding:12px 16px;border-bottom:1px solid #eee;flex-wrap:wrap}\n      #sdw-idcheck h2{font-size:16px;margin:0 auto 0 0}\n      #sdw-idcheck button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #ccc;background:#f7f7f7;cursor:pointer}\n      #sdw-idcheck button.primary{background:#347AF0;color:#fff;border-color:#347AF0}\n      #sdw-idcheck button:disabled{opacity:.5;cursor:default}\n      #sdw-idcheck .body{overflow:auto;flex:1}\n      #sdw-idcheck table{border-collapse:collapse;width:100%}\n      #sdw-idcheck th,#sdw-idcheck td{padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:left;vertical-align:top}\n      #sdw-idcheck th{position:sticky;top:0;background:#fafafa;font-weight:600;font-size:12px}\n      #sdw-idcheck .ok{color:#1b8a3a}#sdw-idcheck .bad{color:#c62828;font-weight:600}#sdw-idcheck .warn{color:#b26a00}\n      #sdw-idcheck footer{padding:10px 16px;border-top:1px solid #eee;display:flex;gap:10px;align-items:center;flex-wrap:wrap}\n      #sdw-ic-log{margin-left:auto;font-size:12px;color:#555}\n    </style>\n    <header>\n      <h2>ID check · ${e.length} past-due users <small style="font-weight:400;color:#888">read-only</small></h2>\n      <label><input type="checkbox" id="sdw-ic-only"> Only problems</label>\n      <button id="sdw-ic-start" class="primary">Start check</button>\n      <button id="sdw-ic-stop" disabled>Stop</button>\n      <button id="sdw-ic-csv">Download Excel</button>\n      <button id="sdw-ic-close">Close</button>\n    </header>\n    <div class="body"><table><thead><tr><th>#</th><th>User</th><th>Days late</th><th>Past due</th><th>Name on account</th><th>Name on payslip</th><th>Name on ID</th><th>Result</th></tr></thead><tbody id="sdw-ic-rows"></tbody></table></div>\n    <footer><span>Compares account, latest payslip and ID (Statement → Account overview). Nothing is sent or changed. Results are remembered in this browser for 30 days (a newer payslip is checked again).</span><span id="sdw-ic-log"></span></footer>`,document.body.appendChild(n);const a=e=>n.querySelector(e),s=e.map((e,t)=>({...e,n:t+1,state:"waiting"}));let o=!1,r=!1,l=0;const d=e=>"match"===e?"ok":"no"===e?"bad":"warn";let p=0;function h(){p||(p=setTimeout(()=>{p=0,function(){const e=a("#sdw-ic-only").checked,t=e=>"done"!==e.state?"waiting"===e.state?4:3:e.hard?0:e.ok?5:1,n=s.filter(t=>!e||"done"===t.state&&!t.ok).slice().sort((e,n)=>t(e)-t(n)||e.n-n.n);a("#sdw-ic-rows").innerHTML=n.map(e=>`<tr${e.hard?' style="background:#fdecea"':""}>\n        <td>${e.n}</td>\n        <td><a href="/admin/users/${i(e.id)}" target="_blank">${i(e.accName||e.name||e.id)}</a></td>\n        <td>${i(e.dpd??"")}</td><td>${i(e.pastDue||e.pd||"")}</td>\n        <td>${i(e.accName||"")}</td>\n        <td>${null!=e.slipName?`<span class="${d(e.vsSlip)}">${i(e.slipName||"?")}</span>${e.slipUrl?` · <a href="${i(e.slipUrl)}" target="_blank">open</a>`:""}`:""}</td>\n        <td>${null!=e.idName?`<span class="${d(e.vsId)}">${i(e.idName||(e.noPhoto?"no photo":"?"))}</span> · <a href="/account-overview/${i(e.id)}" target="_blank">open</a>${e.onfidoUrl&&!e.idName?` · <a href="${i(e.onfidoUrl)}" target="_blank">Onfido</a>`:""}`:""}</td>\n        <td>${function(e){return"error"===e.state?`<span class="warn">Error: ${i(e.error)}</span>`:"done"!==e.state?i(e.state):e.ok?'<span class="ok">✔ All match</span>':`<span class="${e.hard?"bad":"warn"}">${i(e.problems.join("; "))}</span>`}(e)}${e.cached?' <small style="color:#888">(remembered)</small>':""}</td></tr>`).join("");const o=s.filter(e=>"done"===e.state),r=o.filter(e=>!e.ok),c=l?Math.round((Date.now()-l)/1e3):0;a("#sdw-ic-log").textContent=`${o.length}/${s.length} checked · ${o.length-r.length} match · ${r.length} problems`+(c?` · ${Math.floor(c/60)}m ${c%60}s`:"")}()},250))}function m(e){let t,n=-1;for(let a=0;a<e.length;a++){t=255&(n^e[a]);for(let e=0;e<8;e++)t=1&t?t>>>1^3988292384:t>>>1;n=n>>>8^t}return~n>>>0}async function f(e,t){return await $(e,t)}function u(e){if(e.idDone&&e.slipDone){if(e.slipName)try{localStorage.setItem(t+e.id,JSON.stringify({at:Date.now(),payslipDate:e.slipDate||"",accName:e.accName,slipName:e.slipName,idName:e.idName||"",onfidoUrl:e.onfidoUrl||"",onfidoNote:e.onfidoNote||"",slipUrl:e.slipUrl||"",v:2}))}catch(e){}e.vsSlip=e.slipName?c(e.accName,e.slipName):"unknown",e.vsId=e.idName?c(e.accName,e.idName):"unknown",e.vsIdSlip=e.idName&&e.slipName?c(e.slipName,e.idName):"unknown",e.problems=[],e.slipName||(e.slipErr&&!e.slipUrl?e.problems.push("payslip: "+e.slipErr):e.slipUrl?e.problems.push("payslip not readable"+(e.slipErr?" ("+e.slipErr+")":"")):e.problems.push("no payslip")),e.idName||e.problems.push(e.noPhoto?e.onfidoUrl?"no ID photo in Statement – check the ID in Onfido":e.onfidoNote?"no ID photo in Statement – Onfido approved manually":"no ID on file (no photo in Statement, no Onfido)":/ID photo not readable/.test(e.idErr||"")?"ID photo not readable – open the Statement":"ID not readable"+(e.idErr?" ("+e.idErr+")":"")),"no"===e.vsSlip&&e.problems.push("payslip ≠ account"),"no"===e.vsId&&e.problems.push("ID ≠ account"),"no"===e.vsIdSlip&&e.problems.push("ID ≠ payslip"),"partial"===e.vsSlip&&e.problems.push("payslip ≈ account (partial)"),"partial"===e.vsId&&e.problems.push("ID ≈ account (partial)"),e.hard=[e.vsSlip,e.vsId,e.vsIdSlip].includes("no"),e.ok=!e.problems.length,e.state="done"}}a("#sdw-ic-only").onchange=h,a("#sdw-ic-close").onclick=()=>{o=!0,n.remove()},a("#sdw-ic-stop").onclick=()=>{o=!0,a("#sdw-ic-stop").disabled=!0},a("#sdw-ic-csv").onclick=()=>{const e=location.origin,t=e=>"done"!==e.state?4:e.hard?0:e.ok?5:1,n=s.slice().sort((e,n)=>t(e)-t(n)||e.n-n.n),a=n.map(t=>{const n="done"===t.state?t.hard?2:t.ok?0:3:0,a=parseFloat(String(t.pastDue||t.pd||"").replace(/[^\d.\-]/g,""));return[{v:t.n},{v:Number(t.id)||t.id},{v:t.accName||t.name||"",s:n},{v:t.slipName||"",s:n},{v:t.idName||(t.noPhoto?"no ID photo":""),s:n},{v:"done"===t.state?t.ok?"All match":t.problems.join("; "):"not checked",s:n},{v:Number(t.dpd)||""},{v:isFinite(a)?a:t.pastDue||""},{v:"Account",link:e+"/admin/users/"+t.id},t.slipUrl?{v:"Payslip",link:t.slipUrl}:{v:""},{v:"ID",link:e+"/account-overview/"+t.id},t.onfidoUrl?{v:"Onfido",link:t.onfidoUrl}:{v:""}]}),o=document.createElement("a");o.href=URL.createObjectURL(function(e,t){const n=e=>String(e??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,""),a=e=>{let t="";for(e++;e;){const n=(e-1)%26;t=String.fromCharCode(65+n)+t,e=Math.floor((e-1)/26)}return t},s=[],o=[e.map(e=>({v:e,s:1})),...t].map((e,t)=>`<row r="${t+1}">${e.map((e,o)=>((e,t,o)=>{const i=a(o)+t,r=e.s?` s="${e.s}"`:"";return e.link?(s.push({ref:i,url:e.link}),`<c r="${i}" s="4" t="inlineStr"><is><t>${n(e.v)}</t></is></c>`):"number"==typeof e.v&&isFinite(e.v)?`<c r="${i}"${r}><v>${e.v}</v></c>`:`<c r="${i}"${r} t="inlineStr"><is><t xml:space="preserve">${n(e.v)}</t></is></c>`})(e,t+1,o)).join("")}</row>`).join(""),i=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${[6,10,30,30,34,50,9,11,10,10,12,10].map((e,t)=>`<col min="${t+1}" max="${t+1}" width="${e}" customWidth="1"/>`).join("")}</cols><sheetData>${o}</sheetData><autoFilter ref="A1:${a(e.length-1)}${t.length+1}"/>${s.length?"<hyperlinks>"+s.map((e,t)=>`<hyperlink ref="${e.ref}" r:id="rIdL${t+1}"/>`).join("")+"</hyperlinks>":""}</worksheet>`,r=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${s.map((e,t)=>`<Relationship Id="rIdL${t+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${n(e.url)}" TargetMode="External"/>`).join("")}</Relationships>`;return function(e){const t=new TextEncoder,n=[],a=[];let s=0;const o=e=>[255&e,e>>>8&255],i=e=>[255&e,e>>>8&255,e>>>16&255,e>>>24&255];for(const r of e){const e=t.encode(r.name),l=t.encode(r.text),d=m(l),c=[...i(67324752),...o(20),...o(2048),...o(0),...o(0),...o(33),...i(d),...i(l.length),...i(l.length),...o(e.length),...o(0)];n.push(new Uint8Array(c),e,l),a.push(new Uint8Array([...i(33639248),...o(20),...o(20),...o(2048),...o(0),...o(0),...o(33),...i(d),...i(l.length),...i(l.length),...o(e.length),...o(0),...o(0),...o(0),...o(0),...i(0),...i(s)]),e),s+=c.length+e.length+l.length}const r=a.reduce((e,t)=>e+t.length,0),l=new Uint8Array([...i(101010256),...o(0),...o(0),...o(e.length),...o(e.length),...i(r),...i(s),...o(0)]);return new Blob([...n,...a,l],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"})}([{name:"[Content_Types].xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'},{name:"_rels/.rels",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'},{name:"xl/workbook.xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ID check" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'ID check\'!$A$1:$'+a(e.length-1)+"$"+(t.length+1)+"</definedName></definedNames></workbook>"},{name:"xl/_rels/workbook.xml.rels",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'},{name:"xl/worksheets/sheet1.xml",text:i},{name:"xl/worksheets/_rels/sheet1.xml.rels",text:r},{name:"xl/styles.xml",text:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts><fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFDECEA"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF4E0"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8F0FE"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="5"><xf/><xf fontId="1" fillId="4" applyFont="1" applyFill="1"/><xf fillId="2" applyFill="1"/><xf fillId="3" applyFill="1"/><xf fontId="2" applyFont="1"/></cellXfs></styleSheet>'}])}(["#","User ID","Name on account","Name on payslip","Name on ID","Result","Days late","Past due","Account","Payslip","ID (Statement)","Onfido"],a)),o.download="suave-id-check-"+(new Date).toISOString().slice(0,10)+".xlsx",o.click()};const w="sdw.idname.";async function g(e){try{let n=JSON.parse(localStorage.getItem(w+e.id)||"null");if(!n){const a=JSON.parse(localStorage.getItem(t+e.id)||"null");a&&a.idName&&(n={name:a.idName})}if(n&&n.name)return e.idName=n.name,e.idDone=!0,void(e.accName||(e.accName=e.name||""));if(n&&n.noPhoto&&Date.now()-n.at<6048e5)return e.idName="",e.idErr="no ID photo in Statement",e.noPhoto=!0,e.idDone=!0,void(e.accName||(e.accName=e.name||""))}catch(e){}try{const t=await T(e.id);if(e.idName=t?t.name:"",t&&t.accountName&&!e.accName&&(e.accName=t.accountName),e.idName)try{localStorage.setItem(w+e.id,JSON.stringify({name:e.idName,at:Date.now()}))}catch(e){}}catch(t){if(e.idName=e.idName||"",e.idErr=t.message,t.noPhoto){e.noPhoto=!0;try{localStorage.setItem(w+e.id,JSON.stringify({noPhoto:!0,at:Date.now()}))}catch(e){}}}e.accName||(e.accName=e.name||""),e.idDone=!0}let y=!0;async function x(e,t){if(y)try{const t=await async function(e){let t="";try{t=localStorage.getItem("accessToken")||""}catch(e){}if(t=t.replace(/^"|"$/g,""),!t){const e=new Error("no admin login");throw e.fatal=!0,e}const n=decodeURIComponent((document.cookie.match(/XSRF-TOKEN=([^;]+)/)||[])[1]||""),a=await fetch("/api/v1/admin/manage-user/"+e,{method:"POST",credentials:"include",headers:{Authorization:"Bearer "+t,Accept:"application/json","Content-Type":"application/json","X-Requested-With":"XMLHttpRequest",...n?{"X-XSRF-TOKEN":n}:{}},body:"{}"});if([401,403,404,405,419].includes(a.status)){const e=new Error("admin data "+a.status);throw e.fatal=!0,e}if(!a.ok)throw new Error("admin data "+a.status);const s=await a.json();let o=null;const i=new Set;if(function t(n,a){if(!(o||!n||"object"!=typeof n||i.has(n)||a>6))if(i.add(n),String(n.id)!==String(e)||!Array.isArray(n.payslip_past)&&!Array.isArray(n.payslip))for(const e in n)t(n[e],a+1);else o=n}(s,0),!o){const e=new Error("admin data: user not in answer");throw e.fatal=!0,e}return o}(e.id);t.name&&(e.accName=String(t.name).trim()),/^https:\/\/dashboard\.(us\.)?onfido\.com\//.test(t.link_result_onfido||"")?e.onfidoUrl=t.link_result_onfido:(t.link_result_onfido||t.id_onfido_verified)&&(e.onfidoNote="manual"),"number"==typeof t.total_past_due&&(e.pastDue=t.total_past_due.toFixed(2)+" Fl");const n=(t.payslip_past||t.payslip||[]).filter(e=>e&&e.textractPayslip&&/^https:\/\/suave-payslip\.s3\.amazonaws\.com\//.test(e.textractPayslip.path||"")).sort((e,t)=>String(t.created_at).localeCompare(String(e.created_at)))[0];e.slipUrl=n?n.textractPayslip.path:"",e.slipDate=n?String(n.created_at||"").slice(0,10):"",e.slipErr="";const a=n?String(n.textractPayslip.name||"").trim():"";return a||!e.slipUrl?(e.slipName=a,void(e.slipDone=!0)):(e.slipJob=E(e.slipUrl).then(t=>{e.slipName=t.name},t=>{e.slipName="",e.slipErr=t.message}),e.slipJob.then(()=>{e.slipDone=!0,u(e),h()}),void(e.slipAsync=!0))}catch(e){e.fatal&&(y=!1)}let n=null;for(let a=0;a<2&&!n;a++)try{n=await f(t,e.id)}catch(t){e.slipErr=t.message}if(!n)return void(e.slipDone=!0);const a=n.body.innerText,s=((a.match(/(?:^|\n)\s*Name:\s*([^\n\t]+)/)||[])[1]||"").trim();s&&(e.accName=s),e.pastDue=((a.match(/Total past due:\s*([^\n\t]+)/)||[])[1]||"").trim();const o=I(n);if(e.slipUrl=o?o.url:"",e.slipDate=o?o.date:"",e.slipErr="",o&&o.ocrName)return e.slipName=o.ocrName,void(e.slipDone=!0);e.slipJob=e.slipUrl?E(e.slipUrl).then(t=>{e.slipName=t.name},t=>{e.slipName="",e.slipErr=t.message}):Promise.resolve(e.slipName=""),e.slipJob.then(()=>{e.slipDone=!0,u(e),h()}),e.slipAsync=!0}a("#sdw-ic-start").onclick=async()=>{if(r)return;if(r=!0,o=!1,a("#sdw-ic-start").disabled=!0,a("#sdw-ic-stop").disabled=!1,!await S())return alert("The site password is needed to read payslips and IDs."),r=!1,void(a("#sdw-ic-start").disabled=!1);l=Date.now();const e=s.filter(e=>"done"!==e.state);e.forEach(e=>{e.problems=[],e.idErr="",e.slipErr="",e.idDone=!1,e.slipDone=!1,e.cached=!1,e.slipAsync=!1,e.slipJob=null,e.noPhoto=!1,e.state="checking…";try{const n=JSON.parse(localStorage.getItem(t+e.id)||"null");n&&Date.now()-n.at<2592e6&&n.slipName&&(Object.assign(e,{accName:n.accName,slipName:n.slipName,slipDate:n.payslipDate,onfidoUrl:n.onfidoUrl||"",onfidoNote:n.onfidoNote||"",slipUrl:n.slipUrl||"",cached:!0,cacheHasOnfido:2===n.v}),n.idName&&(e.idName=n.idName,e.idDone=!0))}catch(e){}}),h();let n=0;const i=e.filter(e=>!e.idDone);let d=0;await Promise.all([...Array.from({length:10},async function(){for(;!o&&n<i.length;){const e=i[n++];await g(e),u(e),h()}}),...Array.from({length:8},async function(){const t=document.createElement("iframe");for(t.style.cssText="position:fixed;left:-4000px;top:0;width:1400px;height:1000px;border:0;",document.body.appendChild(t);!o&&d<e.length;){const n=e[d++];n.cached&&n.slipName&&n.cacheHasOnfido?(n.slipDone=!0,u(n),h()):(await x(n,t),n.slipAsync||(u(n),h()))}t.remove()})]),await Promise.all(e.filter(e=>e.slipJob).map(e=>e.slipJob)),e.forEach(e=>{"done"!==e.state&&(e.state=e.idDone||e.slipDone?"stopped":"waiting")}),r=!1,a("#sdw-ic-start").disabled=!1,a("#sdw-ic-start").textContent="Continue",a("#sdw-ic-stop").disabled=!0,h()},h()}(u))})()
}

// What the bookmark does: looks where you are and opens the right tool. Clicking it again always shows the menu.
function suaveMenu(T){
  const at = location.hostname, admin = /(^|\.)paywithsuave\.com$/.test(at), first = !window.__suaveMenu; window.__suaveMenu = 1;
  if (/(^|\.)intercom\.com$/.test(at)) return T.intercom();
  const old = document.getElementById("suave-menu"); if (old){ old.remove(); return; }
  const menu = () => {
    const host = document.createElement("div"); host.id = "suave-menu"; const root = host.attachShadow({ mode: "open" });
    const items = admin ? [["booker", "Book Payments", "Book the bailiff's Excel. Go to Loan tape → Deurwaarder first."], ["list", "Reminders", "Read the past due list and copy it for Intercom."], ["agency", "Agency Check", "Connect auto-read, or read the list by hand."], ["deur", "Send to deurwaarder / ID check", "For the list you opened from Agency Check."]]
      : [["https://admin.paywithsuave.com/", "Open Suave admin", "Then click this bookmark again there."], ["https://app.intercom.com/", "Open Intercom", "Then click this bookmark again there."]];
    root.innerHTML = `<style>.p{position:fixed;top:16px;right:16px;z-index:2147483647;width:330px;max-width:calc(100vw - 32px);box-sizing:border-box;background:#fff;color:#1C2A36;border-radius:16px;padding:14px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 18px 50px rgba(20,40,80,.35)}.h{display:flex;align-items:center;margin:0 4px 8px}.h b{flex:1;font-size:16px;color:#347AF0}button{font:inherit;cursor:pointer}.x{border:0;background:none;font-size:22px;line-height:1;color:#52677A}.i{display:block;width:100%;text-align:left;border:1px solid #DCE6F0;background:#F6FAFF;border-radius:10px;padding:10px 12px;margin-top:8px;color:inherit}.i:hover,.i:focus-visible{border-color:#347AF0;outline:none}.i span{display:block;color:#52677A;font-size:12.5px}</style><div class="p" role="dialog" aria-label="Suave"><div class="h"><b>Suave</b><button class="x" aria-label="Close">×</button></div>${items.map(([k, n, d]) => `<button class="i" data-k="${k}"><b>${n}</b><span>${d}</span></button>`).join("")}</div>`;
    root.querySelector(".x").onclick = () => host.remove();
    root.querySelectorAll(".i").forEach(b => b.onclick = () => { host.remove(); const k = b.dataset.k; T[k] ? T[k]() : window.open(k, "_blank"); });
    document.body.appendChild(host);
  };
  if (!admin || !first || !window.opener) return menu();
  if (window.name === "suaveAdmin") return T.agency();   // opened with "Connect auto-read"
  // Opened from Agency Check with a list for the deurwaarder or the ID check? Then go straight to that.
  let done = false; const go = f => { if (!done){ done = true; removeEventListener("message", got); f(); } };
  const got = e => { if (e.origin === "https://suave.davidadvice.uk" && e.data && e.data.type === "sdw-data") go(Array.isArray(e.data.list) && e.data.list.length ? T.deur : menu); };
  addEventListener("message", got); try { window.opener.postMessage({ type: "sdw-request" }, "https://suave.davidadvice.uk"); } catch(e){} setTimeout(() => go(menu), 1200);
}

// ---------- the page: fills every <section data-suave-bookmark="nl|en"> with the same button and explanation ----------
const code = "javascript:" + encodeURIComponent("(" + suaveMenu + ")({booker:" + suaveBoeker + ",list:" + suaveLijst + ",agency:" + agencyCheck + ",deur:" + deurwaarder + ",intercom:" + intercomVersturen + "});void 0");
const NL = { h: "Zet de knop Suave in je bladwijzerbalk", once: "Eenmalig", p: "Eén knop voor alles: betalingen boeken, herinneringen, Intercom, Agency Check en deurwaarder. Heb je hem al? Dan hoeft dit niet nog een keer. Sleep hem met je muis naar de <b>bladwijzerbalk</b> bovenin Chrome. Zie je die balk niet? Druk op <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>.", drag: "Niet klikken, maar slepen: houd de knop vast en sleep hem naar de bladwijzerbalk.", old: "Oude knoppen (Suave Boeker, 1 · Suave Lijst, 2 · Intercom Versturen, Agency Check, Suave → Deurwaarder) mag je verwijderen.", no: "Slepen lukt niet?", copy: "Code kopiëren", ok: "Gekopieerd", add: "Rechtsklik op de bladwijzerbalk → <b>Pagina toevoegen…</b>", name: "Naam: <b>Suave</b>. Bij URL: plak de code (<kbd>Ctrl</kbd>+<kbd>V</kbd>) en klik <b>Opslaan</b>.", bad: "Kopiëren lukte niet. Probeer de knop te slepen." };
const EN = { h: "Put the Suave button in your bookmarks bar", once: "Once", p: "One button for everything: Book Payments, Reminders, Intercom, Agency Check and deurwaarder. Already have it? Then skip this. Drag it with your mouse to the <b>bookmarks bar</b> at the top of Chrome. Don't see the bar? Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>.", drag: "Don't click – drag: hold the button and drop it on the bookmarks bar.", old: "You can delete the old buttons (Suave Boeker, 1 · Suave Lijst, 2 · Intercom Versturen, Agency Check, Suave → Deurwaarder).", no: "Dragging doesn't work?", copy: "Copy button code", ok: "Copied", add: "Right-click the bookmarks bar → <b>Add page…</b>", name: "Name: <b>Suave</b>. In URL paste the code (<kbd>Ctrl</kbd>+<kbd>V</kbd>) and click <b>Save</b>.", bad: "Copying failed. Try dragging the button." };
document.querySelectorAll("[data-suave-bookmark]").forEach(s => {
  const t = s.dataset.suaveBookmark === "en" ? EN : NL;
  s.innerHTML = `<h2 class="section-title">${t.h} <span class="tag">${t.once}</span></h2><p>${t.p}</p><a class="bm" href="#">Suave</a><div class="hint" role="status" hidden style="color:var(--tool);font-weight:600">${t.drag}</div><div class="hint">${t.old}</div><details><summary>${t.no}</summary><ol><li><button type="button" class="btn btn-secondary" style="min-height:36px;padding:6px 14px;font-size:14px">${t.copy}</button> <span class="ok" role="status" hidden>${t.ok}</span></li><li>${t.add}</li><li>${t.name}</li></ol></details>`;
  const a = s.querySelector(".bm"), ok = s.querySelector(".ok"); a.href = code;
  a.addEventListener("click", e => { e.preventDefault(); s.querySelector(".hint").hidden = false; });
  s.querySelector("button").addEventListener("click", async () => { try { await navigator.clipboard.writeText(code); ok.hidden = false; setTimeout(() => { ok.hidden = true; }, 4000); } catch(e){ alert(t.bad); } });
});
})();
