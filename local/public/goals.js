// Goals page (Phase 17 / T54) — a read-and-allocate front end over the SAME
// `/api/plan-targets` rows `plan.html` edits, not a fork of them. plan.html
// stays the local-only power-user editor (it is where a goal or a debt is
// created, renamed, re-owned, pointed at ledger sources, or deleted); this
// page restyles what already exists as progress cards and lets the two numbers
// a household actually revisits — how much a goal is for, and how much is
// going at a debt each month — be adjusted in place.
//
// Everything shown here is computed by `shared/drift.js`, the same engine the
// Dashboard's drift table runs, so the two pages cannot disagree:
//
//   Save up   → `computeDrift`'s savings_goal results (incl. its rollover
//               chain between goals that share a source pool).
//   Pay down  → `cardPayoffDrift` + `loanPayoffDrift` + any hand-entered
//               `debt_payoff` target no account absorbed. Composed exactly the
//               way dashboard-render.js composes its "Debts" section: a card or
//               loan whose aliases match a target's `sources` REPLACES that
//               target's row (same debt, real balance instead of a number
//               typed in once), and `matchedPlanId` says which target its
//               editor should write to.

import { mountPlanNav } from "./nav-plan.js";
import { mountViewSwitch } from "./view-switch.js";
import { mountPersonScope } from "./person-scope.js";
import { computeDrift, cardPayoffDrift, loanPayoffDrift } from "/shared/drift.js";
import { createUndoStack, flashUndo } from "./undo-stack.js";

mountPlanNav(document.querySelector(".nav"), { view: null });

const $ = (s) => document.querySelector(s);
const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const fmt0 = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const avatarPath = (p) => String(p || "").replace(/^\//, "");
const pct = (n) => `${Math.round(n * 100)}%`;

const TABS = [
  { key: "saveup", href: "#saveup", label: "Save up" },
  { key: "paydown", href: "#paydown", label: "Pay down" },
];

// Cosmetic only. The approved mockup gives each goal an emoji, but
// `plan_targets.data` has no icon field and T54 is a restyle, not a new data
// model — so the icon is derived from the name and nothing stores it. A name
// that matches nothing falls through to the kind's default.
const ICON_WORDS = [
  [/emergency|rainy/i, "🧯"], [/wedding|engage|ring/i, "💍"], [/honeymoon/i, "🏝️"],
  [/apartment|home|house|rent|down ?payment/i, "🏠"], [/vacation|trip|travel|japan|washington/i, "🏖️"],
  // \b on `car` is load-bearing: without it every "Apple Card"/"Citi Card" is a 🚗.
  [/\bcar\b|auto|tesla|vehicle/i, "🚗"], [/student|school|tuition|educat/i, "🎓"],
  [/gift|holiday|christmas/i, "🎁"], [/baby|child|kid/i, "🍼"], [/pet|dog|cat/i, "🐾"],
  [/apple/i, "🍎"], [/discover|chase|citi|capital one|amex|card/i, "💳"], [/loan|mortgage/i, "🏦"],
];
const iconFor = (name, fallback) => (ICON_WORDS.find(([re]) => re.test(name || "")) || [, fallback])[1];

async function api(path, opts) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts, body: opts?.body ? JSON.stringify(opts.body) : undefined });
  if (!res.ok) { const m = await res.json().catch(() => ({})); throw new Error(m.error || `${res.status} ${res.statusText}`); }
  return res.status === 204 ? null : res.json();
}

