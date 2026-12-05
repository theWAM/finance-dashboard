// Forecasting page (Phase 17 / T56) — one assumption-driven net-worth
// projection line, not a Monte-Carlo "chance of success" (explicitly out of
// scope — no honest basis to compute one). Mounts person-scope.js: defaults
// to the current person's own net worth/savings rate (their own + shared
// accounts, same convention as every other per-person page); "Everyone" runs
// the projection against the household's combined figures — useful here
// specifically, since a long-horizon joint forecast is the one case where the
// household number matters more than either person's alone.
//
// Today's net worth and monthly savings rate are both computed from the real
// ledger (shared/forecast.js's currentNetWorth/monthlySavingsRate — the same
// accountBalance()/summary() engines every other page already uses). The only
// thing a person types in is the assumption: annual growth rate, horizon, and
// yearly expense inflation — staged behind Save/Discard like every other
// editable page here, never auto-saved. Stored as plan_targets kind
// `forecast_assumptions`, one record per scope (`owner` = the person's id, or
// "shared" for the household-combined "Everyone" view).

import { mountPersonScope } from "./person-scope.js";
import { currentNetWorth, monthlySavingsRate, defaultSavingsWindow, projectNetWorth } from "/shared/forecast.js";
import { createUndoStack, flashUndo } from "./undo-stack.js";

