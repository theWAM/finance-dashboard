// Shared dashboard renderer (Phase 17 / T58) — a CSS grid of independent,
// read-only widget cards, each condensing a prior Phase-17 page's own engine
// down to a glance: Budget (shared/csp.js, this calendar month), Spending
// (the existing monthly-spend chart), Net worth (a summed balance sparkline),
// Transactions (latest few, across every scoped account), Recurring
// (shared/recurring.js's detector), Goals (shared/drift.js's savings pass),
// Investments (balance totals) and Sync status (one pill per category,
// replacing the old per-metric drift table — the detailed breakdown now lives
// on Goals/Plan, where each of those numbers is also editable). Used by both
// the local app (dashboard.js) and the published view (docs/index.html), so
// both show identical numbers — this file stays pure DOM-string rendering,
// no editing affordance (that moved to Goals' "Allocate funds", T54).
//
// Three deliberate departures from the approved monarch-mock.html layout,
// each because the real spec (TASKS.md's T58 entry) asked for something more
// modest than the static mock sketched:
//   - No "Credit score" widget. There is no task or data model for a
//     manually-typed credit score anywhere in this phase; the mock's widget
//     was aspirational, not backed by anything to render.
//   - "Spending" reuses the existing 12-month monthlySpend chart (drawSpendChart,
//     below) rather than the mock's hand-drawn this-month-vs-last-month
//     sparkline — T58 says "existing monthlySpend chart, already in
//     dashboard-render.js", not a new day-by-day comparison engine.
//   - No card-debt "entered vs. computed" reconciliation row (the old
//     cardDebtSection). It doesn't map onto any of T58's eight named widgets,
//     and a mismatch there is exactly the kind of detail Sync status's "Full
//     detail →" link now sends you to Plan to resolve, not something a glance
//     view needs to surface on its own.