let toastTimer;
function toast(msg) { const el = $("#toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 1600); }

const state = {
  people: [], accounts: [], transactions: [],
  targets: [],                       // staged clones of /api/plan-targets
  dirty: false,
  tab: location.hash.replace("#", "") === "paydown" ? "paydown" : "saveup",
  asOf: new Date().toISOString().slice(0, 10),
  // Which "Allocate funds" panels are expanded, by plan-target id. An edit
  // re-renders the grid so the progress bar reflects the staged number
  // immediately; without this the panel being typed into would snap shut on
  // every change.
  openAlloc: new Set(),
};
let scope = null;
let dragTarget = null; // savings goal being dragged to reorder

const byId = (id) => state.targets.find((t) => t.id === id);
const markDirty = (t) => { if (t) t._dirty = true; state.dirty = true; renderControls(); };
const undo = createUndoStack();

// --- savings order (same rule as plan.js, so a drag here and a drag there
// --- mean the same thing: `data.sort_order`, renumbered 0..n-1) -------------

const savingsSorted = () =>
  state.targets.filter((t) => t.kind === "savings_goal").sort((a, b) => (a.data.sort_order ?? 1e9) - (b.data.sort_order ?? 1e9));

/** Drop `fromT` immediately before `toT` in the savings order, then renumber. */
function reorderSavings(fromT, toT) {
  if (!fromT || !toT || fromT === toT) return;
  const list = savingsSorted();
  list.splice(list.indexOf(fromT), 1);
  list.splice(list.indexOf(toT), 0, fromT);
  const before = list.map((t) => ({ t, sortOrder: t.data.sort_order, dirty: t._dirty }));
  list.forEach((t, i) => { if (t.data.sort_order !== i) { t.data.sort_order = i; t._dirty = true; } });
  state.dirty = true;
  undo.push("goals reordered", () => {
    for (const b of before) { b.t.data.sort_order = b.sortOrder; b.t._dirty = b.dirty; }
    state.dirty = state.targets.some((x) => x._dirty);
    render();
  });
  render();
}

// --- pieces -----------------------------------------------------------------

function avatarsHTML(ownerIds) {
  const list = ownerIds.length ? ownerIds : state.people.map((p) => p.id); // none named ⇒ everyone
  const title = list.map((id) => (state.people.find((p) => p.id === id) || {}).name || id).join(", ");
  const one = (id) => {
    const p = state.people.find((x) => x.id === id) || { name: id };
    const n = esc(p.name || "?");
    return p.avatar ? `<img class="pav" src="${avatarPath(p.avatar)}" alt="${n}">` : `<span class="pav pav-i">${n.slice(0, 1).toUpperCase()}</span>`;
  };
  return `<span class="av-stack" title="${esc(title)}">${list.map(one).join("")}</span>`;
}

/**
 * @param {Array<{frac:number, cls:string, proj?:boolean}>} segs  stacked left→right
 */
const barHTML = (segs) =>
  `<div class="bar-track">${segs
    .filter((s) => s.frac > 0)
    .map((s) => `<i class="${s.cls}${s.proj ? " proj" : ""}" style="width:${Math.min(100, s.frac * 100).toFixed(1)}%"></i>`)
    .join("")}</div>`;

const pill = (status, label) => `<span class="pill ${status}">${label || { good: "On track", warn: "Watch", bad: "Off track" }[status] || status}</span>`;

/**
 * The "Allocate funds" editor. `fields` are [dataKey, label, type] against the
 * staged plan target `t`; edits stage onto `t.data` and the header's
 * Save/Discard commits them, the same explicit-save contract plan.html uses
 * (nothing on this page auto-saves).
 */
function allocEl(t, fields) {
  const d = document.createElement("details");
  d.className = "alloc";
  d.open = state.openAlloc.has(t.id);
  d.addEventListener("toggle", () => { if (d.open) state.openAlloc.add(t.id); else state.openAlloc.delete(t.id); });
  d.innerHTML = `<summary>Allocate funds</summary>`;
  const body = document.createElement("div");
  body.className = "alloc-body";
  for (const [key, label, type] of fields) {
    const row = document.createElement("div");
    row.className = "alloc-f";
    const lab = document.createElement("label");
    lab.textContent = label;
    const inp = document.createElement("input");
    inp.type = type === "date" ? "date" : "number";
    if (type !== "date") inp.step = "0.01";
    inp.value = t.data[key] ?? "";
    inp.addEventListener("change", () => {
      const before = { data: { ...t.data }, dirty: t._dirty };
      t.data[key] = type === "date" ? inp.value : Number(inp.value) || 0;
      markDirty(t);
      undo.push("1 edit", () => {
        t.data = before.data; t._dirty = before.dirty;
        state.dirty = state.targets.some((x) => x._dirty);
        render();
      });
      render();
    });
    row.append(lab, inp);
    body.appendChild(row);
  }
  d.appendChild(body);
  return d;
}

// Shown in place of the editor when a card/loan has no plan target behind it.
// Creating one needs a name, owners and the ledger `sources` that identify it —
// that is plan.html's job, and duplicating it here is how a page like this
// becomes the second source of truth T54 set out to avoid.
const noPlanNote = (what) =>
  `<div class="alloc"><div class="alloc-note">No monthly target set for this ${what} yet — add one on <a href="./plan.html">Plan</a>.</div></div>`;

// --- Save up ----------------------------------------------------------------

function saveUpCard(t, r) {
  const el = document.createElement("div");
  el.className = "goal-card" + (t._dirty ? " edited" : "");

  const target = Number(r.planValue) || 0;
  const saved = Number(r.savedToDate) || 0;
  const funded = Number(r.actualValue) || 0;          // incl. still-projected contributions
  const savedFrac = target ? Math.min(1, saved / target) : 0;
  const projFrac = target ? Math.max(0, Math.min(1, funded / target) - savedFrac) : 0;
  // The bar's width is capped at the track; the caption is not, so an
  // overfunded goal reads "134% by plan" instead of a full bar labelled 100%.
  const fundedPct = target ? funded / target : 0;

  el.innerHTML = `
    <div class="ghead">
      <span class="drag-grip" draggable="true" title="Drag to reorder">⠿</span>
      <span class="gi">${iconFor(t.name, "🎯")}</span>
      <span class="gmid">
        <span class="gt">${esc(t.name || "Untitled goal")}${avatarsHTML(scope.owners(t))}</span>
        <span class="gd">${r.endDate ? `by ${esc(r.endDate)}` : "no deadline"}</span>
      </span>
      ${pill(r.status)}
    </div>
    ${barHTML([{ frac: savedFrac, cls: "pos" }, { frac: projFrac, cls: "pos", proj: true }])}
    <div class="barcap"><span>${target ? pct(saved / target) : "—"} saved</span><span>${projFrac > 0 ? `${pct(fundedPct)} by plan` : ""}</span></div>
    <div class="gamt"><span class="big">${fmt(saved)}</span><span class="muted">of ${target ? fmt0(target) : "no target"}</span></div>
    ${r.rolledOver > 0 ? `<div class="gdetail">Includes ${fmt(r.rolledOver)} rolled over from an earlier goal funded by the same account.</div>` : ""}`;

  // Drag-to-reorder: grip starts it, the whole card is a drop target — the
  // same interaction plan.js gives the savings table, on cards instead of rows.
  const grip = el.querySelector(".drag-grip");
  grip.addEventListener("dragstart", (e) => { dragTarget = t; e.dataTransfer.effectAllowed = "move"; el.classList.add("dragging"); });
  grip.addEventListener("dragend", () => { el.classList.remove("dragging"); document.querySelectorAll(".drag-over").forEach((x) => x.classList.remove("drag-over")); });
  el.addEventListener("dragover", (e) => { if (dragTarget && dragTarget !== t) { e.preventDefault(); el.classList.add("drag-over"); } });
  el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
  el.addEventListener("drop", (e) => { e.preventDefault(); el.classList.remove("drag-over"); const from = dragTarget; dragTarget = null; reorderSavings(from, t); });

  el.appendChild(allocEl(t, [["target_amount", "Target amount", "money"], ["end_date", "Deadline", "date"]]));
  return el;
}

function renderSaveUp(root) {
  const inScope = savingsSorted().filter((t) => scope.minePlan(t));
  if (!inScope.length) {
    root.innerHTML = `<p class="muted">No savings goals for this view. Add one on <a href="./plan.html">Plan</a>.</p>`;
    return;
  }
  // Drift is matched by ledger source and its savings pass chains goals that
  // share a pool, so it must see every goal (a shared goal may be funded by
  // either person) — scope decides what is DISPLAYED, not what is computed.
  const results = new Map(
    computeDrift(state.transactions, state.targets.filter((t) => t.kind === "savings_goal" && t.id), { asOf: state.asOf })
      .map((r) => [r.id, r]),
  );
  const grid = document.createElement("div");
  grid.className = "goal-grid";
  for (const t of inScope) {
    const r = results.get(t.id);
    if (r) grid.appendChild(saveUpCard(t, r));
  }
  root.innerHTML = "";
  root.appendChild(grid);
}

// --- Pay down ---------------------------------------------------------------

/**
 * `debtPayoffResult` grades a debt with no target date as "good" — there is no
 * deadline for it to miss — and that IS the right status value; the Dashboard
 * shows the same rows the same way and this page does not fork the math.
 *
 * But "On track" is a claim, and against no deadline there is nothing to be on
 * track for: Woody's student loan reads "good" while paying $135/mo of a $250
 * plan, purely because `accounts.data` carries no maturity for it. So a row
 * with no target date gets a neutral pill naming what is actually missing,
 * and the pace caption right underneath ("54% of planned payment") carries the
 * real story. A paid-off debt is called paid off regardless.
 *
 * The underlying gap — `debtPayoffResult` ignoring pace entirely when
 * `targetDate` is absent — is real but belongs in drift.js, where it would
 * move the Dashboard too; it is flagged in TASKS.md rather than fixed from a
 * restyle task.
 */
const pillFor = (r, planMonthly) => {
  if (r.owed <= 0.005) return ["good", "Paid off"];
  if (!r.targetMonth) return ["none", planMonthly > 0 ? "No deadline" : "No target"];
  return [r.status];
};

/** A paid-off debt gets said so, rather than a projection of when it will be. */
const payoffLine = (r, bonusNote) => {
  if (r.owed <= 0.005) return "Paid off — nothing left owed on this one.";
  if (!r.projectedMonth) return "No payments recorded yet, so there is no pace to project from.";
  return `At this pace, paid off around <strong>${esc(r.projectedMonth)}</strong>.${bonusNote}`;
};

function payDownCard(r, t) {
  const el = document.createElement("div");
  el.className = "goal-card" + (t && t._dirty ? " edited" : "");

  // A revolving card has no honest "original balance" to measure a payoff
  // percentage against — new purchases post against the same line every month
  // — so the bar is PACE (what is actually going at it each month, against
  // what the plan committed), the same ratio `debtPayoffResult` grades its
  // status on. It is labelled "of planned payment" so it cannot be misread as
  // "% paid off". A debt with no monthly target has nothing to pace against
  // and gets an empty track plus the projection line underneath.
  const planM = Number(r.planValue) || 0;
  const actualM = Number(r.actualValue) || 0;
  const paceFrac = planM > 0 ? Math.min(1, actualM / planM) : 0; // bar width
  const pacePct = planM > 0 ? actualM / planM : 0;                 // caption (uncapped)
  const ownerName = (state.people.find((p) => p.id === r.owner) || {}).name || (r.owner === "shared" ? "Shared" : r.owner);
  // `detail` is drift's own prose; the only part of it the card doesn't
  // otherwise state is whether a planned one-time payment is baked into the
  // projection, which is exactly the thing that makes a projection surprising.
  const bonus = /incl\. \$([\d.]+) one-time/.exec(r.detail || "");
  const bonusNote = bonus ? ` Assumes the planned one-time payment of $${bonus[1]}.` : "";

  el.innerHTML = `
    <div class="ghead">
      <span class="gi">${iconFor(r.name, "💳")}</span>
      <span class="gmid">
        <span class="gt">${esc(r.name)}${avatarsHTML(scope.owners({ owner: r.owner, data: { owners: r.owners } }))}</span>
        <span class="gd">${esc(ownerName)}${r.targetMonth ? ` · target payoff ${esc(r.targetMonth)}` : ""}</span>
      </span>
      ${pill(...pillFor(r, planM))}
    </div>
    ${barHTML([{ frac: paceFrac, cls: r.status === "bad" ? "neg" : r.status === "warn" ? "warn" : "pos" }])}
    <div class="barcap"><span>${planM > 0 ? `${pct(pacePct)} of planned payment` : "no monthly target"}</span><span>${planM > 0 ? `${fmt0(actualM)} / ${fmt0(planM)} mo` : ""}</span></div>
    <div class="gamt"><span class="big${r.owed > 0 ? " neg" : ""}">${r.owed > 0 ? "−" : ""}${fmt(r.owed)}</span><span class="muted">owed today</span></div>
    <div class="gdetail">${payoffLine(r, bonusNote)}</div>`;

  if (t) el.appendChild(allocEl(t, [["monthly_payment", "Monthly payment", "money"], ["target_date", "Target payoff", "date"]]));
  else el.insertAdjacentHTML("beforeend", noPlanNote(r.id.startsWith("loan:") ? "loan" : "card"));
  return el;
}

function renderPayDown(root) {
  const owner = scope.current();
  const cards = cardPayoffDrift(state.transactions, state.accounts, state.targets, { owner, asOf: state.asOf });
  const loans = loanPayoffDrift(state.transactions, state.accounts, state.targets, { owner, asOf: state.asOf });
  const absorbed = new Set([...cards, ...loans].map((r) => r.matchedPlanId).filter(Boolean));
  // Hand-entered debts no real account claimed — e.g. a debt owed to a person,
  // which has no account in this ledger at all.
  const standalone = computeDrift(
    state.transactions,
    state.targets.filter((t) => t.kind === "debt_payoff" && t.id && !absorbed.has(t.id) && scope.minePlan(t)),
    { asOf: state.asOf },
  );

  // A card that is paid off and idle is noise on a "Pay down" page; one that
  // is paid off but still being paid into stays, because that is a live
  // commitment the household can re-point somewhere else.
  const rows = [...cards, ...loans, ...standalone].filter((r) => r.owed > 0.005 || r.actualValue > 0);

  if (!rows.length) { root.innerHTML = `<p class="muted">Nothing to pay down in this view.</p>`; return; }
  rows.sort((a, b) => b.owed - a.owed);

  const grid = document.createElement("div");
  grid.className = "goal-grid";
  for (const r of rows) grid.appendChild(payDownCard(r, r.matchedPlanId ? byId(r.matchedPlanId) : (r.id && byId(r.id)) || null));
  root.innerHTML = "";
  root.appendChild(grid);
}

// --- shell ------------------------------------------------------------------

function render() {
  mountViewSwitch($("#viewSwitch"), { active: state.tab, views: TABS });
  const root = $("#goalRoot");
  if (state.tab === "paydown") renderPayDown(root); else renderSaveUp(root);
  renderControls();
}

function renderControls() {
  $("#saveBtn").disabled = !state.dirty;
  $("#saveBtn").textContent = state.dirty ? "Save goals*" : "Save goals";
  $("#discardBtn").hidden = !state.dirty;
  $("#dirtyNote").hidden = !state.dirty;
  $("#undoBtn").hidden = !undo.canUndo();
}

async function load() {
  const root = $("#goalRoot");
  try {
    const [pRes, aRes, ptRes] = await Promise.all([api("/api/people"), api("/api/accounts"), api("/api/plan-targets")]);
    state.people = pRes.people;
    state.accounts = aRes.accounts;
    state.targets = ptRes.plan_targets.map((t) => ({ id: t.id, owner: t.owner, kind: t.kind, name: t.name, data: { ...t.data }, _dirty: false }));
    state.dirty = false;
    undo.clear();

    state.transactions = [];
    for (const a of state.accounts) {
      const { transactions } = await api(`/api/transactions?account_id=${encodeURIComponent(a.id)}`);
      state.transactions.push(...transactions);
    }

    if (!scope) {
      scope = mountPersonScope($("#personScope"), { people: state.people, onChange: () => render() });
    } else {
      scope.render();
    }
    render();
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${esc(e.message)}</p>`;
  }
}

// Sub-tabs reuse view-switch.js rather than forking its look; its links are
// real hrefs, so pointing them at hashes keeps deep-linking and the back
// button working and this just intercepts the in-page case.
$("#viewSwitch").addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a) return;
  e.preventDefault();
  location.hash = a.getAttribute("href").replace("#", "");
});
window.addEventListener("hashchange", () => {
  state.tab = location.hash.replace("#", "") === "paydown" ? "paydown" : "saveup";
  render();
});

$("#saveBtn").addEventListener("click", async () => {
  $("#saveBtn").disabled = true;
  try {
    // PATCH only — this page never creates or deletes a plan target.
    for (const t of state.targets) {
      if (t.id && t._dirty) await api(`/api/plan-targets/${t.id}`, { method: "PATCH", body: { data: t.data } });
    }
    toast("Goals saved");
    await load();
  } catch (e) { toast("Error: " + e.message); renderControls(); }
});
$("#discardBtn").addEventListener("click", load);
$("#undoBtn").addEventListener("click", (e) => {
  const label = undo.undo();
  if (label) flashUndo(e.currentTarget, label);
  render();
});

load();