const $ = (s) => document.querySelector(s);
const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const TODAY = new Date().toISOString().slice(0, 10);
const DEFAULTS = { growth_rate_pct: 6, horizon_years: 20, expense_inflation_pct: 3 };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.status === 204 ? null : res.json();
}
let toastTimer;
function toast(msg) { const el = $("#toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 1600); }

const state = {
  people: [], accounts: [], transactions: [],
  assumptions: [], // staged plan_targets rows, kind forecast_assumptions
  dirty: false,
  scope: null,
  view: null, // this render's { owner, nw, win, savingsRate, row, proj }
};

const nameFor = (owner) => owner === "shared" ? "Household" : (state.people.find((p) => p.id === owner)?.name || owner);
const undo = createUndoStack();

// Always returns the SAME object for a given owner — creating and
// registering it into state.assumptions on first use rather than handing
// back a throwaway copy — so the row render() reads from is the exact row
// stageEdit() later mutates in place, not a second untracked instance.
// Being in the array doesn't mean dirty: the Save loop below still skips
// any row whose `_dirty` is false, so a never-edited default costs nothing.
function assumptionsFor(owner) {
  let row = state.assumptions.find((r) => r.owner === owner);
  if (!row) {
    row = { id: null, owner, kind: "forecast_assumptions", name: `${nameFor(owner)} — forecast assumptions`, data: { ...DEFAULTS }, _new: true, _dirty: false };
    state.assumptions.push(row);
  }
  return row;
}

function stageEdit(owner, field, value) {
  const row = assumptionsFor(owner);
  const before = { data: { ...row.data }, dirty: row._dirty, isNew: row._new };
  row.data[field] = value;
  row._dirty = true;
  state.dirty = true;
  undo.push("1 edit", () => {
    row.data = before.data; row._dirty = before.dirty; row._new = before.isNew;
    state.dirty = state.assumptions.some((r) => r._dirty);
    renderControls();
    repaintProjection();
  });
  renderControls();
  repaintProjection();
}

function fmtYears(n) { return n === 1 ? "1 year" : `${n} years`; }

async function load() {
  const [{ people }, { accounts }, { transactions }, { plan_targets }] = await Promise.all([
    api("/api/people"), api("/api/accounts"), api("/api/transactions"),
    api("/api/plan-targets?kind=forecast_assumptions"),
  ]);
  state.people = people;
  state.accounts = accounts;
  state.transactions = transactions;
  state.assumptions = plan_targets.map((t) => ({ id: t.id, owner: t.owner, kind: t.kind, name: t.name, data: { ...DEFAULTS, ...t.data }, _new: false, _dirty: false }));
  state.dirty = false;
  undo.clear();
  state.scope = mountPersonScope($("#personScope"), { people, onChange: render });
  render();
}

function render() {
  const current = state.scope.current();
  const owner = current || "shared";
  const mine = state.scope.mine;
  const myAccounts = state.accounts.filter((a) => mine(a.owner));
  const myAccountIds = new Set(myAccounts.map((a) => a.id));
  const myTxns = current ? state.transactions.filter((t) => myAccountIds.has(t.account_id)) : state.transactions;

  const nw = currentNetWorth(myAccounts, state.transactions);
  const win = defaultSavingsWindow(myTxns, TODAY);
  const savingsRate = monthlySavingsRate(myTxns, win);
  const row = assumptionsFor(owner);

  state.view = { owner, nw, win, savingsRate, row };

  $("#fcRoot").innerHTML = `
    <div class="fc-layout">
      <div>
        <div class="card chart-card">
          <h2>Projected net worth</h2>
          <div class="headline" id="fcHeadline"></div>
          <svg id="fcChart" width="100%" height="220" role="img" aria-label="Net worth projection"></svg>
        </div>
        <div class="card">
          <h2>Year by year</h2>
          <table class="yr">
            <thead><tr><th>Year</th><th class="num">Net worth</th><th class="num">Savings that year</th></tr></thead>
            <tbody id="fcYearBody"></tbody>
          </table>
        </div>
      </div>
      <div>
        <div class="card">
          <h2>Today — ${nameFor(owner)}</h2>
          <div class="summary-total${nw.total < 0 ? " neg" : ""}">${fmt(nw.total)} <span class="muted" style="font-size:11px;font-weight:400">net worth</span></div>
          <div class="sumline"><span><i class="sw" style="background:var(--accent)"></i>Investments</span><span>${fmt(nw.investments)}</span></div>
          <div class="sumline"><span><i class="sw" style="background:var(--pos)"></i>Cash</span><span>${fmt(nw.cash)}</span></div>
          <div class="sumline"><span><i class="sw" style="background:var(--warn)"></i>Loans</span><span>${fmt(nw.loans)}</span></div>
          <div class="sumline"><span><i class="sw" style="background:var(--neg)"></i>Credit cards</span><span>${fmt(nw.creditCards)}</span></div>
          <div class="divider"></div>
          <div class="sumline"><span>Savings rate</span><span>${fmt(savingsRate)}/mo</span></div>
          <div class="muted" style="font-size:11px">avg ${win.from} → ${win.to} · into savings + investments, the same figures as the dashboard tiles</div>
        </div>
        <div class="card">
          <h2>Assumptions</h2>
          <div class="field">
            <label>Annual growth rate (%)</label>
            <input type="number" step="0.1" id="fcGrowth" value="${row.data.growth_rate_pct}">
            <span class="hint">applied monthly, compounded</span>
          </div>
          <div class="field">
            <label>Horizon (years)</label>
            <input type="number" step="1" min="0" id="fcHorizon" value="${row.data.horizon_years}">
          </div>
          <div class="field">
            <label>Yearly expense inflation (%)</label>
            <input type="number" step="0.1" id="fcInflation" value="${row.data.expense_inflation_pct}">
            <span class="hint">shrinks the monthly savings rate above, year over year</span>
          </div>
          <div class="muted" style="font-size:11px">No chance-of-success estimate — one projection line from one set of assumptions, not a simulation.</div>
        </div>
      </div>
    </div>`;

  $("#fcGrowth").addEventListener("input", (e) => stageEdit(owner, "growth_rate_pct", Number(e.target.value) || 0));
  $("#fcHorizon").addEventListener("input", (e) => stageEdit(owner, "horizon_years", Math.max(0, Math.round(Number(e.target.value) || 0))));
  $("#fcInflation").addEventListener("input", (e) => stageEdit(owner, "expense_inflation_pct", Number(e.target.value) || 0));

  repaintProjection();
}

// Repaints the headline/chart/table only — never the three assumption
// inputs — so editing one field doesn't steal focus out of itself or rebuild
// the others mid-keystroke.
function repaintProjection() {
  const { nw, savingsRate, row } = state.view;
  const proj = projectNetWorth({
    startNetWorth: nw.total,
    monthlySavings: savingsRate,
    growthRatePct: Number(row.data.growth_rate_pct) || 0,
    horizonYears: Math.max(0, Math.round(Number(row.data.horizon_years) || 0)),
    expenseInflationPct: Number(row.data.expense_inflation_pct) || 0,
  });

  const final = proj.final;
  $("#fcHeadline").innerHTML = final.year === 0
    ? `${fmt(final.netWorth)} <span class="sub">today</span>`
    : `${fmt(final.netWorth)} <span class="sub">in ${fmtYears(final.year)}</span>`;
  drawProjectionChart($("#fcChart"), proj.years);
  $("#fcYearBody").innerHTML = proj.years.map((y) =>
    `<tr><td>${y.year === 0 ? "Today" : `Year ${y.year}`}</td><td class="num">${fmt(y.netWorth)}</td><td class="num">${fmt(y.monthlySavings)}</td></tr>`,
  ).join("");
}

// Inline SVG line + shaded area, same hand-built convention as
// shared/dashboard-render.js's drawSpendChart — this app has no chart
// library and this task doesn't add one. Unlike the spending chart, the
// y-domain can run negative (a household that's underwater today), so the
// baseline is wherever $0 actually falls rather than always the bottom edge.
function drawProjectionChart(svg, years) {
  if (!svg) return;
  if (!years.length) { svg.innerHTML = ""; return; }
  const W = svg.clientWidth || 800, H = 220, padB = 26, padL = 64, padT = 14, padR = 10;
  const plotW = Math.max(1, W - padL - padR), plotH = H - padB - padT;
  const vals = years.map((d) => d.netWorth);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  if (lo === hi) hi = lo + 1;
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;

  const x = (i) => padL + (years.length === 1 ? plotW / 2 : (plotW * i) / (years.length - 1));
  const y = (v) => padT + plotH * (1 - (v - lo) / (hi - lo));
  const pts = years.map((d, i) => ({ x: x(i), y: y(d.netWorth), d }));
  const zeroY = y(0);
  const linePath = pts.map((p, i) => `${i ? "L" : "M"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath = `M ${pts[0].x.toFixed(1)} ${zeroY.toFixed(1)} ` + pts.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ") + ` L ${pts[pts.length - 1].x.toFixed(1)} ${zeroY.toFixed(1)} Z`;

  const dots = pts.map((p) =>
    `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="var(--chart-line)" stroke="var(--panel)" stroke-width="1.5"><title>${p.d.year === 0 ? "Today" : `Year ${p.d.year}`}: ${fmt(p.d.netWorth)}</title></circle>`,
  ).join("");
  const labelEvery = Math.max(1, Math.ceil(years.length / 10));
  const labels = pts.map((p, i) => (i % labelEvery === 0 || i === pts.length - 1)
    ? `<text class="axis-label" x="${p.x.toFixed(1)}" y="${H - 8}" text-anchor="middle">${p.d.year === 0 ? "now" : `Y${p.d.year}`}</text>`
    : "").join("");

  svg.innerHTML = `
    <line x1="${padL}" x2="${W - padR}" y1="${y(hi).toFixed(1)}" y2="${y(hi).toFixed(1)}" stroke="var(--line)"/>
    <text class="axis-label" x="4" y="${(y(hi) + 4).toFixed(1)}">${fmt(hi)}</text>
    <line x1="${padL}" x2="${W - padR}" y1="${zeroY.toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="var(--line)" stroke-dasharray="${lo < 0 ? "4 3" : "0"}"/>
    <text class="axis-label" x="4" y="${(zeroY + 4).toFixed(1)}">$0</text>
    <path d="${areaPath}" fill="var(--chart-line)" fill-opacity="0.15"/>
    <path d="${linePath}" fill="none" stroke="var(--chart-line)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    ${dots}${labels}`;
}

function renderControls() {
  $("#saveBtn").disabled = !state.dirty;
  $("#saveBtn").textContent = state.dirty ? "Save assumptions*" : "Save assumptions";
  $("#discardBtn").hidden = !state.dirty;
  $("#dirtyNote").hidden = !state.dirty;
  $("#undoBtn").hidden = !undo.canUndo();
}

$("#saveBtn").addEventListener("click", async () => {
  $("#saveBtn").disabled = true;
  try {
    for (const row of state.assumptions) {
      if (!row._dirty) continue;
      const body = { owner: row.owner, kind: row.kind, name: row.name, data: row.data };
      if (row.id) await api(`/api/plan-targets/${row.id}`, { method: "PATCH", body });
      else { const res = await api("/api/plan-targets", { method: "POST", body }); row.id = res.plan_target.id; }
      row._dirty = false; row._new = false;
    }
    state.dirty = false;
    undo.clear();
    toast("Forecast assumptions saved");
  } catch (e) {
    toast("Error: " + e.message);
  } finally {
    renderControls();
  }
});
$("#discardBtn").addEventListener("click", load);
$("#undoBtn").addEventListener("click", (e) => {
  const label = undo.undo();
  if (label) flashUndo(e.currentTarget, label);
  renderControls();
  repaintProjection();
});
window.addEventListener("beforeunload", (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ""; } });

load().catch((e) => { $("#fcRoot").innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`; });
