// Recurring page (Phase 17 / T57, redesigned T59) — surfaces what shared/
// recurring.js's detectRecurring() finds across every scoped account's
// history, PLUS bills the user adds by hand (a brand-new subscription with no
// statement history yet, or an annual/semiannual bill no 3-month detector can
// ever find). Reuses the engine This Paycheck already runs rather than
// inventing a second recurring model.
//
// T59 replaced the original Overdue/Upcoming/Later grouping — three statuses
// for things that are all, in some sense, "upcoming" — with the distinction
// that actually matters: has THIS period's bill already been paid, or does it
// still need to be. Within each, bills are grouped by cadence (weekly →
// yearly) rather than by calendar month, since "what's recurring right now"
// doesn't care which month it happens to land in.
//
// Two user-facing additions ride on the SAME mechanism, `plan_targets` kind
// "recurring_bill" (an additive kind, no schema change — see ROADMAP's
// card_rule/csp_plan precedent):
//   - Discontinue / restore. A detected hit has no row of its own to edit, so
//     discontinuing one WRITES an "override" row keyed by the hit's
//     projection-marker `key`; restoring it just deletes that row. A manual
//     bill IS a row, so its discontinued flag lives on `data.status` and
//     restoring is a plain PATCH back to "active" — deleting it would lose
//     the bill's definition, not just hide it.
//   - "+ Add recurring bill" — a bill known to recur that the detector can't
//     see yet (no history) or never will (annual/semiannual). The popup is
//     paycheck.js's "make this recurring?" modal minus the "is this
//     recurring" question, since here the answer is always yes: just label,
//     amount, account, frequency and an optional end date ("duration").
//
// Nothing here ever touches the ledger. Discontinuing / adding / restoring is
// pure bookkeeping on `plan_targets`; the transactions table is never read
// except to detect hits and to let a real charge confirm a bill (detected or
// manual) as paid for its current period.

import { mountPersonScope } from "./person-scope.js";
import { detectRecurring, nextOccurrence, merchantStem, BILL_CADENCES } from "/shared/recurring.js";

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.json();
}

const TODAY = new Date().toISOString().slice(0, 10);

const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const CADENCE_LABEL = Object.fromEntries(BILL_CADENCES.map((c) => [c.key, c.label]));
const CADENCE_ORDER = BILL_CADENCES.map((c) => c.key);

let people = [], accounts = [], txnsByAccount = {}, billTargets = [], scope = null;

// --- plan_targets (kind: recurring_bill) read helpers -----------------------

const liveBillTargets = () => billTargets.filter((t) => !t.deleted_at);
const overridesByKey = () => {
  const m = new Map();
  for (const t of liveBillTargets()) if (t.data?.source === "override") m.set(t.data.key, t);
  return m;
};
const manualTargets = () => liveBillTargets().filter((t) => t.data?.source === "manual");

async function reloadBillTargets() {
  const { plan_targets } = await api("/api/plan-targets?kind=recurring_bill");
  billTargets = plan_targets;
}

// --- shaping detected hits + manual bills into one item shape ---------------

// A detected hit that hasn't recurred in over a cycle beyond its own due date
// is more likely cancelled than "very overdue" — see T58's note that the old
// page surfaced detections whose last real charge was over a year ago. Rather
// than keep flagging those forever, they quietly drop off the page once two
// consecutive expected charges have been missed.
function isStaleDetection(lastSeen, cadence, nextDue) {
  if (!nextDue) return false;
  const cutoff = nextOccurrence(nextDue, cadence);
  return !!cutoff && TODAY > cutoff;
}

function shapeDetected(hit, account, overrideRow) {
  const nextDue = nextOccurrence(hit.lastSeen, hit.cadence);
  return {
    kind: "detected",
    key: hit.key,
    label: hit.label,
    cadence: hit.cadence,
    typicalAmount: hit.typicalAmount,
    account, owner: account.owner,
    lastPaid: hit.lastSeen,
    nextDue,
    paid: TODAY < nextDue,
    discontinued: overrideRow?.data?.status === "discontinued",
    hidden: isStaleDetection(hit.lastSeen, hit.cadence, nextDue),
    overrideRow,
  };
}

