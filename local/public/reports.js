// Reports page (Phase 17 / T53). Mounts person-scope.js (per-person default,
// "Everyone" an explicit opt-in) and timeframe-ui.js (day granularity, same
// picker as the Ledger, defaulting to "All time" rather than the Ledger's
// "3 paychecks" — a report is usually read over a longer window than a pay
// cycle). Three sub-views via view-switch.js (Cash flow / Spending / Income),
// all computed from T50's shared/metrics.js breakdowns over the current
// person's (+ shared) transactions.
//
// Cash flow renders as proportional bars (.sankey-row/.flowbar), not SVG
// ribbons — matching the already-approved mock (local/public/monarch-mock.html)
// pixel-for-pixel rather than the plan's earlier "inline-SVG Sankey" wording,
// since T48 resolved that later pages build against the approved mock's
// actual layout. Its middle stage is "Spending vs. Net income (saved)" rather
// than the mock's Fixed-Costs/Guilt-Free-Spending split: this ledger's
// categories are flat (no "group" concept), so `incomeVsExpense()` returns a
// three-column flow (income sources → net income → spend categories) by
// design (T50) — inventing a bucket layer here would be a second, unverified
// grouping this app's data doesn't actually have.
//
// The Income tab and Cash flow's "Income" stage both filter
// `incomeVsExpense().income` through `realIncome()` below, which drops
// `NON_SPEND`-categorized deposits (the mirror side of a credit-card/loan
// payment or a plain transfer, landing back on one of this household's own
// accounts) — see that function's own comment for why "Credit Card Payment:
// $80k" showing up as "income" is a real bug, not a quirk of the data.

import { mountPersonScope } from "./person-scope.js";
import { mountTimeframe } from "./timeframe-ui.js";
import { mountViewSwitch } from "./view-switch.js";
import { incomeVsExpense, NON_SPEND } from "/shared/metrics.js";
import { presetLabel as presetLabelOf } from "/shared/timeframe.js";

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.json();
}

const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const pct1 = (n) => `${(Number(n) || 0).toFixed(1)}%`;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Same category → color identity as paycheck.js's card donut, so a category
// reads as the same color everywhere in the app. Unmapped categories fold
// into the gray catch-all rather than getting an arbitrary color.
const CAT_COLORS = {
  "Housing": "var(--cat-housing)", "Bill": "var(--cat-bill)", "Savings": "var(--cat-savings)",
  "Investments": "var(--cat-investments)", "Credit Card Payment": "var(--cat-card)",
  "Loan Payment": "var(--cat-loan)", "Food": "var(--cat-food)", "Fun": "var(--cat-fun)",
  "Groceries": "var(--cat-groceries)", "Transportation": "var(--cat-transport)", "Misc": "var(--cat-misc)",
  "Interest": "var(--cat-interest)",
};
const OTHER_COLOR = "var(--cat-other)";
const colorFor = (cat) => CAT_COLORS[cat] || OTHER_COLOR;
const NS = "http://www.w3.org/2000/svg";

const VIEWS = [
  { key: "cashflow", label: "Cash flow" },
  { key: "spending", label: "Spending" },
  { key: "income", label: "Income" },
];

let people = [], transactions = [];
let scope = null;
const state = { win: { from: "", to: "", preset: "all" }, view: initialView() };

function initialView() {
  const fromUrl = new URL(location.href).searchParams.get("view");
  const stored = localStorage.getItem("reportsView");
  const v = fromUrl || stored || "cashflow";
  return VIEWS.some((x) => x.key === v) ? v : "cashflow";
}

function viewHref(key) {
  const url = new URL(location.href);
  url.searchParams.set("view", key);
  return url.pathname + "?" + url.searchParams.toString();
}

function renderSwitch() {
  mountViewSwitch(document.querySelector("#viewSwitch"), {
    active: state.view,
    views: VIEWS.map((v) => ({ key: v.key, href: viewHref(v.key), label: v.label })),
  });
}
document.querySelector("#viewSwitch").addEventListener("click", (e) => {
  const a = e.target.closest("a"); if (!a) return;
  e.preventDefault();
  const v = new URL(a.href, location.href).searchParams.get("view");
  if (!v || v === state.view) return;
  state.view = v;
  localStorage.setItem("reportsView", v);
  history.replaceState(null, "", viewHref(v));
  render();
});

