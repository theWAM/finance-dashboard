// Recurring page (Phase 17 / T57) — surfaces what shared/recurring.js's
// detectRecurring() already finds across every scoped account's history,
// grouped into three status cards (Overdue / Upcoming / Later) by each hit's
// next predicted date, with a "by month" breakdown inside each card. Reuses
// the engine This Paycheck's credit subtab already runs (T30) rather than
// inventing a second recurring model, and csp.js's collapsible-bucket pattern
// (caret + whole-header click, localStorage-persisted) for the three cards.
//
// Read-only: a detected hit is not a first-class editable record (no
// `recurring_item` plan-target kind exists yet), so there is nothing here to
// Save/Discard — This Paycheck's "Project forward" stays the only place a
// detection turns into real ledger rows.

import { mountPersonScope } from "./person-scope.js";
import { detectRecurring, nextOccurrence } from "/shared/recurring.js";

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.json();
}

const TODAY = new Date().toISOString().slice(0, 10);
const UPCOMING_DAYS = 14;

const fmt = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ordinal = (n) => n + (["th", "st", "nd", "rd"][n % 10 > 3 || (n % 100 >= 11 && n % 100 <= 13) ? 0 : n % 10] || "th");
const addDays = (iso, n) => new Date(new Date(iso + "T00:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);
const monthLabel = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
};

// Order matters: rendered top to bottom, and it's the order the banner counts
// against (only Overdue is actionable enough to call out by itself).
const STATUSES = [
  { key: "overdue", label: "Overdue", dot: "var(--neg)", defaultOpen: true },
  { key: "upcoming", label: "Upcoming", dot: "var(--warn)", defaultOpen: true },
  { key: "later", label: "Later", dot: "var(--muted)", defaultOpen: false },
];

function statusFor(nextDue) {
  if (!nextDue || nextDue < TODAY) return "overdue";
  if (nextDue <= addDays(TODAY, UPCOMING_DAYS)) return "upcoming";
  return "later";
}

let people = [], accounts = [], txnsByAccount = {};

function buildItems(mine) {
  const items = [];
  for (const a of accounts) {
    if (!mine(a.owner)) continue;
    const hits = detectRecurring(txnsByAccount[a.id] || [], { months: 3, tolerance: 0.15 }).filter((h) => h.confidence >= 0.6);
    for (const h of hits) {
      const nextDue = nextOccurrence(h.lastSeen, h.cadence);
      items.push({ ...h, account: a, nextDue, status: statusFor(nextDue) });
    }
  }
  items.sort((x, y) => (x.nextDue || "") < (y.nextDue || "") ? -1 : 1);
  return items;
}

const collapseKey = (status) => `recurringCollapsed:${status}`;
function isCollapsed(status, defaultOpen) {
  const v = localStorage.getItem(collapseKey(status));
  return v == null ? !defaultOpen : v === "1";
}
function setCollapsed(status, v) {
  localStorage.setItem(collapseKey(status), v ? "1" : "0");
}

function itemRowEl(it) {
  const row = document.createElement("div");
  row.className = "rec-row";
  const cadenceTxt = it.dayOfMonth ? `${it.cadence} around the ${ordinal(it.dayOfMonth)}` : it.cadence;
  row.innerHTML = `
    <span class="tick">${it.status === "overdue" ? "⚠" : it.status === "upcoming" ? "🕐" : "•"}</span>
    <span class="mid">
      <span class="t">${esc(it.label)}</span>
      <span class="s">${esc(cadenceTxt)} · due ${esc(it.nextDue || "—")} · ${esc(it.account.name)} (${esc(it.account.owner)})</span>
    </span>
    <span class="conf" title="confidence ${Math.round(it.confidence * 100)}%"><i style="width:${Math.round(it.confidence * 100)}%"></i></span>
    <span class="amt">${fmt(it.typicalAmount)}</span>
  `;
  return row;
}

function statusGroupEl(status, items) {
  const wrap = document.createElement("div");
  wrap.className = "stgroup";

  const head = document.createElement("div");
  head.className = "ghead";
  head.innerHTML = `
    <span class="caret">▶</span>
    <span class="dot" style="background:${status.dot}"></span>
    ${status.label}
    <span class="count">${items.length}</span>
    <span class="sp"></span>
  `;

  const body = document.createElement("div");
  body.className = "gbody";

  if (!items.length) {
    body.innerHTML = `<div class="empty-note">Nothing ${status.label.toLowerCase()}.</div>`;
  } else {
    const byMonth = new Map();
    for (const it of items) {
      const ym = (it.nextDue || "").slice(0, 7) || "—";
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(it);
    }
    for (const [ym, rows] of [...byMonth.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const sec = document.createElement("div");
      sec.className = "monthsec";
      sec.innerHTML = `<div class="mlabel">${ym === "—" ? "No date" : monthLabel(ym)}</div>`;
      for (const it of rows) sec.appendChild(itemRowEl(it));
      body.appendChild(sec);
    }
  }

  let collapsed = isCollapsed(status.key, status.defaultOpen);
  const apply = (next, persist = true) => {
    collapsed = next;
    wrap.classList.toggle("collapsed", collapsed);
    body.classList.toggle("hidden-body", collapsed);
    head.querySelector(".caret").textContent = collapsed ? "▶" : "▼";
    if (persist) setCollapsed(status.key, collapsed);
  };
  apply(collapsed, false);
  head.addEventListener("click", () => apply(!collapsed));

  wrap.append(head, body);
  return wrap;
}

function render(mine) {
  const root = document.querySelector("#recRoot");
  const items = buildItems(mine);
  const overdueCount = items.filter((it) => it.status === "overdue").length;

  const banner = overdueCount
    ? `<div class="review-banner"><span class="dot"></span>${overdueCount} item${overdueCount === 1 ? "" : "s"} to review — ${overdueCount === 1 ? "a bill that" : "bills that"} should have recurred by now ${overdueCount === 1 ? "hasn't" : "haven't"} shown up in the ledger.</div>`
    : "";

  root.innerHTML = banner;
  if (!items.length) {
    root.innerHTML += `<div class="empty-note">Nothing on these accounts bills once a month (or on a steady weekly/biweekly gap) at a steady amount for three months running.</div>`;
    return;
  }
  for (const status of STATUSES) {
    root.appendChild(statusGroupEl(status, items.filter((it) => it.status === status.key)));
  }
}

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
    const scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: () => render(scope.mine) });
    render(scope.mine);
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

load();