// A manual bill's own `nextDue` is the anchor the user typed in. If a real
// ledger charge matching the bill's label has since landed, that charge is
// treated exactly like a detected hit's `lastSeen` — the due date advances
// the same way, so a manual bill that starts getting charged for real doesn't
// need its date hand-maintained forever.
function latestMatchingCharge(stem) {
  let latest = null;
  for (const a of accounts) {
    for (const r of txnsByAccount[a.id] || []) {
      if (r.deleted_at || r._deleted || r.projected) continue;
      if (!(Number(r.withdrawal) || 0)) continue;
      if (r.txn_date > TODAY) continue;
      if (merchantStem(r.source) !== stem) continue;
      if (!latest || r.txn_date > latest) latest = r.txn_date;
    }
  }
  return latest;
}

function shapeManual(target) {
  const d = target.data || {};
  const lastPaid = latestMatchingCharge(merchantStem(d.label));
  const nextDue = lastPaid ? nextOccurrence(lastPaid, d.cadence) : d.nextDue;
  const account = accounts.find((a) => a.id === d.accountId);
  const pastEnd = d.untilDate && TODAY > d.untilDate;
  return {
    kind: "manual",
    key: target.id,
    label: d.label,
    cadence: d.cadence,
    typicalAmount: Number(d.typicalAmount) || 0,
    account, owner: target.owner,
    lastPaid, nextDue,
    paid: !!lastPaid && TODAY < nextDue,
    discontinued: d.status === "discontinued",
    hidden: !!pastEnd,
    untilDate: d.untilDate || null,
    planTargetId: target.id,
    rawData: d,
  };
}

function buildAllItems() {
  const overrides = overridesByKey();
  const items = [];
  for (const a of accounts) {
    if (!scope.mine(a.owner)) continue;
    const hits = detectRecurring(txnsByAccount[a.id] || [], { months: 3, tolerance: 0.15 }).filter((h) => h.confidence >= 0.6);
    for (const h of hits) items.push(shapeDetected(h, a, overrides.get(h.key)));
  }
  for (const t of manualTargets()) {
    if (!scope.minePlan(t)) continue;
    items.push(shapeManual(t));
  }
  return items;
}

// --- discontinue / restore ---------------------------------------------------

async function discontinueItem(it) {
  if (!confirm(`Stop tracking "${it.label}" as recurring?\n\nThe ledger is unaffected — this only removes it from this page. You can restore it later from the Discontinued section.`)) return;
  if (it.kind === "manual") {
    await api(`/api/plan-targets/${it.planTargetId}`, { method: "PATCH", body: { data: { ...it.rawData, status: "discontinued" } } });
  } else {
    await api("/api/plan-targets", {
      method: "POST",
      body: { kind: "recurring_bill", owner: it.owner, name: it.label, data: { source: "override", key: it.key, status: "discontinued" } },
    });
  }
  await reloadBillTargets();
  render();
}

async function restoreItem(it) {
  if (it.kind === "manual") {
    await api(`/api/plan-targets/${it.planTargetId}`, { method: "PATCH", body: { data: { ...it.rawData, status: "active" } } });
  } else {
    await api(`/api/plan-targets/${it.overrideRow.id}`, { method: "DELETE" });
  }
  await reloadBillTargets();
  render();
}

// --- rendering ----------------------------------------------------------------