function render() {
  if (!scope) return; // not loaded yet
  renderSwitch();
  const root = document.querySelector("#repRoot");

  const rows = transactions.filter((t) => scope.mine(t.owner));
  const data = incomeVsExpense(rows, { from: state.win.from, to: state.win.to });

  if (state.view === "spending") root.innerHTML = spendingHTML(data);
  else if (state.view === "income") root.innerHTML = incomeHTML(data);
  else root.innerHTML = cashflowHTML(data);

  if (state.view === "spending") drawDonut(root, data.expense, "spend");
  else if (state.view === "income") drawDonut(root, realIncome(data).list, "income");
}

// `incomeVsExpense().income` deliberately sums EVERY deposit, including the
// mirror-side of a credit-card/loan payment or a plain transfer landing back
// on another of this household's own accounts (T50) — real on the ledger, but
// not income. Reports is the one surface that calls this total "income" and
// shows it next to real spending, so it reuses the same `NON_SPEND` identity
// the spend side is already excluded by (shared/metrics.js) rather than
// quietly reporting a number inflated by the household's own internal
// transfers — a household that pays a credit card with a $2,000 transfer
// would otherwise see $2,000 of phantom "income" purely from paying itself.
function realIncome(data) {
  const list = data.income.filter((d) => !NON_SPEND.has(d.category));
  const total = round2(list.reduce((s, d) => s + d.amount, 0));
  return { list: list.map((d) => ({ ...d, pct: total ? round2((d.amount / total) * 100) : 0 })), total };
}
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// --- Cash flow: proportional bars, three stages ----------------------------

function flowRow(label, amount, stageTotal, { positive = false } = {}) {
  const pct = stageTotal ? Math.max(0, Math.min(100, (amount / stageTotal) * 100)) : 0;
  return `<div class="sankey-row">
    <span>${esc(label)}</span>
    <div class="flowbar"><i${positive ? ' class="pos"' : ""} style="width:${pct.toFixed(1)}%"></i></div>
    <span class="amt${positive ? " pos" : ""}">${fmt(amount)}</span>
  </div>`;
}

function cashflowHTML(data) {
  const { totals, expense } = data;
  const { list: income, total: incomeTotal } = realIncome(data);
  const net = incomeTotal - totals.spend;
  const netRate = incomeTotal ? (net / incomeTotal) * 100 : 0;
  // spend/saved/invested/debtPaid are the four mutually-exclusive outflow
  // buckets `summary()` already computes (T50) — reused as-is rather than
  // re-deriving a second "where did net income go" split that could drift
  // from the figures the rest of the app shows for the same window.
  const incomeRows = income.map((d) => flowRow(d.category, d.amount, incomeTotal)).join("")
    || `<p class="muted">No income in this window.</p>`;
  const splitRows = flowRow("Spending", totals.spend, incomeTotal)
    + flowRow("Saved", totals.saved, incomeTotal, { positive: true })
    + flowRow("Invested", totals.invested, incomeTotal, { positive: true })
    + flowRow("Debt paid", totals.debtPaid, incomeTotal);
  const catRows = expense.map((d) => flowRow(d.category, d.amount, totals.spend)).join("")
    || `<p class="muted">No spending in this window.</p>`;

  return `<div class="card">
    <h2>${fmt(incomeTotal)} in, ${fmt(totals.spend)} spent, ${fmt(net)} net (${pct1(netRate)} savings rate)</h2>
    <div class="flow-stage-label">Income</div>
    ${incomeRows}
    <div class="flow-stage-label">→ Net income splits into</div>
    ${splitRows}
    <div class="flow-stage-label">→ Spending breaks down into</div>
    ${catRows}
  </div>`;
}

// --- Spending / Income: donut + legend --------------------------------------

function legendHTML(entries) {
  return entries.filter((d) => d.amount !== 0).map((d) =>
    `<span class="sw" style="background:${colorFor(d.category)}"></span>` +
    `<span>${esc(d.category)}</span>` +
    `<span class="amt">${fmt(d.amount)}</span>` +
    `<span class="pct">${pct1(d.pct)}</span>`
  ).join("");
}

