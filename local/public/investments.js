// Investments page (Phase 17 / T55) — simplified mid-plan after user feedback:
// NOT a holdings/securities tracker. A running record of each investment
// account's balance over time (same `accountLedger`/`accountBalance` engine
// every other balance figure in this app uses, just sampled monthly instead
// of once), plus an outbound link to wherever the account is actually
// managed. `accounts.data.institution`/`data.link` are the free-form-JSON
// fields this task adds to the existing pattern (card metadata uses the same
// `data` column) — both optional; absent just omits that bit of UI. Read-only,
// same as Accounts (T51): no holdings entry, no backtest.

import { mountPersonScope } from "./person-scope.js";
import { accountLedger, accountBalance } from "/shared/metrics.js";

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.json();
}

const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let people = [], accounts = [], txnsByAccount = {};

/** Month-by-month running balance, carrying the last-known balance forward
 * through months with no activity — reuses `accountLedger`'s own
 * running-balance figures, just sampled at month boundaries. */
function monthlySeries(account) {
  const ledger = accountLedger(txnsByAccount[account.id] || [], account);
  const byMonth = new Map();
  for (const t of ledger) byMonth.set(String(t.txn_date).slice(0, 7), t.running_balance);
  const thisMonth = new Date().toISOString().slice(0, 7);
  if (!byMonth.size) return [{ month: thisMonth, amount: Number(account.opening_balance) || 0 }];

  const firstMonth = [...byMonth.keys()].sort()[0];
  let [y, m] = firstMonth.split("-").map(Number);
  let last = Number(account.opening_balance) || 0;
  const series = [];
  while (true) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (byMonth.has(key)) last = byMonth.get(key);
    series.push({ month: key, amount: last });
    if (key >= thisMonth) break;
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return series;
}

function sparkline(series) {
  const vals = series.map((s) => s.amount);
  const min = Math.min(...vals), max = Math.max(...vals);
  const range = max - min || 1;
  const W = 280, H = 60, pad = 4;
  const x = (i) => pad + (W - 2 * pad) * (series.length === 1 ? 0.5 : i / (series.length - 1));
  const y = (v) => H - pad - (H - 2 * pad) * ((v - min) / range);
  const points = series.map((s, i) => `${x(i).toFixed(1)},${y(s.amount).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="60"><polyline class="ln" points="${points}"/></svg>`;
}

function render(mine) {
  const root = document.querySelector("#invRoot");
  const visible = accounts.filter((a) => mine(a.owner));
  if (!visible.length) { root.innerHTML = `<p class="muted">No investment accounts for this view.</p>`; return; }

  const total = visible.reduce((sum, a) => sum + accountBalance(txnsByAccount[a.id] || [], a), 0);

  const cardsHTML = visible.map((a) => {
    const bal = accountBalance(txnsByAccount[a.id] || [], a);
    const institution = a.data?.institution;
    const link = a.data?.link;
    const linkHTML = link
      ? `<a class="btn ghost sm" href="${esc(link)}" target="_blank" rel="noopener">Open in ${esc(institution || "account")} ↗</a>`
      : "";
    return `<div class="inv-card">
      <div class="ih"><span class="t">${esc(a.name)}</span>${institution ? `<span class="inst">${esc(institution)}</span>` : ""}</div>
      <div class="own">${esc(a.owner)}</div>
      <div class="bal${bal < 0 ? " neg" : ""}">${fmt(bal)}</div>
      ${sparkline(monthlySeries(a))}
      ${linkHTML}
    </div>`;
  }).join("");

  root.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div class="summary-total${total < 0 ? " neg" : ""}">${fmt(total)} <span class="muted" style="font-weight:400;font-size:12px">total, selected person + shared</span></div>
    </div>
    <div class="inv-grid">${cardsHTML}</div>`;
}

async function load() {
  const root = document.querySelector("#invRoot");
  try {
    const [pRes, aRes] = await Promise.all([api("/api/people"), api("/api/accounts?type=investment")]);
    people = pRes.people; accounts = aRes.accounts;
    txnsByAccount = {};
    await Promise.all(accounts.map(async (a) => {
      const { transactions } = await api(`/api/transactions?account_id=${encodeURIComponent(a.id)}`);
      txnsByAccount[a.id] = transactions;
    }));
    const scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: () => render(scope.mine) });
    render(scope.mine);
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

load();