function itemRowEl(it, { restoring = false } = {}) {
  const row = document.createElement("div");
  row.className = "rec-row";
  const cadenceTxt = CADENCE_LABEL[it.cadence] || it.cadence;
  const overdue = !it.paid && it.nextDue && it.nextDue < TODAY;
  const dueTxt = it.paid
    ? `paid ${esc(it.lastPaid)} · next due ${esc(it.nextDue || "—")}`
    : `due ${esc(it.nextDue || "—")}`;
  const acctTxt = it.account ? `${esc(it.account.name)} (${esc(it.owner)})` : esc(it.owner || "");
  const tick = restoring ? "⊘" : overdue ? "⚠" : it.paid ? "✓" : "•";
  row.innerHTML = `
    <span class="tick ${overdue ? "warn" : it.paid ? "ok" : ""}">${tick}</span>
    <span class="mid">
      <span class="t">${esc(it.label)}</span>
      <span class="s">${esc(cadenceTxt)} · ${dueTxt} · ${acctTxt}</span>
    </span>
    <span class="amt">${fmt(it.typicalAmount)}</span>
    <button class="rec-action ${restoring ? "restore" : ""}">${restoring ? "Restore" : "✕"}</button>
  `;
  row.querySelector(".rec-action").addEventListener("click", () => (restoring ? restoreItem(it) : discontinueItem(it)));
  return row;
}

function cadenceSectionsEl(items, opts) {
  const wrap = document.createElement("div");
  if (!items.length) {
    wrap.innerHTML = `<div class="empty-note">Nothing here.</div>`;
    return wrap;
  }
  const byCad = new Map();
  for (const it of items) {
    if (!byCad.has(it.cadence)) byCad.set(it.cadence, []);
    byCad.get(it.cadence).push(it);
  }
  for (const cad of CADENCE_ORDER) {
    const rows = byCad.get(cad);
    if (!rows || !rows.length) continue;
    rows.sort((a, b) => ((a.nextDue || "") < (b.nextDue || "") ? -1 : 1));
    const sec = document.createElement("div");
    sec.className = "cadsec";
    sec.innerHTML = `<div class="cadlabel">${esc(CADENCE_LABEL[cad] || cad)}</div>`;
    for (const it of rows) sec.appendChild(itemRowEl(it, opts));
    wrap.appendChild(sec);
  }
  return wrap;
}

const collapseKey = (key) => `recurringCollapsed:${key}`;
function isCollapsed(key, defaultOpen) {
  const v = localStorage.getItem(collapseKey(key));
  return v == null ? !defaultOpen : v === "1";
}
function setCollapsed(key, v) {
  localStorage.setItem(collapseKey(key), v ? "1" : "0");
}

function groupEl(key, label, dot, bodyEl, count, defaultOpen) {
  const wrap = document.createElement("div");
  wrap.className = "stgroup";

  const head = document.createElement("div");
  head.className = "ghead";
  head.innerHTML = `
    <span class="caret">▶</span>
    <span class="dot" style="background:${dot}"></span>
    ${esc(label)}
    <span class="count">${count}</span>
    <span class="sp"></span>
  `;

  let collapsed = isCollapsed(key, defaultOpen);
  const apply = (next, persist = true) => {
    collapsed = next;
    wrap.classList.toggle("collapsed", collapsed);
    bodyEl.classList.toggle("hidden-body", collapsed);
    head.querySelector(".caret").textContent = collapsed ? "▶" : "▼";
    if (persist) setCollapsed(key, collapsed);
  };
  apply(collapsed, false);
  head.addEventListener("click", () => apply(!collapsed));

  wrap.append(head, bodyEl);
  return wrap;
}