function spendingHTML(data) {
  const total = data.expense.reduce((s, d) => s + d.amount, 0);
  return `<div class="card">
    <h2>Spending by category — ${presetLabel()}, ${fmt(total)} total</h2>
    <div class="donut-wrap">
      <svg class="donut" viewBox="0 0 220 220" width="200" height="200" role="img" aria-label="Spending by category"></svg>
      <div class="legend">${legendHTML(data.expense) || `<span class="muted">No spending in this window.</span>`}</div>
    </div>
  </div>`;
}

function incomeHTML(data) {
  const { list, total } = realIncome(data);
  return `<div class="card">
    <h2>Income by category — ${presetLabel()}, ${fmt(total)} total</h2>
    <div class="donut-wrap">
      <svg class="donut" viewBox="0 0 220 220" width="200" height="200" role="img" aria-label="Income by category"></svg>
      <div class="legend">${legendHTML(list) || `<span class="muted">No income in this window.</span>`}</div>
    </div>
  </div>`;
}

function presetLabel() {
  return state.win.preset === "custom"
    ? `${state.win.from || "…"} – ${state.win.to || "…"}`
    : presetLabelOf(state.win.preset).toLowerCase();
}

// Draws the donut's arcs onto whichever `.donut` svg is in `root` right now —
// called after innerHTML swaps the card in, same split (markup first, draw
// second) as paycheck.js's card-donut.
function drawDonut(root, entries, label) {
  const svg = root.querySelector(".donut");
  if (!svg) return;
  const drawn = entries.filter((d) => d.amount > 0).sort((a, b) => b.amount - a.amount);
  svg.innerHTML = "";
  if (!drawn.length) return;
  const total = drawn.reduce((s, d) => s + d.amount, 0);
  const pad = drawn.length > 1 ? 0.03 : 0;
  const cx = 110, cy = 110, rO = 96, rI = 60;
  const pt = (r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  let start = -Math.PI / 2;
  for (const d of drawn) {
    const frac = d.amount / total;
    const end = start + frac * 2 * Math.PI;
    const a0 = start + pad / 2, a1 = Math.max(a0, end - pad / 2);
    const [x1, y1] = pt(rO, a0), [x2, y2] = pt(rO, a1), [x3, y3] = pt(rI, a1), [x4, y4] = pt(rI, a0);
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", `M${x1} ${y1} A${rO} ${rO} 0 ${large} 1 ${x2} ${y2} L${x3} ${y3} A${rI} ${rI} 0 ${large} 0 ${x4} ${y4} Z`);
    path.setAttribute("fill", colorFor(d.category));
    const title = document.createElementNS(NS, "title");
    title.textContent = `${d.category}: ${fmt(d.amount)} (${Math.round(frac * 100)}%)`;
    path.appendChild(title);
    svg.appendChild(path);
    if (frac >= 0.07) {
      const [lx, ly] = pt((rO + rI) / 2, (a0 + a1) / 2);
      const t = document.createElementNS(NS, "text");
      t.setAttribute("class", "slice-label"); t.setAttribute("x", lx); t.setAttribute("y", ly + 4);
      t.textContent = `${Math.round(frac * 100)}%`;
      svg.appendChild(t);
    }
    start = end;
  }
  const totalText = document.createElementNS(NS, "text");
  totalText.setAttribute("class", "donut-total"); totalText.setAttribute("x", cx); totalText.setAttribute("y", cy);
  totalText.textContent = fmt(total);
  const subText = document.createElementNS(NS, "text");
  subText.setAttribute("class", "donut-sub"); subText.setAttribute("x", cx); subText.setAttribute("y", cy + 16);
  subText.textContent = label === "income" ? "income" : "total";
  svg.append(totalText, subText);
}

async function load() {
  const root = document.querySelector("#repRoot");
  try {
    const [pRes, tRes] = await Promise.all([api("/api/people"), api("/api/transactions")]);
    people = pRes.people; transactions = tRes.transactions;
    scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: render });
    const tf = mountTimeframe(document.querySelector("#tfHost"), {
      defaultPreset: "all",
      storageKey: "reportsFiltersOpen",
      presetStorageKey: "reportsPreset",
      onChange: (win) => { state.win = win; render(); },
    });
    state.win = tf.value();
    render();
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

load();