import { summary, monthlySpend, accountBalance, accountLedger } from "./metrics.js";
import { cashRows } from "./cards.js";
import { computeDrift, overallStatus, cardPayoffDrift, loanPayoffDrift } from "./drift.js";
import { computeCsp } from "./csp.js";
import { detectRecurring, nextOccurrence } from "./recurring.js";
import { monthPresetWindow } from "./timeframe.js";

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const fmt2 = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const STATUS = { good: { label: "On track", icon: "✓", color: "var(--pos)" }, warn: { label: "Watch", icon: "!", color: "var(--warn)" }, bad: { label: "Off track", icon: "✕", color: "var(--neg)" } };
const MON_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Fallback only — a plan's own `spend_flag` (shared/csp.js) wins once one is
// set, on csp.html's "Plan settings" panel. This is just what an as-yet-unset
// plan (or a household with no Spending Plan at all) flags against.
const DEFAULT_SPEND_LIMIT = 600;

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const monthLabel = (iso) => { const [y, m] = String(iso).slice(0, 7).split("-").map(Number); return `${MON_FULL[m - 1]} ${y}`; };
const addDaysISO = (iso, n) => new Date(new Date(iso + "T00:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);

// A simple, decorative-only category → emoji lookup for the Transactions and
// Recurring widgets. Unmatched falls through to a generic glyph — nothing
// here is stored or computed from, so a miss is cosmetic, not a bug.
const CATEGORY_ICON = {
  Groceries: "🛒", Shopping: "🛍️", "Dining Out": "🍽️", "Credit Card Payment": "💳",
  "Loan Payment": "🏦", Transfer: "🔁", Savings: "🏦", Investments: "📈",
  Housing: "🏠", Rent: "🏠", Mortgage: "🏠", Utilities: "💡", Insurance: "🛡️",
  Subscriptions: "📺", Gas: "⛽", Travel: "✈️", Health: "💊", Entertainment: "🎬",
};

function ensureStyles() {
  if (document.getElementById("dash-style")) return;
  const s = document.createElement("style");
  s.id = "dash-style";
  s.textContent = `
  .dash { max-width: 1180px; }
  .pos { color: var(--pos); } .neg { color: var(--neg); } .sm { font-size: 12px; }
  .widgets { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .widgets .card.span2 { grid-column: span 2; }
  @media (max-width: 760px) { .widgets .card.span2 { grid-column: span 1; } }
  .dash .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; }
  .dash .card h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 0 0 12px; display: flex; align-items: center; gap: 8px; }
  .dash .card h2 .sp { flex: 1; }
  .dash .card h2 a { font-weight: 600; text-decoration: none; color: var(--accent); font-size: 11px; text-transform: none; letter-spacing: 0; }
  .bar-row { display: flex; justify-content: space-between; font-size: 12px; margin: 4px 0 8px; }
  .bar-track { height: 8px; border-radius: 999px; background: var(--panel-2); border: 1px solid var(--line); overflow: hidden; }
  .bar-track > i { display: block; height: 100%; background: var(--accent); }
  .bar-track > i.pos { background: var(--pos); }
  .summary-total { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .summary-total.neg { color: var(--neg); }
  .spark { display: block; margin-top: 8px; }
  .spark .ln { fill: none; stroke: var(--chart-line); stroke-width: 2; }
  .list-row { display: flex; align-items: center; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--line); font-size: 13px; }
  .list-row:last-child { border-bottom: none; }
  .list-row .ico { width: 28px; height: 28px; border-radius: 50%; background: var(--panel-2); display: grid; place-items: center; font-size: 13px; flex: 0 0 auto; }
  .list-row .mid { flex: 1; min-width: 0; }
  .list-row .mid .t { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .list-row .mid .s { color: var(--muted); font-size: 11px; }
  .list-row .amt { font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
  .goal-mini { margin-bottom: 10px; } .goal-mini:last-child { margin-bottom: 0; }
  .goal-mini .gh { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
  .axis-label { fill: var(--muted); font-size: 10px; }
  .spend-dot { cursor: default; } .spend-dot:hover { r: 6; }`;
  document.head.appendChild(s);
}

/**
 * @param {object} opts
 * @param {Array} opts.accounts
 * @param {Array} opts.transactions
 * @param {Array} opts.planTargets
 * @param {Array} [opts.people]        for the Budget widget's per-plan name
 * @param {string} [opts.asOf]
 * @param {string} [opts.currentUser]  when set, scope every widget to this person (+ shared)
 */
export function renderDashboard(root, { accounts = [], transactions = [], planTargets = [], people = [], asOf, currentUser = "" } = {}) {
  ensureStyles();
  asOf = asOf || new Date().toISOString().slice(0, 10);

  const mine = (owner) => !currentUser || owner === currentUser || owner === "shared";
  const minePlan = (pt) => { const ow = resolveOwners(pt.data && pt.data.owners, pt.owner, people); return !currentUser || ow.length === 0 || ow.includes(currentUser); };
  const myPlan = planTargets.filter(minePlan);
  const myAccounts = accounts.filter((a) => mine(a.owner));
  const myAccountIds = new Set(myAccounts.map((a) => a.id));
  const myTxns = transactions.filter((t) => myAccountIds.has(t.account_id));
  const myCashTxns = cashRows(myTxns, myAccounts);

  // Drift matches by ledger source, so this runs over the full ledger (a
  // shared goal may be funded by either person) but only for in-scope plans.
  const drift = computeDrift(transactions, myPlan, { asOf });
  const cardDrift = cardPayoffDrift(transactions, accounts, planTargets, { owner: currentUser, asOf });
  const loanDrift = loanPayoffDrift(transactions, accounts, planTargets, { owner: currentUser, asOf });
  // Same absorption rule Goals' Pay down tab uses (T54): a real card/loan whose
  // aliases match a hand-entered debt_payoff target replaces that target's row
  // rather than showing the same debt twice.
  const absorbedIds = new Set([...cardDrift, ...loanDrift].map((r) => r.matchedPlanId).filter(Boolean));
  const debts = [...cardDrift, ...loanDrift, ...drift.filter((d) => d.kind === "debt_payoff" && !absorbedIds.has(d.id))];
  const savingsRows = drift.filter((d) => d.kind === "savings_goal");
  const investRows = drift.filter((d) => d.kind === "investment_cadence");

  const win = monthPresetWindow("thismonth", { today: asOf });
  const cspPlans = cspPlansInScope(planTargets, { accounts, transactions, people, asOf, currentUser, win });

  // Each in-scope plan contributes its own flag (or the fallback, if it
  // hasn't set one) — summed, so "Everyone" flags the combined household
  // total against the combined household line, same as every other combined
  // figure on this view.
  const spendLimit = cspPlans.length
    ? round2(cspPlans.reduce((s, p) => s + (p.spendFlag ?? DEFAULT_SPEND_LIMIT), 0))
    : DEFAULT_SPEND_LIMIT;

  root.className = "dash";
  root.innerHTML = `<div class="widgets">
    ${budgetWidgetHTML(cspPlans, accounts, transactions, win)}
    ${spendingWidgetHTML()}
    ${netWorthWidgetHTML(myAccounts, myTxns, asOf)}
    ${transactionsWidgetHTML(myTxns, myAccounts)}
    ${recurringWidgetHTML(myAccounts, myTxns, asOf)}
    ${goalsWidgetHTML(savingsRows)}
    ${investmentsWidgetHTML(myAccounts, myTxns)}
    ${syncStatusWidgetHTML(debts, savingsRows, investRows)}
  </div>`;

  const spend = monthlySpend(myCashTxns).filter((m) => m.month <= asOf.slice(0, 7));
  drawSpendChart(root.querySelector("#dashSpend"), spend.slice(-12), spendLimit);
}

const widgetCard = (titleHTML, bodyHTML, { span2 = false } = {}) =>
  `<div class="card${span2 ? " span2" : ""}"><h2>${titleHTML}</h2>${bodyHTML}</div>`;

// Resolve a plan's owners to a list of person ids. Prefer the multi-owner
// array (data.owners); fall back to the legacy single owner string.
function resolveOwners(ownersArray, ownerStr, people) {
  const ids = new Set(people.map((p) => p.id));
  if (Array.isArray(ownersArray) && ownersArray.length) return ownersArray.filter((id) => ids.has(id));
  if (ownerStr === "shared") return people.map((p) => p.id);
  if (ownerStr && ids.has(ownerStr)) return [ownerStr];
  return [];
}

// --- Budget (shared/csp.js, this calendar month) ----------------------------

/**
 * Deliberately additive: no `csp_plan` in scope, or anything going wrong in
 * the engine, renders the empty string and leaves the rest of the grid intact.
 */
function cspPlansInScope(planTargets, { accounts, transactions, people, asOf, currentUser, win }) {
  try {
    const plans = planTargets.filter(
      (pt) => pt.kind === "csp_plan" && !pt.deleted_at &&
        (!currentUser || pt.owner === currentUser || pt.owner === "shared"),
    );
    if (!plans.length) return [];
    const { plans: computed } = computeCsp({
      transactions, accounts, people,
      cspPlans: plans,
      cspItems: planTargets.filter((pt) => pt.kind === "csp_item"),
      window: win, asOf,
    });
    return computed;
  } catch {
    return [];
  }
}

/**
 * Income vs. planned take-home, expenses (to date) vs. planned — the two bars
 * the mock shows, one block per plan in scope (almost always one; "Everyone"
 * can show more than one household member's plan at once). `computeCsp`
 * itself only tracks the outflow side, so actual income is summed here the
 * same way `buildPlan` scoped its own accounts: exactly `a.owner === plan.owner`,
 * cash only (a card's payment inflow is not income).
 */
function budgetWidgetHTML(plans, accounts, transactions, win) {
  if (!plans.length) return "";
  const blocks = plans.map((p) => {
    const planAccounts = accounts.filter((a) => a.owner === p.owner);
    const acctIds = new Set(planAccounts.map((a) => a.id));
    const cash = cashRows(transactions.filter((t) => acctIds.has(t.account_id)), planAccounts);
    const incomeActual = summary(cash, { from: win.from, to: win.to }).income;
    const incomePlanned = p.takeHome;
    const expenseActual = p.toDate;
    const expensePlanned = p.targetMonthly;
    const incFrac = incomePlanned ? Math.max(0, Math.min(1, incomeActual / incomePlanned)) : 0;
    const expFrac = expensePlanned ? Math.max(0, Math.min(1, expenseActual / expensePlanned)) : 0;
    const who = plans.length > 1 ? `<div class="sm" style="color:var(--muted);margin-bottom:6px">${esc(p.personName || p.name)}</div>` : "";
    return `${who}
      <div class="bar-row"><span>Income</span><span>${fmt2(incomeActual)} of ${fmt2(incomePlanned)} planned</span></div>
      <div class="bar-track"><i class="pos" style="width:${(incFrac * 100).toFixed(1)}%"></i></div>
      <div class="bar-row" style="margin-top:12px"><span>Expenses</span><span>${fmt2(expenseActual)} of ${fmt2(expensePlanned)} planned</span></div>
      <div class="bar-track"><i style="width:${(expFrac * 100).toFixed(1)}%"></i></div>`;
  }).join(`<div style="height:1px;background:var(--line);margin:14px 0"></div>`);
  return widgetCard(`Budget — ${esc(monthLabel(win.from))}<span class="sp"></span><a href="csp.html">Spending Plan →</a>`, blocks);
}

// --- Spending (existing 12-month chart) -------------------------------------

const spendingWidgetHTML = () =>
  widgetCard(`Monthly spending<span class="sp"></span><a href="./">Ledger →</a>`,
    `<svg id="dashSpend" width="100%" height="210" role="img" aria-label="Monthly spending"></svg>`, { span2: true });

function drawSpendChart(svg, data, limit = DEFAULT_SPEND_LIMIT) {
  if (!svg || !data.length) return;
  const W = svg.clientWidth || 800, H = 210, padB = 26, padL = 48, padT = 14, padR = 10;
  const plotW = Math.max(1, W - padL - padR), plotH = H - padB - padT;
  const domainMax = Math.max(limit * 1.15, ...data.map((d) => d.amount));
  const x = (i) => padL + (data.length === 1 ? plotW / 2 : (plotW * i) / (data.length - 1));
  const y = (v) => padT + plotH * (1 - v / domainMax);
  const pts = data.map((d, i) => ({ x: x(i), y: y(d.amount), d }));
  const base = y(0), limitY = y(limit);
  const linePath = pts.map((p, i) => `${i ? "L" : "M"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath = `M ${pts[0].x.toFixed(1)} ${base.toFixed(1)} ` + pts.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ") + ` L ${pts[pts.length - 1].x.toFixed(1)} ${base.toFixed(1)} Z`;
  const cid = "spclip" + Math.random().toString(36).slice(2, 8);
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const dots = pts.map((p) => {
    const over = p.d.amount > limit;
    return `<circle class="spend-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${over ? 5 : 3.5}" fill="${over ? "var(--neg)" : "var(--chart-line)"}" stroke="var(--panel)" stroke-width="1.5"><title>${p.d.month}: ${fmt2(p.d.amount)}${over ? ` · over ${fmt(limit)}` : ""}</title></circle>`;
  }).join("");
  const labels = pts.map((p, i) => {
    const [yr, mm] = p.d.month.split("-").map(Number);
    const txt = (mm === 1 || i === 0) ? `${MON[mm - 1]} ’${String(yr).slice(2)}` : MON[mm - 1];
    return `<text class="axis-label" x="${p.x.toFixed(1)}" y="${H - 8}" text-anchor="middle">${txt}</text>`;
  }).join("");

  svg.innerHTML = `
    <defs><clipPath id="${cid}"><rect x="${padL}" y="${padT}" width="${(W - padR - padL).toFixed(1)}" height="${Math.max(0, limitY - padT).toFixed(1)}"/></clipPath></defs>
    <line x1="${padL}" x2="${W - padR}" y1="${y(domainMax).toFixed(1)}" y2="${y(domainMax).toFixed(1)}" stroke="var(--line)"/>
    <text class="axis-label" x="4" y="${(y(domainMax) + 4).toFixed(1)}">${fmt(domainMax)}</text>
    <path d="${areaPath}" fill="var(--chart-line)" fill-opacity="0.15"/>
    <path d="${areaPath}" fill="var(--neg)" fill-opacity="0.22" clip-path="url(#${cid})"/>
    <line x1="${padL}" x2="${W - padR}" y1="${limitY.toFixed(1)}" y2="${limitY.toFixed(1)}" stroke="var(--neg)" stroke-dasharray="4 3" stroke-opacity="0.8"/>
    <text class="axis-label" x="4" y="${(limitY + 4).toFixed(1)}" style="fill:var(--neg)">${fmt(limit)}</text>
    <path d="${linePath}" fill="none" stroke="var(--chart-line)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    ${dots}${labels}`;
}

// --- Net worth (summed balance sparkline) -----------------------------------

/**
 * Month-by-month total balance across every scoped account, carrying each
 * account's last-known balance forward through months with no activity —
 * the same per-account technique investments.js's `monthlySeries` uses,
 * summed. Reuses the whole-ledger `accountBalance`/`accountLedger` engine
 * every other balance figure in this app runs on; a loan's mirrored future
 * payments make its *own* balance read low ahead of schedule, the same
 * pre-existing gap Accounts (T51) has and T58 doesn't fix here either.
 */
function netWorthSeries(accounts, transactions, asOfMonth) {
  if (!accounts.length) return [];
  const perAccount = accounts.map((a) => {
    const ledger = accountLedger(transactions.filter((t) => t.account_id === a.id), a);
    const byMonth = new Map();
    for (const t of ledger) byMonth.set(String(t.txn_date).slice(0, 7), t.running_balance);
    return { opening: Number(a.opening_balance) || 0, byMonth, firstMonth: ledger.length ? String(ledger[0].txn_date).slice(0, 7) : asOfMonth };
  });
  const startMonth = perAccount.reduce((min, a) => (a.firstMonth < min ? a.firstMonth : min), asOfMonth);
  let [y, m] = startMonth.split("-").map(Number);
  const last = perAccount.map((a) => a.opening);
  const series = [];
  while (true) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    let total = 0;
    perAccount.forEach((a, i) => { if (a.byMonth.has(key)) last[i] = a.byMonth.get(key); total += last[i]; });
    series.push({ month: key, amount: round2(total) });
    if (key >= asOfMonth) break;
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return series;
}

function sparklineSVG(series) {
  if (series.length < 2) return "";
  const vals = series.map((s) => s.amount);
  const min = Math.min(...vals), max = Math.max(...vals);
  const range = max - min || 1;
  const W = 260, H = 60, pad = 4;
  const x = (i) => pad + (W - 2 * pad) * (i / (series.length - 1));
  const y = (v) => H - pad - (H - 2 * pad) * ((v - min) / range);
  const points = series.map((s, i) => `${x(i).toFixed(1)},${y(s.amount).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="100%" height="${H}"><polyline class="ln" points="${points}"/></svg>`;
}

function netWorthWidgetHTML(accounts, transactions, asOf) {
  if (!accounts.length) return "";
  // The headline figure is the SAME "existing total" every other page already
  // reports (Accounts/Investments/Forecasting): plain accountBalance() over
  // the whole ledger, with the known pre-existing gap that carries (a loan
  // whose mirrored future payments reach maturity reads low ahead of
  // schedule — T51's line, not fixed here). The trend's interior points walk
  // month-by-month off each account's own ledger; its endpoint is pinned to
  // the same headline total so the two numbers on this card never disagree.
  const total = round2(accounts.reduce((s, a) => s + accountBalance(transactions.filter((t) => t.account_id === a.id), a), 0));
  const series = netWorthSeries(accounts, transactions, asOf.slice(0, 7));
  if (!series.length) return "";
  series[series.length - 1].amount = total;
  const prior = series.length > 1 ? series[series.length - 2].amount : total;
  const delta = round2(total - prior);
  const pctDelta = prior ? round2((delta / Math.abs(prior)) * 100) : 0;
  const cls = delta > 0 ? "pos" : delta < 0 ? "neg" : "";
  const arrow = delta > 0 ? "↗" : delta < 0 ? "↘" : "→";
  return widgetCard("Net worth",
    `<div class="summary-total${total < 0 ? " neg" : ""}">${fmt2(total)}</div>
     <div class="${cls} sm">${arrow} ${fmt(Math.abs(delta))} (${Math.abs(pctDelta)}%) this month</div>
     ${sparklineSVG(series.slice(-12))}`);
}

// --- Transactions (latest few, across every scoped account) -----------------

function transactionsWidgetHTML(transactions, accounts, N = 4) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rows = transactions
    .slice()
    .sort((a, b) => (a.txn_date < b.txn_date ? 1 : a.txn_date > b.txn_date ? -1 : (b.created_at || "").localeCompare(a.created_at || "")))
    .slice(0, N);
  if (!rows.length) return "";
  const rowsHTML = rows.map((t) => {
    const dep = Number(t.deposit) || 0, wd = Number(t.withdrawal) || 0;
    const acct = byId.get(t.account_id);
    const amtHTML = dep > 0 ? `<span class="amt pos">+${fmt2(dep)}</span>` : `<span class="amt">${fmt2(wd)}</span>`;
    return `<div class="list-row"><span class="ico">${CATEGORY_ICON[t.description] || "💸"}</span><span class="mid"><span class="t">${esc(t.source || t.description || "Transaction")}</span><span class="s">${esc(t.description || "")}${acct ? " · " + esc(acct.name) : ""}</span></span>${amtHTML}</div>`;
  }).join("");
  return widgetCard(`Transactions<span class="sp"></span><a href="./" title="Opens the Ledger">All →</a>`, rowsHTML);
}

// --- Recurring (shared/recurring.js's detector) ------------------------------

function recurringWidgetHTML(accounts, transactions, asOf, N = 3) {
  const items = [];
  for (const a of accounts) {
    const hits = detectRecurring(transactions.filter((t) => t.account_id === a.id), { months: 3, tolerance: 0.15 }).filter((h) => h.confidence >= 0.6);
    for (const h of hits) items.push({ ...h, nextDue: nextOccurrence(h.lastSeen, h.cadence) });
  }
  if (!items.length) return "";
  items.sort((a, b) => (a.nextDue || "") < (b.nextDue || "") ? -1 : 1);
  const horizon = addDaysISO(asOf, 30);
  const inHorizon = items.filter((it) => !it.nextDue || it.nextDue <= horizon);
  const shown = inHorizon.slice(0, N);
  const more = inHorizon.length - shown.length;
  const rowsHTML = shown.map((it) => {
    const overdue = it.nextDue && it.nextDue < asOf;
    const tag = overdue ? ` <span class="sm" style="color:var(--neg)">overdue</span>` : "";
    return `<div class="list-row"><span class="ico">${CATEGORY_ICON[it.label] || "🔁"}</span><span class="mid"><span class="t">${esc(it.label)}</span><span class="s">${esc(it.cadence)} · ${esc(it.nextDue || "—")}${tag}</span></span><span class="amt">${fmt2(it.typicalAmount)}</span></div>`;
  }).join("");
  const moreHTML = more > 0 ? `<div class="sm" style="color:var(--muted);margin-top:6px">+${more} more in the next 30 days</div>` : "";
  return widgetCard(`Recurring<span class="sp"></span><a href="recurring.html">All →</a>`, rowsHTML + moreHTML);
}

// --- Goals (shared/drift.js's savings pass) ----------------------------------

function goalsWidgetHTML(savingsRows, N = 3) {
  if (!savingsRows.length) return "";
  const shown = savingsRows.slice().sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9)).slice(0, N);
  const rows = shown.map((r) => {
    const target = Number(r.planValue) || 0;
    const saved = Number(r.savedToDate ?? r.actualValue) || 0;
    const frac = target ? Math.min(1, saved / target) : 0;
    const sharedTag = r.owner === "shared" ? ` <span class="sm" style="color:var(--muted)">shared</span>` : "";
    return `<div class="goal-mini"><div class="gh"><span>${esc(r.name)}${sharedTag}</span><span style="color:var(--muted)">${fmt(saved)} / ${target ? fmt(target) : "—"}</span></div><div class="bar-track"><i class="pos" style="width:${(frac * 100).toFixed(1)}%"></i></div></div>`;
  }).join("");
  return widgetCard(`Goals<span class="sp"></span><a href="goals.html">All →</a>`, rows);
}

// --- Investments (balance totals) --------------------------------------------

function investmentsWidgetHTML(accounts, transactions, N = 3) {
  const invAccounts = accounts.filter((a) => a.type === "investment");
  if (!invAccounts.length) return "";
  const balances = invAccounts
    .map((a) => ({ a, bal: accountBalance(transactions.filter((t) => t.account_id === a.id), a) }))
    .sort((x, y) => y.bal - x.bal);
  const total = round2(balances.reduce((s, x) => s + x.bal, 0));
  const rowsHTML = balances.slice(0, N).map(({ a, bal }) =>
    `<div class="list-row"><span class="mid"><span class="t">${esc(a.name)}</span></span><span class="amt">${fmt2(bal)}</span></div>`
  ).join("");
  return widgetCard(`Investments<span class="sp"></span><a href="investments.html">All →</a>`,
    `<div class="summary-total" style="font-size:20px">${fmt2(total)}</div>${rowsHTML}`);
}

// --- Sync status (one pill per category) -------------------------------------

/**
 * Collapses what used to be three full per-metric drift tables into one pill
 * per category — the detailed breakdown now lives on Goals (savings/debt) and
 * Investments/Plan, each already showing its own numbers (and, for goals and
 * debts, an editor). This widget answers one question only: does anything in
 * each category need a look.
 */
function syncStatusWidgetHTML(debts, savingsRows, investRows) {
  const cats = [
    { label: "Debt payoff", rows: debts },
    { label: "Savings goals", rows: savingsRows },
    { label: "Investments", rows: investRows },
  ].filter((c) => c.rows.length);
  if (!cats.length) return "";
  const rows = cats.map((c) => {
    const status = overallStatus(c.rows);
    const s = STATUS[status];
    const bg = status === "good" ? "var(--banner-ok-bg)" : status === "warn" ? "var(--banner-warn-bg)" : "color-mix(in srgb, var(--neg) 16%, transparent)";
    const offCount = c.rows.filter((r) => r.status !== "good").length;
    const sub = status === "good" ? "on track" : `watching — ${offCount} item${offCount === 1 ? "" : "s"}`;
    return `<div class="list-row"><span class="ico" style="background:${bg}">${s.icon}</span><span class="mid"><span class="t">${c.label}</span><span class="s">${sub}</span></span></div>`;
  }).join("");
  return widgetCard(`Sync status<span class="sp"></span><a href="plan.html">Full detail →</a>`, rows);
}