function render() {
  const root = document.querySelector("#recRoot");
  const all = buildAllItems();
  const live = all.filter((it) => !it.discontinued && !it.hidden);
  const discontinued = all.filter((it) => it.discontinued);

  const due = live.filter((it) => !it.paid);
  const paid = live.filter((it) => it.paid);

  root.innerHTML = "";

  if (due.length) {
    root.innerHTML = `<div class="review-banner"><span class="dot"></span>${due.length} bill${due.length === 1 ? "" : "s"} still need${due.length === 1 ? "s" : ""} to be paid this period.</div>`;
  }

  if (!live.length) {
    root.innerHTML += `<div class="empty-note">Nothing recurring right now — no steady monthly/weekly charge in the scoped accounts' recent history, and no bill added by hand.</div>`;
  } else {
    const dueBody = cadenceSectionsEl(due);
    dueBody.className += " gbody";
    root.appendChild(groupEl("due", "Needs to be paid", "var(--warn)", dueBody, due.length, true));

    const paidBody = cadenceSectionsEl(paid);
    paidBody.className += " gbody";
    root.appendChild(groupEl("paid", "Already paid this period", "var(--pos)", paidBody, paid.length, true));
  }

  if (discontinued.length) {
    const body = cadenceSectionsEl(discontinued, { restoring: true });
    body.className += " gbody";
    root.appendChild(groupEl("discontinued", "Discontinued", "var(--muted)", body, discontinued.length, false));
  }
}

// --- add recurring bill modal -------------------------------------------------

const addModal = document.querySelector("#addBillModal");
const abLabel = document.querySelector("#abLabel");
const abAmount = document.querySelector("#abAmount");
const abAccount = document.querySelector("#abAccount");
const abCadence = document.querySelector("#abCadence");
const abNextDue = document.querySelector("#abNextDue");
const abUntil = document.querySelector("#abUntil");
const abErr = document.querySelector("#addBillErr");

function openAddModal() {
  abLabel.value = "";
  abAmount.value = "";
  abAccount.innerHTML = accounts.filter((a) => scope.mine(a.owner)).map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join("");
  abCadence.innerHTML = BILL_CADENCES.map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join("");
  abCadence.value = "monthly";
  abNextDue.value = TODAY;
  abUntil.value = "";
  abErr.textContent = "";
  addModal.hidden = false;
  abLabel.focus();
}
const closeAddModal = () => { addModal.hidden = true; };

document.querySelector("#addBillBtn").addEventListener("click", openAddModal);
document.querySelector("#abCancel").addEventListener("click", closeAddModal);
addModal.addEventListener("click", (e) => { if (e.target === addModal) closeAddModal(); });

document.querySelector("#abCreate").addEventListener("click", async () => {
  const label = abLabel.value.trim();
  const amount = Number(abAmount.value);
  const accountId = abAccount.value;
  if (!label) { abErr.textContent = "Label is required."; abLabel.focus(); return; }
  if (!amount || amount <= 0) { abErr.textContent = "Amount must be greater than 0."; abAmount.focus(); return; }
  if (!accountId) { abErr.textContent = "Pick an account."; return; }
  if (!abNextDue.value) { abErr.textContent = "Next due date is required."; return; }
  abErr.textContent = "";
  const account = accounts.find((a) => a.id === accountId);
  try {
    await api("/api/plan-targets", {
      method: "POST",
      body: {
        kind: "recurring_bill",
        owner: account?.owner || "shared",
        name: label,
        data: {
          source: "manual", status: "active",
          label, typicalAmount: amount, accountId,
          cadence: abCadence.value, nextDue: abNextDue.value,
          untilDate: abUntil.value || null,
        },
      },
    });
    closeAddModal();
    await reloadBillTargets();
    render();
  } catch (e) {
    abErr.textContent = "Could not add bill: " + e.message;
  }
});

// --- load ----------------------------------------------------------------------

async function load() {
  const root = document.querySelector("#recRoot");
  try {
    const [pRes, aRes] = await Promise.all([api("/api/people"), api("/api/accounts")]);
    people = pRes.people; accounts = aRes.accounts;
    txnsByAccount = {};
    await Promise.all(accounts.map(async (a) => {
      const { transactions } = await api(`/api/transactions?account_id=${encodeURIComponent(a.id)}`);
      txnsByAccount[a.id] = transactions;
    }));
    await reloadBillTargets();
    scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: render });
    render();
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

load();
