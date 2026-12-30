// index.js (module "finance") - reminders for due recurring bookings.
// Polls the own reminder list (only MY wallets) every 30 minutes and shows
// each due booking once per due date as a notification.
import { getToken } from "/js/app/api.js";

const SEEN = "rmm_finance_reminded";

async function check() {
  try {
    const r = await fetch("/api/finance/reminders", { headers: { Authorization: "Bearer " + (getToken() || "") } });
    if (!r.ok) return;
    const { items = [] } = await r.json();
    let seen = {};
    try { seen = JSON.parse(localStorage.getItem(SEEN) || "{}"); } catch { /* ignore */ }
    for (const it of items) {
      const key = `${it.id}:${it.next_due}`;
      if (seen[key]) continue;
      seen[key] = 1;
      const amt = (it.amount_cents / 100).toLocaleString(undefined, { style: "currency", currency: it.currency || "EUR" });
      window.notify?.(`💶 ${it.overdue ? "Overdue" : "Due"} ${it.next_due}: ${it.title} – ${amt} (${it.wallet})`,
        it.overdue ? "warn" : "info", 10000, { source: "finance" });
    }
    try { localStorage.setItem(SEEN, JSON.stringify(seen)); } catch { /* ignore */ }
  } catch { /* offline - next round */ }
}

export function init() {
  setTimeout(check, 8000);
  setInterval(check, 30 * 60 * 1000);
}
