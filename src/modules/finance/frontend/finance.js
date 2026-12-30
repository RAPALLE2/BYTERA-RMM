// finance.js (module "finance") - cost & payment tracker (overview only)
// ----------------------------------------------------------------------
// Left: all wallets at a glance (balance per currency, recurring per month).
// Right: bookings / recurring costs / costs per device of the chosen wallet.
// UI rules: only the data area loads (toolbar stays), spinner only after
// 500 ms and then at least 200 ms, existing data stays dimmed while
// refreshing, empty states tell WHY they are empty, errors say what failed
// and offer "Try again", forms keep their values on errors and block double
// submits, validation only after leaving a field, colour never alone.
import { getToken } from "/js/app/api.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm, uiModal } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";

const API = "/api/finance";

async function fq(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  let body = opts.body;
  if (body !== undefined && typeof body !== "string") { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  let r;
  try { r = await fetch(API + path, { ...opts, headers, body }); }
  catch { throw new Error(t("The server could not be reached - check the connection and try again.")); }
  if (!r.ok) {
    let msg = `${t("Error")} ${r.status}`;
    try { const j = await r.json(); if (j.detail) msg = j.detail; } catch { /* not JSON */ }
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r;
}
const fj = async (p, o) => (await fq(p, o)).json();

// ------------------------------------------------------------------ format
function money(cents, cur) {
  const v = (Number(cents) || 0) / 100;
  try { return v.toLocaleString(undefined, { style: "currency", currency: cur || "EUR" }); }
  catch { return `${v.toFixed(2)} ${cur || ""}`; }
}
const plural = (n, one, many) => `${n} ${t(n === 1 ? one : many)}`;
const today = () => new Date().toISOString().slice(0, 10);
function period(kind) {
  const d = new Date(); const y = d.getFullYear(); const m = d.getMonth();
  const iso = (x) => new Date(x.getTime() - x.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  if (kind === "month") return [iso(new Date(y, m, 1)), iso(new Date(y, m + 1, 0))];
  if (kind === "lastmonth") return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
  if (kind === "year") return [`${y}-01-01`, `${y}-12-31`];
  if (kind === "lastyear") return [`${y - 1}-01-01`, `${y - 1}-12-31`];
  return ["", ""];
}
const clientName = (id) => (state.clients || []).find((c) => c.id === id)?.hostname || "";
const REC = { none: "once", monthly: "monthly", quarterly: "quarterly", yearly: "yearly" };

// Delayed spinner: show after 500 ms, then for at least 200 ms (no flicker).
function delayedBusy(el) {
  let shownAt = 0;
  const timer = setTimeout(() => { el.classList.add("fin-busy"); shownAt = Date.now(); }, 500);
  return async () => {
    clearTimeout(timer);
    if (shownAt) {
      const left = 200 - (Date.now() - shownAt);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
      el.classList.remove("fin-busy");
    }
  };
}

function css() {
  if (document.getElementById("fin-css")) return;
  const s = document.createElement("style");
  s.id = "fin-css";
  s.textContent = `
  .fin{display:flex;height:100%;min-height:0}
  .fin-side{width:290px;border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0}
  .fin-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
  .fin-bar{display:flex;gap:8px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border);flex-wrap:wrap}
  .fin-data{flex:1;overflow:auto;padding:12px;position:relative;transition:opacity .15s}
  .fin-data.fin-dim{opacity:.55;pointer-events:none}
  .fin-busy::after{content:"";position:absolute;top:14px;right:16px;width:16px;height:16px;border-radius:50%;
    border:2px solid var(--accent);border-right-color:transparent;animation:finspin .8s linear infinite}
  @keyframes finspin{to{transform:rotate(360deg)}}
  .fin-w{padding:9px 11px;border:1px solid var(--border);border-radius:10px;margin:0 8px 8px;cursor:pointer;min-width:0}
  .fin-w.sel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
  .fin-w .nm{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .fin-w .sub{font-size:11px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .fin-bal{font-size:13px;font-variant-numeric:tabular-nums;margin-top:3px}
  .fin-pos{color:var(--online,#3ecf8e)} .fin-neg{color:var(--danger,#ff4d6d)}
  .fin-t{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed}
  .fin-t th{text-align:left;font-size:11px;color:var(--subtext);font-weight:600;padding:6px;border-bottom:1px solid var(--border)}
  .fin-t td{padding:6px;border-bottom:1px solid var(--border);vertical-align:top;min-width:0}
  .fin-t td .clip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
  .fin-t td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .fin-sk{height:14px;border-radius:4px;background:linear-gradient(90deg,var(--border),transparent,var(--border));background-size:200% 100%;animation:finsk 1.2s infinite}
  @keyframes finsk{to{background-position:-200% 0}}
  .fin-empty{text-align:center;padding:40px 20px;color:var(--subtext)}
  .fin-empty h4{margin:0 0 6px;color:var(--text);font-size:15px}
  .fin-err{border:1px solid var(--danger);background:rgba(255,77,109,.08);border-radius:8px;padding:10px 12px;margin-bottom:10px;font-size:13px}
  .fin-form .row{margin-bottom:9px} .fin-form label{display:block;font-size:12px;color:var(--subtext);margin-bottom:2px}
  .fin-form input:not([type=checkbox]),.fin-form select,.fin-form textarea{width:100%}
  .fin-form label.chk{display:flex;align-items:center;gap:6px;color:var(--text);margin-top:20px}
  .fin-form .ferr{color:var(--danger);font-size:11.5px;margin-top:2px}
  .fin-form .ferr::before{content:"⚠ "}
  .fin-form .grid{display:grid;grid-template-columns:1fr 1fr;gap:0 10px}
  .btn .fin-sp{display:inline-block;width:11px;height:11px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:finspin .8s linear infinite;vertical-align:-1px}
  `;
  document.head.appendChild(s);
}

// ================================================================== app
export function renderFinance(body, win) {
  css();
  let data = null;               // null = not loaded yet (not "empty"!)
  let entries = null;
  let loadError = "";
  let walletSel = "all";
  let tab = "book";
  let per = "month";
  let [from, to] = period(per);
  let search = "";

  body.innerHTML = `<div class="fin">
    <div class="fin-side">
      <div class="fin-bar"><b style="flex:1">💶 ${esc(t("Wallets"))}</b>
        <button class="btn btn-sm" data-newwallet>＋ ${esc(t("Wallet"))}</button></div>
      <div data-wallets style="flex:1;overflow:auto;padding-top:8px"></div>
    </div>
    <div class="fin-main">
      <div class="fin-bar">
        <div class="tab-bar" style="gap:4px">
          <button class="tab-btn" data-tab="book">${esc(t("Bookings"))}</button>
          <button class="tab-btn" data-tab="rec">${esc(t("Recurring"))}</button>
          <button class="tab-btn" data-tab="dev">${esc(t("Devices"))}</button>
        </div>
        <select data-per title="${esc(t("Period"))}">
          <option value="month">${esc(t("This month"))}</option><option value="lastmonth">${esc(t("Last month"))}</option>
          <option value="year">${esc(t("This year"))}</option><option value="lastyear">${esc(t("Last year"))}</option>
          <option value="all">${esc(t("All time"))}</option><option value="custom">${esc(t("Custom …"))}</option>
        </select>
        <span data-custom style="display:none;gap:4px;align-items:center">
          <input type="date" data-from style="width:140px"> – <input type="date" data-to style="width:140px"></span>
        <input type="search" data-search placeholder="${esc(t("Search bookings …"))}" style="width:180px">
        <span style="flex:1"></span>
        <button class="btn btn-primary btn-sm" data-new>＋ ${esc(t("Booking"))}</button>
        <button class="btn btn-sm" data-exp="csv" title="${esc(t("Export as CSV"))}">CSV</button>
        <button class="btn btn-sm" data-exp="xlsx" title="${esc(t("Export as Excel"))}">XLSX</button>
        <button class="btn btn-sm" data-exp="pdf" title="${esc(t("Export as PDF"))}">PDF</button>
      </div>
      <div class="fin-data" data-data></div>
    </div></div>`;
  const $ = (s) => body.querySelector(s);
  const dataEl = $("[data-data]");
  const walletsEl = $("[data-wallets]");

  // ---------------------------------------------------------------- load
  async function load() {
    const hadData = !!data;
    if (hadData) dataEl.classList.add("fin-dim");     // keep old data visible while refreshing
    const done = delayedBusy(dataEl);
    loadError = "";
    try {
      const q = `?date_from=${from}&date_to=${to}`;
      const [ov, en] = await Promise.all([fj(`/overview${q}`), fj(`/entries${q}&wallet=${encodeURIComponent(walletSel)}`)]);
      data = ov;
      entries = en.entries || [];
      if (walletSel !== "all" && !data.wallets.some((w) => w.id === walletSel)) walletSel = "all";
    } catch (e) {
      loadError = e.message;
    } finally {
      await done();
      dataEl.classList.remove("fin-dim");
    }
    draw();
  }

  // ---------------------------------------------------------------- draw
  function sumsHtml(sums, compact = false) {
    const cs = Object.entries(sums || {});
    if (!cs.length) return `<span style="color:var(--subtext)">${esc(t("No bookings in this period"))}</span>`;
    return cs.map(([cur, s]) => `<div><b class="${s.balance < 0 ? "fin-neg" : "fin-pos"}">${s.balance < 0 ? "▼" : "▲"} ${esc(money(s.balance, cur))}</b>
      ${compact ? "" : `<span style="color:var(--subtext);font-size:11px"> · +${esc(money(s.income, cur))} / −${esc(money(s.expense, cur))}</span>`}</div>`).join("");
  }

  function drawWallets() {
    if (!data) {
      walletsEl.innerHTML = [1, 2, 3].map(() => `<div class="fin-w"><div class="fin-sk" style="width:60%"></div>
        <div class="fin-sk" style="width:40%;margin-top:6px"></div></div>`).join("");
      return;
    }
    const all = `<div class="fin-w ${walletSel === "all" ? "sel" : ""}" data-w="all">
      <div class="nm">🌐 ${esc(t("All wallets at a glance"))}</div>
      <div class="fin-bal">${sumsHtml(data.totals, true)}</div></div>`;
    walletsEl.innerHTML = all + data.wallets.map((w) => {
      const rec = Object.entries(w.recurring_monthly || {}).filter(([, v]) => v)
        .map(([c, v]) => `${v < 0 ? "−" : "+"}${money(Math.abs(v), c)}/${t("mo")}`).join(" · ");
      return `<div class="fin-w ${walletSel === w.id ? "sel" : ""}" data-w="${esc(w.id)}" title="${esc(w.note || "")}">
        <div class="nm">${w.personal ? "👛" : "💼"} ${esc(w.personal ? t("My wallet") : w.name)}</div>
        <div class="sub">${esc(w.owner_label)} · ${esc(plural(w.count, "booking", "bookings"))}</div>
        <div class="fin-bal">${sumsHtml(w.sums, true)}</div>
        ${rec ? `<div class="sub">🔁 ${esc(rec)}</div>` : ""}
      </div>`;
    }).join("");
    walletsEl.querySelectorAll("[data-w]").forEach((el) => el.addEventListener("click", () => { walletSel = el.dataset.w; load(); }));
    walletsEl.querySelectorAll("[data-w]").forEach((el) => el.addEventListener("dblclick", () => {
      const w = data.wallets.find((x) => x.id === el.dataset.w); if (w) walletDialog(w);
    }));
  }

  function errorBox() {
    return `<div class="fin-err">⚠ ${esc(t("Loading the finance data failed:"))} ${esc(loadError)}
      <button class="btn btn-sm" data-retry style="margin-left:8px">↻ ${esc(t("Try again"))}</button></div>`;
  }

  function filtered() {
    const q = search.trim().toLowerCase();
    return (entries || []).filter((e) => !q || `${e.title} ${e.category} ${e.counterparty} ${clientName(e.client_id)} ${e.note}`.toLowerCase().includes(q));
  }

  function drawBookings() {
    const real = filtered().filter((e) => e.recurring === "none");
    if (!(entries || []).some((e) => e.recurring === "none") && !search) {
      return empty("📒", t("No bookings yet"), t("Bookings show income and expenses of this wallet in the chosen period."), t("Add booking"));
    }
    if (!real.length) {
      return `<div class="fin-empty"><h4>${esc(t("No matching bookings"))}</h4>
        <div>${esc(t("Nothing matches"))} „${esc(search)}“.</div>
        <button class="btn" data-clearsearch style="margin-top:10px">${esc(t("Reset search"))}</button></div>`;
    }
    const wname = (id) => { const w = data.wallets.find((x) => x.id === id); return w ? (w.personal ? t("My wallet") : w.name) : ""; };
    return `<div style="font-size:12px;color:var(--subtext);margin-bottom:6px">${esc(plural(real.length, "booking", "bookings"))}</div>
      <table class="fin-t"><colgroup><col style="width:96px"><col><col style="width:16%"><col style="width:16%"><col style="width:120px"><col style="width:70px"></colgroup>
      <thead><tr><th>${esc(t("Date"))}</th><th>${esc(t("Title"))}</th><th>${esc(t("Category"))} / ${esc(t("Counterparty"))}</th>
        <th>${esc(t("Device"))}${walletSel === "all" ? " / " + esc(t("Wallet")) : ""}</th><th style="text-align:right">${esc(t("Amount"))}</th><th></th></tr></thead>
      <tbody>${real.map((e) => `<tr>
        <td>${esc(e.date)}</td>
        <td><div class="clip">${esc(e.title)}</div>${e.template_id ? `<div class="sub" style="font-size:11px;color:var(--subtext)">🔁 ${esc(t("from recurring"))}</div>` : ""}</td>
        <td><div class="clip">${esc(e.category || "—")}${e.counterparty ? ` · ${esc(e.counterparty)}` : ""}</div></td>
        <td><div class="clip">${e.client_id ? `🖥 ${esc(clientName(e.client_id) || t("removed device"))}` : "—"}${walletSel === "all" ? `<br><span style="color:var(--subtext);font-size:11px">${esc(wname(e.wallet_id))}</span>` : ""}</div></td>
        <td class="num ${e.kind === "income" ? "fin-pos" : "fin-neg"}">${e.kind === "income" ? "＋" : "−"} ${esc(money(e.amount_cents, e.currency))}</td>
        <td style="text-align:right;white-space:nowrap"><button class="btn btn-sm" data-edit="${esc(e.id)}" title="${esc(t("Edit"))}">✎</button>
          <button class="btn btn-sm btn-danger" data-del="${esc(e.id)}" title="${esc(t("Delete"))}">🗑</button></td></tr>`).join("")}</tbody></table>`;
  }

  function drawRecurring() {
    const rec = filtered().filter((e) => e.recurring !== "none");
    if (!rec.length) {
      return search ? `<div class="fin-empty"><h4>${esc(t("No matching costs"))}</h4><button class="btn" data-clearsearch>${esc(t("Reset search"))}</button></div>`
        : empty("🔁", t("No recurring costs"), t("Subscriptions, licences or server costs that repeat - with a reminder before they are due."), t("Add recurring cost"), "monthly");
    }
    return `<table class="fin-t"><colgroup><col><col style="width:110px"><col style="width:110px"><col style="width:150px"><col style="width:130px"><col style="width:150px"></colgroup>
      <thead><tr><th>${esc(t("Title"))}</th><th>${esc(t("Repeats"))}</th><th>${esc(t("Next due"))}</th><th>${esc(t("Booking"))}</th>
        <th style="text-align:right">${esc(t("Amount"))}</th><th></th></tr></thead>
      <tbody>${rec.map((e) => {
        const overdue = e.active && e.next_due && e.next_due < today();
        return `<tr style="${e.active ? "" : "opacity:.55"}">
          <td><div class="clip">${esc(e.title)}</div>${e.client_id ? `<div style="font-size:11px;color:var(--subtext)">🖥 ${esc(clientName(e.client_id) || t("removed device"))}</div>` : ""}</td>
          <td>${esc(t(REC[e.recurring]))}</td>
          <td>${e.active ? `${overdue ? "⚠️ " : ""}<span class="${overdue ? "fin-neg" : ""}">${esc(e.next_due || "—")}</span>` : esc(t("paused"))}</td>
          <td style="font-size:12px">${e.auto_book ? "🤖 " + esc(t("automatic")) : "🔔 " + esc(t("reminder {n} days before", { n: e.remind_days }))}</td>
          <td class="num ${e.kind === "income" ? "fin-pos" : "fin-neg"}">${e.kind === "income" ? "＋" : "−"} ${esc(money(e.amount_cents, e.currency))}</td>
          <td style="text-align:right;white-space:nowrap">${e.active ? `<button class="btn btn-sm" data-book="${esc(e.id)}" title="${esc(t("Book the next due amount now"))}">✓ ${esc(t("Book"))}</button>` : ""}
            <button class="btn btn-sm" data-edit="${esc(e.id)}">✎</button>
            <button class="btn btn-sm btn-danger" data-del="${esc(e.id)}">🗑</button></td></tr>`;
      }).join("")}</tbody></table>`;
  }

  function drawDevices() {
    const byDev = new Map();
    for (const e of entries || []) {
      if (!e.client_id) continue;
      const p = byDev.get(e.client_id) || { booked: {}, monthly: {} };
      const sign = e.kind === "income" ? 1 : -1;
      if (e.recurring === "none") p.booked[e.currency] = (p.booked[e.currency] || 0) + sign * e.amount_cents;
      else if (e.active) p.monthly[e.currency] = (p.monthly[e.currency] || 0) + sign * e.amount_cents / ({ monthly: 1, quarterly: 3, yearly: 12 }[e.recurring] || 1);
      byDev.set(e.client_id, p);
    }
    if (!byDev.size) return empty("🖥", t("No device costs"), t("Link a booking to a device to see what each server or PC costs."), t("Add booking"));
    const fmt = (o) => Object.entries(o).map(([c, v]) => `<span class="${v < 0 ? "fin-neg" : "fin-pos"}">${esc(money(Math.round(v), c))}</span>`).join("<br>") || "—";
    return `<table class="fin-t"><thead><tr><th>${esc(t("Device"))}</th><th style="text-align:right">${esc(t("Booked in period"))}</th>
      <th style="text-align:right">${esc(t("Recurring per month"))}</th></tr></thead><tbody>
      ${[...byDev.entries()].map(([cid, p]) => `<tr><td><div class="clip">🖥 ${esc(clientName(cid) || t("removed device"))}</div></td>
        <td class="num">${fmt(p.booked)}</td><td class="num">${fmt(p.monthly)}</td></tr>`).join("")}</tbody></table>`;
  }

  function empty(icon, title, text, action, rec = "none") {
    return `<div class="fin-empty"><div style="font-size:34px">${icon}</div><h4>${esc(title)}</h4>
      <div style="max-width:420px;margin:0 auto">${esc(text)}</div>
      <button class="btn btn-primary" data-newrec="${rec}" style="margin-top:12px">＋ ${esc(action)}</button></div>`;
  }

  function draw() {
    drawWallets();
    body.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    if (!data && !loadError) {
      dataEl.innerHTML = `<table class="fin-t"><tbody>${Array.from({ length: 6 }, () => `<tr>
        <td style="width:96px"><div class="fin-sk"></div></td><td><div class="fin-sk" style="width:70%"></div></td>
        <td style="width:16%"><div class="fin-sk"></div></td><td style="width:120px"><div class="fin-sk"></div></td></tr>`).join("")}</tbody></table>`;
      return;
    }
    if (!data) { dataEl.innerHTML = errorBox(); wireData(); return; }
    const w = data.wallets.find((x) => x.id === walletSel);
    const head = `<div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:10px;flex-wrap:wrap">
      <div style="flex:1;min-width:0"><div style="font-weight:700;font-size:15px;overflow:hidden;text-overflow:ellipsis">${esc(w ? (w.personal ? t("My wallet") : w.name) : t("All wallets at a glance"))}</div>
        <div style="font-size:12px;color:var(--subtext)">${w ? esc(w.owner_label) + " · " : ""}${esc(from ? `${from} – ${to}` : t("All time"))}</div></div>
      <div style="text-align:right">${sumsHtml(w ? w.sums : data.totals)}</div>
      ${w ? `<button class="btn btn-sm" data-editwallet title="${esc(t("Edit wallet"))}">⚙</button>` : ""}</div>`;
    dataEl.innerHTML = (loadError ? errorBox() : "") + head +
      (tab === "book" ? drawBookings() : tab === "rec" ? drawRecurring() : drawDevices());
    wireData();
  }

  function wireData() {
    dataEl.querySelector("[data-retry]")?.addEventListener("click", load);
    dataEl.querySelector("[data-clearsearch]")?.addEventListener("click", () => { search = ""; $("[data-search]").value = ""; draw(); });
    dataEl.querySelector("[data-editwallet]")?.addEventListener("click", () => walletDialog(data.wallets.find((x) => x.id === walletSel)));
    dataEl.querySelectorAll("[data-newrec]").forEach((b) => b.addEventListener("click", () => entryDialog(null, b.dataset.newrec)));
    dataEl.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => entryDialog((entries || []).find((e) => e.id === b.dataset.edit))));
    dataEl.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      const e = (entries || []).find((x) => x.id === b.dataset.del);
      if (!e || !(await uiConfirm(t("Delete booking “{name}”?", { name: e.title }), { danger: true, okText: t("Delete") }))) return;
      try { await fq(`/entries/${e.id}`, { method: "DELETE" }); load(); }
      catch (err) { window.notify?.(t("Deleting failed:") + " " + err.message, "error"); }
    }));
    dataEl.querySelectorAll("[data-book]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true; b.style.width = b.offsetWidth + "px"; b.innerHTML = `<span class="fin-sp"></span>`;
      try { await fq(`/entries/${b.dataset.book}/book`, { method: "POST" }); window.notify?.(t("Booked."), "success"); load(); }
      catch (err) { window.notify?.(t("Booking failed:") + " " + err.message, "error"); b.disabled = false; b.textContent = "✓ " + t("Book"); }
    }));
  }

  // ---------------------------------------------------------------- dialogs
  // Shared submit handling: keep button width, spinner, block double clicks,
  // keep the typed values and show the error ON TOP of the form.
  async function submitWith(btn, errBox, fn) {
    if (btn.disabled) return;
    const label = btn.innerHTML;
    btn.style.width = btn.offsetWidth + "px";
    btn.disabled = true;
    btn.innerHTML = `<span class="fin-sp"></span>`;
    errBox.style.display = "none";
    try { await fn(); return true; }
    catch (e) { errBox.textContent = "⚠ " + e.message; errBox.style.display = ""; return false; }
    finally { btn.disabled = false; btn.innerHTML = label; btn.style.width = ""; }
  }
  // Validation only after leaving a field; the message disappears as soon as it is fixed.
  function validateOnBlur(input, check) {
    const msg = document.createElement("div"); msg.className = "ferr"; msg.style.display = "none";
    input.after(msg);
    let touched = false;
    const run = () => { const m = check(input.value); msg.textContent = m || ""; msg.style.display = m && touched ? "" : "none"; input.setAttribute("aria-invalid", m && touched ? "true" : "false"); return !m; };
    input.addEventListener("blur", () => { touched = true; run(); });
    input.addEventListener("input", () => { if (touched) run(); });
    return () => { touched = true; return run(); };
  }

  function entryDialog(e, rec = "none") {
    if (!data) return;
    const isNew = !e;
    const ws = data.wallets;
    const wDef = e?.wallet_id || (walletSel !== "all" ? walletSel : ws[0]?.id);
    const cur = e?.currency || ws.find((w) => w.id === wDef)?.currency || "EUR";
    const recur = e?.recurring || rec;
    const clients = (state.clients || []).slice().sort((a, b) => String(a.hostname).localeCompare(String(b.hostname)));
    const m = uiModal(isNew ? t("New booking") : t("Edit booking"), `<form class="fin-form" novalidate>
      <div class="fin-err" data-ferr style="display:none"></div>
      <div class="grid">
        <div class="row"><label>${esc(t("Type"))}</label><select name="kind">
          <option value="expense" ${e?.kind !== "income" ? "selected" : ""}>− ${esc(t("Expense"))}</option>
          <option value="income" ${e?.kind === "income" ? "selected" : ""}>＋ ${esc(t("Income"))}</option></select></div>
        <div class="row"><label>${esc(t("Wallet"))}</label><select name="wallet_id">${ws.map((w) => `<option value="${esc(w.id)}" ${w.id === wDef ? "selected" : ""}>${esc(w.personal ? t("My wallet") : w.name)}</option>`).join("")}</select></div>
      </div>
      <div class="row"><label>${esc(t("Title"))} *</label><input name="title" maxlength="200" value="${esc(e?.title || "")}" placeholder="${esc(t("e.g. Server hosting, licence, invoice 2026-14"))}"></div>
      <div class="grid">
        <div class="row"><label>${esc(t("Amount"))} *</label><input name="amount" inputmode="decimal" value="${e ? (e.amount_cents / 100).toFixed(2) : ""}" placeholder="0.00"></div>
        <div class="row"><label>${esc(t("Currency"))}</label><select name="currency">${data.currencies.map((c) => `<option ${c === cur ? "selected" : ""}>${c}</option>`).join("")}</select></div>
        <div class="row"><label>${esc(t("Date"))}</label><input type="date" name="date" value="${esc(e?.date || today())}"></div>
        <div class="row"><label>${esc(t("Repeats"))}</label><select name="recurring">${Object.entries(REC).map(([k, v]) => `<option value="${k}" ${k === recur ? "selected" : ""}>${esc(t(v))}</option>`).join("")}</select></div>
      </div>
      <div class="grid" data-recopts style="${recur === "none" ? "display:none" : ""}">
        <div class="row"><label>${esc(t("Next due"))}</label><input type="date" name="next_due" value="${esc(e?.next_due || e?.date || today())}"></div>
        <div class="row"><label>${esc(t("Remind days before"))}</label><input type="number" min="0" max="365" name="remind_days" value="${e?.remind_days ?? 7}"></div>
        <div class="row"><label class="chk"><input type="checkbox" name="auto_book" ${e?.auto_book ? "checked" : ""}> ${esc(t("Book automatically when due"))}</label></div>
        <div class="row"><label class="chk"><input type="checkbox" name="active" ${e?.active === 0 ? "" : "checked"}> ${esc(t("Active"))}</label></div>
      </div>
      <div class="grid">
        <div class="row"><label>${esc(t("Category"))}</label><input name="category" maxlength="80" value="${esc(e?.category || "")}" list="fin-cats"></div>
        <div class="row"><label>${esc(t("Counterparty"))}</label><input name="counterparty" maxlength="120" value="${esc(e?.counterparty || "")}"></div>
      </div>
      <datalist id="fin-cats">${[...new Set((entries || []).map((x) => x.category).filter(Boolean))].map((c) => `<option value="${esc(c)}">`).join("")}</datalist>
      <div class="row"><label>${esc(t("Device (optional)"))}</label><select name="client_id"><option value="">— ${esc(t("none"))} —</option>
        ${clients.map((c) => `<option value="${esc(c.id)}" ${c.id === e?.client_id ? "selected" : ""}>${esc(c.hostname)}</option>`).join("")}</select></div>
      <div class="row"><label>${esc(t("Note"))}</label><textarea name="note" rows="2" maxlength="2000">${esc(e?.note || "")}</textarea></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px">
        <button type="button" class="btn" data-cancel>${esc(t("Cancel"))}</button>
        <button type="submit" class="btn btn-primary" data-save>${esc(isNew ? t("Add") : t("Save"))}</button></div>
    </form>`, { width: 560 });
    const f = m.el.querySelector("form");
    f.recurring.addEventListener("change", () => { m.el.querySelector("[data-recopts]").style.display = f.recurring.value === "none" ? "none" : ""; });
    f.wallet_id.addEventListener("change", () => { if (isNew) f.currency.value = ws.find((w) => w.id === f.wallet_id.value)?.currency || f.currency.value; });
    const vTitle = validateOnBlur(f.title, (v) => v.trim() ? "" : t("Please enter a title"));
    const parseAmt = (v) => Number(String(v).trim().replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    const vAmt = validateOnBlur(f.amount, (v) => (v.trim() !== "" && Number.isFinite(parseAmt(v)) && parseAmt(v) >= 0) ? "" : t("Please enter an amount, e.g. 12.50"));
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const ok = [vTitle(), vAmt()].every(Boolean);
      if (!ok) return;
      const payload = {
        wallet_id: f.wallet_id.value, kind: f.kind.value, amount: parseAmt(f.amount.value), currency: f.currency.value,
        title: f.title.value, category: f.category.value, counterparty: f.counterparty.value, date: f.date.value,
        client_id: f.client_id.value, recurring: f.recurring.value, next_due: f.next_due.value,
        remind_days: Number(f.remind_days.value) || 0, auto_book: f.auto_book.checked, active: f.active.checked, note: f.note.value,
      };
      const saved = await submitWith(m.el.querySelector("[data-save]"), m.el.querySelector("[data-ferr]"), () =>
        fq(isNew ? "/entries" : `/entries/${e.id}`, { method: isNew ? "POST" : "PUT", body: payload }));
      if (saved) { m.close(); if (payload.recurring !== "none" && tab === "book" && isNew) tab = "rec"; load(); }
    });
  }

  function walletDialog(w) {
    if (!data) return;
    const isNew = !w;
    const canOwner = data.manage || isNew;
    const m = uiModal(isNew ? t("New wallet") : t("Edit wallet"), `<form class="fin-form" novalidate>
      <div class="fin-err" data-ferr style="display:none"></div>
      ${w?.personal ? `<div style="font-size:12px;color:var(--subtext);margin-bottom:8px">${esc(t("Your personal wallet - only you (and finance managers) see it."))}</div>` : ""}
      <div class="row"><label>${esc(t("Name"))} *</label><input name="name" maxlength="80" value="${esc(w?.name || "")}" ${w?.personal ? "disabled" : ""} placeholder="${esc(t("e.g. IT department, Customer X"))}"></div>
      ${w?.personal ? "" : `<div class="grid">
        <div class="row"><label>${esc(t("Belongs to"))}</label><select name="owner_type" ${canOwner ? "" : "disabled"}>
          <option value="group" ${w?.owner_type !== "user" ? "selected" : ""}>👥 ${esc(t("Group (recommended)"))}</option>
          <option value="user" ${w?.owner_type === "user" ? "selected" : ""}>👤 ${esc(t("Only me"))}</option></select></div>
        <div class="row" data-grouprow><label>${esc(t("Group"))}</label><select name="owner_id" ${canOwner ? "" : "disabled"}>
          ${data.groups.length ? data.groups.map((g) => `<option value="${esc(g.id)}" ${g.id === w?.owner_id ? "selected" : ""}>${esc(g.name)}</option>`).join("")
            : `<option value="">${esc(t("No group available"))}</option>`}</select></div></div>`}
      <div class="row"><label>${esc(t("Default currency"))}</label><select name="currency">${data.currencies.map((c) => `<option ${c === (w?.currency || "EUR") ? "selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="row"><label>${esc(t("Note"))}</label><input name="note" maxlength="500" value="${esc(w?.note || "")}"></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px">
        ${!isNew && !w.personal ? `<button type="button" class="btn btn-danger" data-delw style="margin-right:auto">${esc(t("Delete"))}</button>` : ""}
        <button type="button" class="btn" data-cancel>${esc(t("Cancel"))}</button>
        <button type="submit" class="btn btn-primary" data-save>${esc(isNew ? t("Create") : t("Save"))}</button></div>
    </form>`, { width: 480 });
    const f = m.el.querySelector("form");
    const syncOwner = () => { const r = m.el.querySelector("[data-grouprow]"); if (r && f.owner_type) r.style.display = f.owner_type.value === "group" ? "" : "none"; };
    f.owner_type?.addEventListener("change", syncOwner); syncOwner();
    const vName = w?.personal ? () => true : validateOnBlur(f.name, (v) => v.trim() ? "" : t("Please enter a name"));
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!vName()) return;
      const payload = { name: w?.personal ? w.name : f.name.value, owner_type: f.owner_type?.value || "user",
        owner_id: f.owner_type?.value === "group" ? f.owner_id.value : (w?.owner_type === "user" ? w.owner_id : ""),
        currency: f.currency.value, note: f.note.value };
      const ok = await submitWith(m.el.querySelector("[data-save]"), m.el.querySelector("[data-ferr]"), async () => {
        const r = await fj(isNew ? "/wallets" : `/wallets/${w.id}`, { method: isNew ? "POST" : "PUT", body: payload });
        if (isNew) walletSel = r.id;
      });
      if (ok) { m.close(); load(); }
    });
    m.el.querySelector("[data-delw]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(t("Delete wallet “{name}” with all its bookings?", { name: w.name }), { danger: true, okText: t("Delete") }))) return;
      try { await fq(`/wallets/${w.id}`, { method: "DELETE" }); m.close(); walletSel = "all"; load(); }
      catch (err) { const b = m.el.querySelector("[data-ferr]"); b.textContent = "⚠ " + err.message; b.style.display = ""; }
    });
  }

  // ---------------------------------------------------------------- toolbar
  $("[data-newwallet]").addEventListener("click", () => walletDialog(null));
  $("[data-new]").addEventListener("click", () => entryDialog(null, tab === "rec" ? "monthly" : "none"));
  body.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; draw(); }));
  const perSel = $("[data-per]");
  perSel.addEventListener("change", () => {
    per = perSel.value;
    $("[data-custom]").style.display = per === "custom" ? "inline-flex" : "none";
    if (per !== "custom") { [from, to] = period(per); load(); }
  });
  for (const s of ["[data-from]", "[data-to]"]) $(s).addEventListener("change", () => { from = $("[data-from]").value; to = $("[data-to]").value; load(); });
  let st = null;
  $("[data-search]").addEventListener("input", (e) => { clearTimeout(st); st = setTimeout(() => { search = e.target.value; draw(); }, 150); });
  body.querySelectorAll("[data-exp]").forEach((b) => b.addEventListener("click", async () => {
    if (b.disabled) return;
    const label = b.textContent; b.style.width = b.offsetWidth + "px"; b.disabled = true; b.innerHTML = `<span class="fin-sp"></span>`;
    try {
      const r = await fq(`/export?fmt=${b.dataset.exp}&wallet=${encodeURIComponent(walletSel)}&date_from=${from}&date_to=${to}`);
      const blob = await r.blob();
      const name = /filename="([^"]+)"/.exec(r.headers.get("Content-Disposition") || "")?.[1] || `finance.${b.dataset.exp}`;
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (e) { window.notify?.(t("Export failed:") + " " + e.message, "error", 8000); }
    finally { b.disabled = false; b.textContent = label; b.style.width = ""; }
  }));

  draw();       // skeletons right away
  load();
}
