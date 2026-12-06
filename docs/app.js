import { payAnchor as timeframeAnchor, DEFAULT_PRESET, PRESETS } from "./shared/timeframe.js";
import { mountTimeframe } from "./timeframe-ui.js";
import { formatStamp, lastUpdated } from "./shared/stamp.js";
import { mountPlanNav } from "./nav-plan.js";
import {
  askPair, loadTransferIndex, mirrorPlan, mirrorPlanFromCard, newTransferId, pairBadge, signed,
  askMirrorForNew, askMirrorForNewFromCard, askPropagateField, askDeletePairGroup,
} from "./pairing.js";
import { readStatement, diffAgainstLedger, toBulkRow, StatementImportError, guessAccount } from "./shared/statement-import.js";
import { supersedeProjections } from "./shared/recurring.js";
import { RULE_KIND, applyRules } from "./shared/card-rules.js";
import { createUndoStack, flashUndo } from "./undo-stack.js";

mountPlanNav(document.querySelector(".nav"), { view: null });

// Ledger grid: a spreadsheet-style editor over the local CRUD API.
//
// Edits are STAGED in memory, never written on keystroke. Cell edits, added
// rows, and deletes accumulate as pending changes; the running balance and
// totals are recomputed live from that staged state so you preview the result.
// Nothing hits the database until you click Save (Discard drops the changes).

const $ = (sel) => document.querySelector(sel);
// Reuse a single currency formatter (constructing one per call is measurably
// slower across hundreds of cells). Invisible to the user — same output.
const CURRENCY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt = (n) => CURRENCY.format(Number(n) || 0);
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Compact date for the phone layout: "2026-06-25" → "6/25/26". CSS decides when
// to show this vs. the full value (see .date-abbr / .date-full).
const fmtDateAbbr = (iso) => {
  const [y, m, d] = String(iso || "").split("-");
  return y && m && d ? `${Number(m)}/${Number(d)}/${y.slice(2)}` : String(iso || "");
};
// Ledger ordering: by date, then same-day priority — paycheck > investments >
// savings > bills > everything else — then created_at.
const isPaycheck = (t) => /paycheck/i.test(t.description || "") && (Number(t.deposit) || 0) > 0;
const DAY_RANK = { Investments: 1, Savings: 2, Bill: 3 };
const dayRank = (t) => (isPaycheck(t) ? 0 : (DAY_RANK[t.description] ?? 4));
const byDate = (a, b) =>
  cmp(a.txn_date, b.txn_date) ||
  (dayRank(a) - dayRank(b)) ||
  cmp(a.created_at || "", b.created_at || "");

// sessionStorage key accounts.js's "Create & upload statement" writes to —
// see the `?upload=1` handling in init() below.
const PENDING_IMPORT_KEY = "fd-pending-import";
const TODAY = new Date().toISOString().slice(0, 10);
const params = new URLSearchParams(location.search);
// A repeatable (?source=a&source=b) or comma-separated (?source=a,b) param,
// as a list of trimmed, non-empty values.
const paramList = (key) => params.getAll(key).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
// Deep-link filter from the URL — used by the CSP drill-down's "View in
// Ledger" link (and hand-built URLs) to land pre-filtered. Resolved once at
// load; absent params keep today's behavior (resetFilter's old default).
const deepLink = {
  preset: params.get("preset") || "",
  from: params.get("from") || "",
  to: params.get("to") || "",
  categories: paramList("category"),
  sources: paramList("source"),
};
const state = {
  accountId: params.get("account"),
  accounts: [],
  people: [],
  // ?user=<id> deep-links as a person; otherwise the last stored choice.
  currentUser: params.get("user") || localStorage.getItem("currentUser") || null,
  account: null,          // the selected account's row (has opening_balance)
  rows: [],               // transactions as last loaded from the server
  edits: new Map(),       // id -> { field: value } staged edits to existing rows
  dels: new Set(),        // ids staged for deletion
  news: [],               // staged new rows ({ _tempId, created_at, ...fields })
  filter: { from: "", to: "", categories: new Set(), sources: new Set() }, // date window → category set → source set
  selected: new Set(),    // _ids selected for bulk edit/delete
  _shown: [],             // rows currently displayed (for select-all)
  // Low-power mode is a per-MACHINE preference (localStorage), so a weaker
  // computer can opt into the lighter renderer without changing anyone else's
  // experience. Default off = the original always-editable grid.
  lowPower: localStorage.getItem("lowPower") === "1",
  // T34 — paired transfers. `transfers` is the server's group index (see
  // GET /api/transfers); the three staged sets are decisions the user has
  // already made about a pair but has not Saved yet, so they discard with
  // everything else rather than acting the moment they are chosen.
  transfers: { groups: {}, unpaired: new Set(), cards: [], summary: null, readOnly: true },
  propagate: new Set(),   // row ids whose edit should travel to the pair
  unlink: new Set(),      // row ids whose edit should BREAK the pair instead
  delPairs: new Set(),    // row ids whose delete should take the whole movement
};
const accountById = () => new Map(state.accounts.map((a) => [a.id, a]));
const undo = createUndoStack();

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const msg = await res.json().catch(() => ({}));
    throw new Error(msg.error || `${res.status} ${res.statusText}`);
  }
  return res.status === 204 ? null : res.json();
}

let toastTimer;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1600);
}

// --- current user (no auth; personalizes the view) -------------------------

async function loadPeople() {
  const { people } = await api("/api/people");
  state.people = people;
}

const initials = (name) => (name || "?").trim().slice(0, 1).toUpperCase();
const currentPerson = () => state.people.find((p) => p.id === state.currentUser) || null;

// A person's profile image, falling back to their initials on a colored circle.
function avatarMarkup(person, photoClass) {
  return person.avatar
    ? `<img class="${photoClass}" src="${person.avatar}" alt="${person.name}">`
    : `<span class="${photoClass} initials">${initials(person.name)}</span>`;
}

function renderUserChip() {
  const chip = $("#userChip");
  const person = currentPerson();
  // A single-person household needs no chip (nobody to switch to).
  if (!person || state.people.length <= 1) { chip.hidden = true; return; }
  const av = $("#userAvatar");
  if (person.avatar) av.innerHTML = `<img src="${person.avatar}" alt="">`;
  else av.textContent = initials(person.name);
  $("#userName").textContent = person.name;
  chip.hidden = false;
}

function closeWho() {
  $("#who").hidden = true;
}

function showWho() {
  const box = $("#whoOptions");
  box.innerHTML = "";
  for (const p of state.people) {
    const btn = document.createElement("button");
    btn.className = "who-card";
    btn.innerHTML = `${avatarMarkup(p, "who-photo")}<span class="name">${p.name}</span>`;
    // Already-active profile: just close, no need to re-select or reload.
    btn.onclick = () => (p.id === state.currentUser ? closeWho() : selectUser(p.id));
    box.appendChild(btn);
  }
  $("#who").hidden = false;
}

async function selectUser(id) {
  if (hasPending() && !confirm("Discard unsaved changes?")) return;
  state.currentUser = id;
  localStorage.setItem("currentUser", id);
  // The theme belongs to the person, and this switch doesn't reload — tell the
  // settings panel so it can re-resolve for the newly selected profile.
  window.dispatchEvent(new CustomEvent("userchange", { detail: { id } }));
  closeWho();
  renderUserChip();
  state.accountId = null; // re-default to the newly selected person's account
  await loadAccounts();
  await loadLedger();
}

// --- accounts --------------------------------------------------------------

const isCard = () => state.account?.type === "credit_card";

// Phase 17 / T52 — "All accounts" is a sentinel accountId, never a real one
// (real ids are never written as "__all__"), so every existing accountId
// comparison elsewhere in this file is unaffected by its existence.
const ALL_ACCOUNTS = "__all__";
const isAllAccounts = () => state.accountId === ALL_ACCOUNTS;
const isCardType = (type) => type === "credit_card"; // same rule as isCard(), per-row

// Grouping + ordering for the account <optgroup>s — checking first (the
// common case), then cards, then anything else, each alphabetized within.
const ACCOUNT_GROUP_LABELS = { checking: "Checking", credit_card: "Credit Cards", savings: "Savings", investment: "Investments", loan: "Loans" };
const ACCOUNT_GROUP_ORDER = ["checking", "credit_card", "savings", "investment", "loan"];

// Fill a <select> with the same checking-first, grouped-by-type optgroups the
// account picker uses — also what the uploader's account-override dropdown
// shows, so overriding a guess picks from the same universe switching the
// Ledger's own account does.
// `withAll`: Phase 17 / T52 — only the main `#account` picker offers "All
// accounts"; the import modal's account picker (a second caller of this
// function) must always resolve to one real account to import into.
function renderAccountOptions(sel, accounts, selectedId, { withAll = false } = {}) {
  sel.innerHTML = "";
  if (withAll && accounts.length > 1) {
    const opt = document.createElement("option");
    opt.value = ALL_ACCOUNTS;
    opt.textContent = "All accounts";
    sel.appendChild(opt);
  }
  const groups = new Map();
  for (const a of accounts) {
    const key = a.type || "checking";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const ia = ACCOUNT_GROUP_ORDER.indexOf(a), ib = ACCOUNT_GROUP_ORDER.indexOf(b);
    return (ia === -1 ? ACCOUNT_GROUP_ORDER.length : ia) - (ib === -1 ? ACCOUNT_GROUP_ORDER.length : ib);
  });
  for (const key of keys) {
    const og = document.createElement("optgroup");
    og.label = ACCOUNT_GROUP_LABELS[key] || (key.charAt(0).toUpperCase() + key.slice(1));
    for (const a of groups.get(key)) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  }
  sel.value = selectedId ?? "";
}

// The uploader's fallback when a file's own evidence can't tell which account
// it belongs to: the same "which account does this person mean by default"
// preference loadAccounts() uses to pick what the page opens to.
function preferredAccountId(accounts, owner) {
  const mine = accounts.filter((a) => a.owner === owner);
  const pref =
    mine.find((a) => a.type === "checking") ||
    [...mine].sort((a, b) => (b.txn_count || 0) - (a.txn_count || 0))[0] ||
    [...accounts].sort((a, b) => (b.txn_count || 0) - (a.txn_count || 0))[0];
  return pref?.id ?? null;
}

async function loadAccounts() {
  const { accounts } = await api("/api/accounts");
  // Personal scope: show the current person's accounts plus shared ones.
  const visible = state.currentUser
    ? accounts.filter((a) => a.owner === state.currentUser || a.owner === "shared")
    : accounts;
  state.accounts = visible;

  if (!state.accountId || (!isAllAccounts() && !visible.some((a) => a.id === state.accountId))) {
    state.accountId = preferredAccountId(visible, state.currentUser);
  }
  renderAccountOptions($("#account"), visible, state.accountId, { withAll: true });
  $("#uploadBtn").disabled = visible.length === 0 || isAllAccounts();
}

// --- ledger data + staging -------------------------------------------------

function clearPending() {
  state.edits.clear();
  state.dels.clear();
  state.news = [];
  state.selected.clear();
  state.propagate.clear();
  state.unlink.clear();
  state.delPairs.clear();
  addDraft = freshDraft();
  undo.clear();
}

async function loadLedger() {
  $("#dailyCheck").hidden = true; // stale projection from whatever account was open before

  // Phase 17 / T52 — "All accounts" is a completely separate, read-only
  // path: it never touches state.rows/state.account/the staged-edit maps,
  // so the single-account branch below (and everything rowEl()/render()/
  // applyPending() do with that state) is reached only when it always was.
  // (loadAccounts() sets this too, on person-switch — this also covers the
  // more common case of switching accounts without switching person.)
  $("#uploadBtn").disabled = isAllAccounts() || state.accounts.length === 0;
  $("#singleAccountView").hidden = isAllAccounts();
  $("#allAccountsView").hidden = !isAllAccounts();
  if (isAllAccounts()) {
    clearPending(); // don't carry stale staged edits from whatever account was open before
    await loadAllAccounts();
    return;
  }

  if (!state.accountId) { state.rows = []; state.account = null; clearPending(); resetFilter(); buildFilters(); render(); return; }
  const [{ account, transactions }, transfers] = await Promise.all([
    api(`/api/transactions?account_id=${encodeURIComponent(state.accountId)}`),
    loadTransferIndex(),
  ]);
  state.account = account;
  state.rows = transactions;
  state.transfers = transfers;
  clearPending();
  resetFilter();          // a fresh account starts unfiltered
  buildFilters();         // rebuild category/source checkboxes for this account
  render();
}

// --- "All accounts" (Phase 17 / T52) — read-only, separate from everything
// above. Fetches every visible account's own ledger (each already carries
// its own correct running_balance from the server's per-account branch — no
// single running balance is invented across accounts, same reasoning the
// server comment above `GET /api/transactions` already states), tags each
// row with where it came from, and merges by date. ----------------------

let aaRows = []; // merged rows across every visible account, oldest → newest

async function loadAllAccounts() {
  $("#openingValue").textContent = "—";
  $("#totIn").textContent = "—";
  $("#totOut").textContent = "—";
  const balEl = $("#balance");
  balEl.textContent = "—";
  balEl.classList.remove("neg");
  balEl.title = "Pick one account to see its balance";

  const results = await Promise.all(
    state.accounts.map((a) => api(`/api/transactions?account_id=${encodeURIComponent(a.id)}`))
  );
  aaRows = [];
  for (const { account, transactions } of results) {
    for (const t of transactions) aaRows.push({ ...t, _accountName: account.name, _accountType: account.type });
  }
  aaRows.sort((a, b) => (a.txn_date < b.txn_date ? -1 : a.txn_date > b.txn_date ? 1 : (a.created_at || "").localeCompare(b.created_at || "")));

  const cats = [...new Set(aaRows.map((r) => r.description).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const catSel = $("#aaCategory");
  const prevCat = catSel.value;
  catSel.innerHTML = `<option value="">All categories</option>` + cats.map((c) => `<option${c === prevCat ? " selected" : ""}>${escAA(c)}</option>`).join("");

  renderAllAccounts();
}

const escAA = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function renderAllAccounts() {
  const category = $("#aaCategory").value;
  const q = $("#aaSearch").value.trim().toLowerCase();
  const { from, to } = state.filter;
  const rows = aaRows.filter((r) => {
    if (from && r.txn_date < from) return false;
    if (to && r.txn_date > to) return false;
    if (category && r.description !== category) return false;
    if (q) {
      const hay = `${r.source || ""} ${r.description || ""} ${r.note || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const tbody = $("#aaRows");
  $("#aaEmpty").hidden = rows.length > 0;
  tbody.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const dep = Number(r.deposit) || 0, wd = Number(r.withdrawal) || 0;
    const card = isCardType(r._accountType);
    const amt = dep > 0 ? dep : -wd; // signed, before the per-type flip
    const shownAmt = card ? -amt : amt;
    const bal = card ? round2(-r.running_balance) : r.running_balance;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escAA(r.txn_date)}</td>
      <td class="aa-acct">${escAA(r._accountName)}</td>
      <td>${escAA(r.description)}</td>
      <td>${escAA(r.source)}</td>
      <td class="aa-amt ${shownAmt < 0 ? "neg" : "pos"}" style="text-align:right">${fmt(shownAmt)}</td>
      <td style="text-align:right">${fmt(bal)}</td>`;
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);

  // Summary strip — same shape as the Accounts/Transactions-style sidebar
  // elsewhere in this phase, computed over the FILTERED set.
  const n = rows.length;
  const amounts = rows.map((r) => (Number(r.deposit) || 0) - (Number(r.withdrawal) || 0));
  const income = rows.reduce((a, r) => a + (Number(r.deposit) || 0), 0);
  const spend = rows.reduce((a, r) => a + (Number(r.withdrawal) || 0), 0);
  const largest = n ? Math.max(...amounts.map(Math.abs)) : 0;
  const dates = rows.map((r) => r.txn_date).sort();
  $("#aaStatCount").textContent = String(n);
  $("#aaStatLargest").textContent = n ? fmt(largest) : "—";
  $("#aaStatAvg").textContent = n ? fmt((income + spend) / n) : "—";
  $("#aaStatIncome").textContent = fmt(income);
  $("#aaStatSpend").textContent = fmt(spend);
  $("#aaStatFirst").textContent = dates[0] || "—";
  $("#aaStatLast").textContent = dates[dates.length - 1] || "—";
}

$("#aaCategory").addEventListener("change", renderAllAccounts);
$("#aaSearch").addEventListener("input", renderAllAccounts);

// --- filtering (date window → category → source) ---------------------------

const filterActive = () => {
  const f = state.filter;
  return !!(f.from || f.to || f.categories.size || f.sources.size);
};

function matchesFilter(r) {
  const f = state.filter;
  if (f.from && r.txn_date < f.from) return false;
  if (f.to && r.txn_date > f.to) return false;
  // Within a facet, any checked value matches (OR); facets combine (AND).
  if (f.categories.size && !f.categories.has(r.description || "")) return false;
  if (f.sources.size && !f.sources.has(r.source || "")) return false;
  return true;
}

// The current person's cadence + the paycheck to anchor pay-window math to.
// Resolved fresh on every preset application (the control calls this), so the
// `3paychecks` window follows the latest paycheck as rows are added.
const payAnchor = () => timeframeAnchor(state.rows, {
  person: state.people.find((p) => p.id === state.currentUser),
});

// The shared timeframe control owns the funnel toggle, the "Displaying …" chip,
// the preset <select> and From/To; the Ledger-only Category/Source facets (plus
// Clear and the row count) are appended into its slot, so the filter row looks
// and behaves exactly as it did when all of it lived in this file.
const tf = mountTimeframe($("#timeframe"), {
  context: () => payAnchor(),
  // The chip/panel are page-level (mounted once, outside #singleAccountView),
  // so they stay visible in All-accounts mode too — route the date window to
  // whichever view is live rather than leaving it wired only to render() and
  // silently inert while #allAccountsView is showing.
  onChange: ({ from, to }) => {
    state.filter.from = from; state.filter.to = to;
    if (isAllAccounts()) renderAllAccounts(); else render();
  },
  summaryExtra: () => {
    const n = state.filter.categories.size + state.filter.sources.size;
    return n ? `${n} filter${n === 1 ? "" : "s"}` : "";
  },
});
tf.slot.appendChild($("#ledgerFacets").content);

// A fresh account starts on the default timeframe with no facets selected —
// unless the URL carries a deep-link window/facets (?preset=, ?from=, ?to=,
// ?category=, ?source=), in which case that's the "fresh" state instead.
// Silent: loadLedger renders once afterwards.
function resetFilter() {
  const presetValid = deepLink.preset && PRESETS.some((p) => p.key === deepLink.preset);
  const win = presetValid ? tf.applyPreset(deepLink.preset, { silent: true })
    : (deepLink.from || deepLink.to) ? tf.set({ from: deepLink.from, to: deepLink.to }, { silent: true })
    : tf.applyPreset(DEFAULT_PRESET, { silent: true });
  state.filter = {
    from: win.from, to: win.to,
    categories: new Set(deepLink.categories),
    sources: new Set(deepLink.sources),
  };
}

// Distinct values of a field across the loaded ledger, sorted case-insensitively.
function distinctValues(key) {
  const set = new Set();
  for (const r of state.rows) set.add(r[key] ?? "");
  return [...set].sort((a, b) => cmp(a.toLowerCase(), b.toLowerCase()));
}

// A card can carry hundreds of distinct merchants (vs. a handful of
// categories), which makes an uncapped checkbox list unusable. Cap at `cap`,
// ranked by frequency so the merchants worth filtering on survive the cut,
// but keep anything already checked visible even if it falls outside the cap.
function topValues(key, selected, cap) {
  const counts = new Map();
  for (const r of state.rows) {
    const v = r[key] ?? "";
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  const all = [...counts.keys()];
  if (all.length <= cap) return { values: all.sort((a, b) => cmp(a.toLowerCase(), b.toLowerCase())), omitted: 0 };
  const shown = new Set([...all].sort((a, b) => counts.get(b) - counts.get(a)).slice(0, cap));
  for (const v of selected) shown.add(v);
  return { values: [...shown].sort((a, b) => cmp(a.toLowerCase(), b.toLowerCase())), omitted: all.length - shown.size };
}

const SOURCE_FACET_CAP = 150;

function buildFilters() {
  buildMultiselect("msCategory", "Category", distinctValues("description"), state.filter.categories, 0);
  const { values: sources, omitted } = topValues("source", state.filter.sources, SOURCE_FACET_CAP);
  buildMultiselect("msSource", "Source", sources, state.filter.sources, omitted);
}

// A checkbox dropdown over `values`; checking several matches ANY of them.
// `omitted` (card merchant lists only) prints a note instead of silently
// dropping the rest.
function buildMultiselect(elId, label, values, selected, omitted = 0) {
  const el = $("#" + elId);
  el.innerHTML = "";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ms-btn";
  const relabel = () => {
    btn.textContent = (selected.size ? `${label} (${selected.size})` : label) + " ▾";
    btn.classList.toggle("active", selected.size > 0);
  };
  relabel();

  const panel = document.createElement("div");
  panel.className = "ms-panel";
  panel.hidden = true;
  for (const v of values) {
    const opt = document.createElement("label");
    opt.className = "ms-opt";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selected.has(v);
    cb.addEventListener("change", () => {
      if (cb.checked) selected.add(v); else selected.delete(v);
      relabel();
      render();
    });
    const span = document.createElement("span");
    span.textContent = v === "" ? "(blank)" : v;
    opt.append(cb, span);
    panel.appendChild(opt);
  }
  if (omitted > 0) {
    const note = document.createElement("div");
    note.className = "ms-note";
    note.textContent = `+${omitted} more not shown — narrow by date or category first`;
    panel.appendChild(note);
  }
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = panel.hidden;
    closeAllPanels();
    panel.hidden = !willOpen;
  });
  panel.addEventListener("click", (e) => e.stopPropagation());
  el.append(btn, panel);
}

function closeAllPanels() {
  document.querySelectorAll(".ms-panel").forEach((p) => (p.hidden = true));
}

// --- Balance correction (projected-vs-actual balance for today) ------------

let dcProjected = 0;
// Opened from the "Balance check" button in the header. This used to pop up on
// its own, once per account per calendar day, and it stamped localStorage the
// moment it opened -- so merely seeing it, dismissing it, reloading, or
// switching accounts burned the only chance to use it until the next day. It is
// on-demand now: no gating, no auto-open, available whenever the bank disagrees.
function openBalanceCheck() {
  if (!state.accountId) { toast("Pick an account first"); return; }
  // A bank balance is a daily thing to check; a card's equivalent is a monthly
  // statement, which this flow doesn't model — disabled below rather than
  // faked against a comparison point that doesn't exist for every card yet.
  if (isCard()) { toast("Balance check isn't available on card accounts"); return; }
  dcProjected = computeView().todayBal;
  $("#dcAmount").textContent = fmt(dcProjected);
  $("#dcActual").value = "";
  $("#dcDiff").textContent = "";
  $("#dcApply").disabled = true;
  $("#dailyCheck").hidden = false;
  $("#dcActual").focus();
}
const closeBalanceCheck = () => { $("#dailyCheck").hidden = true; };
const toggleBalanceCheck = () => { if ($("#dailyCheck").hidden) openBalanceCheck(); else closeBalanceCheck(); };
$("#dcClose").addEventListener("click", closeBalanceCheck);
$("#dcActual").addEventListener("input", (e) => {
  const has = e.target.value !== "" && !Number.isNaN(Number(e.target.value));
  const diff = has ? round2(Number(e.target.value) - dcProjected) : 0;
  $("#dcApply").disabled = !has || Math.abs(diff) < 0.01;
  $("#dcDiff").textContent = !has ? ""
    : Math.abs(diff) < 0.01 ? "Matches — nothing to correct."
    : `Bank is ${diff > 0 ? "over" : "short"} by ${fmt(Math.abs(diff))} — Add correction stages an adjustment dated ${TODAY}.`;
});
$("#dcApply").addEventListener("click", () => {
  const diff = round2(Number($("#dcActual").value) - dcProjected);
  if (Math.abs(diff) < 0.01) return;
  const tempId = "new-" + (++tempCounter);
  state.news.push({
    _tempId: tempId, created_at: new Date().toISOString(), txn_date: TODAY,
    description: "Adjustment", source: "Balance correction",
    deposit: diff > 0 ? diff : 0, withdrawal: diff < 0 ? -diff : 0,
  });
  undo.push("1 row added", () => { state.news = state.news.filter((x) => x._tempId !== tempId); render(); }, tempId);
  closeBalanceCheck();
  render();
  toast("Adjustment added — review and Save");
});

// --- bulk selection / edit / delete ----------------------------------------

function updateSelectionUI() {
  // Drop any selections that are no longer visible (e.g. after filtering).
  const shownIds = new Set(state._shown.map((r) => r._id));
  for (const id of [...state.selected]) if (!shownIds.has(id)) state.selected.delete(id);

  const n = state.selected.size;
  $("#bulkBar").hidden = n === 0;
  $("#bulkCount").textContent = `${n} selected`;
  const sa = $("#selectAll");
  sa.checked = n > 0 && n === state._shown.length;
  sa.indeterminate = n > 0 && n < state._shown.length;
  document.querySelectorAll('#rows tr[data-id]').forEach((tr) => {
    const sel = state.selected.has(tr.dataset.id);
    const cb = tr.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = sel;
    tr.classList.toggle("row-selected", sel);
  });
}

// Stage the same field=value across every selected row (edits, or new-row fields).
function bulkSetField(field, value) {
  const ids = [...state.selected];
  const before = ids.map((id) => {
    const nw = state.news.find((x) => x._tempId === id);
    return nw ? { id, isNew: true, had: field in nw, value: nw[field] }
      : { id, isNew: false, had: state.edits.has(id) && field in (state.edits.get(id) || {}), value: (state.edits.get(id) || {})[field] };
  });
  for (const id of ids) {
    const nw = state.news.find((x) => x._tempId === id);
    if (nw) nw[field] = value;
    else { const e = state.edits.get(id) || {}; e[field] = value; state.edits.set(id, e); }
  }
  undo.push(`${ids.length} row${ids.length === 1 ? "" : "s"} bulk-edited`, () => {
    for (const b of before) {
      if (b.isNew) {
        const nw = state.news.find((x) => x._tempId === b.id);
        if (nw) { if (b.had) nw[field] = b.value; else delete nw[field]; }
      } else {
        const e = state.edits.get(b.id);
        if (!e) continue;
        if (b.had) e[field] = b.value; else { delete e[field]; if (Object.keys(e).length === 0) state.edits.delete(b.id); }
      }
    }
    render();
  });
  render();
}

function bulkDelete() {
  const ids = [...state.selected];
  const before = ids.map((id) => ({
    id,
    isNew: String(id).startsWith("new-"),
    newRow: state.news.find((x) => x._tempId === id),
    hadEdits: state.edits.has(id), editsValue: state.edits.get(id),
  }));
  for (const id of ids) {
    if (String(id).startsWith("new-")) state.news = state.news.filter((x) => x._tempId !== id);
    else { state.dels.add(id); state.edits.delete(id); }
  }
  state.selected.clear();
  undo.push(`${ids.length} row${ids.length === 1 ? "" : "s"} deleted`, () => {
    for (const b of before) {
      if (b.isNew) { if (b.newRow) state.news.push(b.newRow); continue; }
      state.dels.delete(b.id);
      if (b.hadEdits) state.edits.set(b.id, b.editsValue); else state.edits.delete(b.id);
    }
    render();
  });
  render();
}

// Show the value input appropriate to the chosen bulk field.
function renderBulkValue() {
  const field = $("#bulkField").value;
  const wrap = $("#bulkValueWrap");
  wrap.innerHTML = "";
  $("#bulkApply").disabled = !field;
  if (!field) return;
  const inp = document.createElement("input");
  inp.id = "bulkValue";
  if (field === "txn_date") inp.type = "date";
  else if (field === "deposit" || field === "withdrawal") { inp.type = "number"; inp.step = "0.01"; inp.min = "0"; inp.placeholder = "0.00"; }
  else { inp.type = "text"; if (field === "description") inp.setAttribute("list", "categories"); inp.placeholder = field === "description" ? "Category" : "Source / Recipient"; }
  wrap.appendChild(inp);
}

// Merge staged changes over the loaded rows, then recompute the running balance
// (oldest → newest) so the preview reflects unsaved edits. Deleted rows are kept
// for display (struck-through) but excluded from the balance.
function computeView() {
  const rows = [];
  for (const r of state.rows) {
    if (state.dels.has(r.id)) { rows.push({ ...r, _id: r.id, _deleted: true }); continue; }
    const e = state.edits.get(r.id);
    rows.push({ ...r, ...(e || {}), _id: r.id, _edited: !!e });
  }
  for (const n of state.news) rows.push({ ...n, _id: n._tempId, _new: true });

  const live = rows
    .filter((r) => !r._deleted)
    .sort(byDate);
  const winTo = state.filter?.to || ""; // end of the selected timeframe ("" = open-ended)
  let bal = Number(state.account?.opening_balance) || 0;
  let deposits = 0, withdrawals = 0, todayBal = bal, windowEndBal = bal;
  const balById = new Map();
  for (const t of live) {
    const d = Number(t.deposit) || 0, w = Number(t.withdrawal) || 0;
    deposits += d; withdrawals += w; bal = round2(bal + d - w);
    balById.set(t._id, bal);
    if (t.txn_date <= TODAY) todayBal = bal;          // running balance as of today
    if (!winTo || t.txn_date <= winTo) windowEndBal = bal; // running balance as of the window's end
  }
  return { rows, balById, totals: { deposits: round2(deposits), withdrawals: round2(withdrawals) }, endBal: round2(bal), todayBal, windowEndBal: round2(windowEndBal) };
}

// Debt is stored as a negative balance (decision #22); it displays positive
// everywhere outside the stored value itself. Checking passes through
// unchanged, so this is the only place the flip needs to happen.
const dispBal = (b) => (isCard() ? round2(-b) : b);

function relabelForAccountType() {
  const card = isCard();
  $("#hDep").textContent = card ? "Credit −" : "Deposit +";
  $("#hWd").textContent = card ? "Charge +" : "Withdrawal −";
  $("#hBal").textContent = card ? "Owed" : "Balance";
  $("#lblIn").textContent = card ? "Credits" : "Deposits";
  $("#lblOut").textContent = card ? "Charges" : "Withdrawals";
  $("#lblBal").textContent = card ? "Owed" : "Balance";
  $("#bfDep").textContent = card ? "Credit" : "Deposit";
  $("#bfWd").textContent = card ? "Charge" : "Withdrawal";
  const ob = Number(state.account?.opening_balance) || 0;
  $("#openingLabel").textContent = card ? "Opening owed" : "Opening balance";
  $("#openingValue").textContent = state.account ? fmt(card ? -ob : ob) : "—";
}

function render() {
  const { rows, balById, totals, windowEndBal } = computeView();
  const active = filterActive();
  const shown = active ? rows.filter(matchesFilter) : rows;

  relabelForAccountType();

  const tbody = $("#rows");
  tbody.innerHTML = "";
  $("#empty").hidden = rows.length > 0;
  // Oldest → newest (top to bottom). Each row keeps its TRUE running balance
  // (computed over the whole ledger in computeView), so filtering never distorts it.
  // Build all rows in a fragment and attach once (one reflow instead of N).
  const display = [...shown].sort(byDate);
  const build = state.lowPower ? rowElLP : rowEl;
  const frag = document.createDocumentFragment();
  for (const r of display) frag.appendChild(build(r, dispBal(balById.get(r._id))));
  tbody.appendChild(frag);
  renderAddRow();

  // Deposits/Withdrawals reflect the filtered view (e.g. total for a category);
  // Balance is the running balance as of the end of the selected timeframe
  // (the date window's "to"), so it varies with the timeframe like the totals do.
  // It follows the date window only — category/source filters don't move it,
  // since a point-in-time balance always includes every account transaction up
  // to that date.
  const shownTotals = active
    ? shown.filter((r) => !r._deleted).reduce((t, r) => ({
        deposits: round2(t.deposits + (Number(r.deposit) || 0)),
        withdrawals: round2(t.withdrawals + (Number(r.withdrawal) || 0)),
      }), { deposits: 0, withdrawals: 0 })
    : totals;
  $("#totIn").textContent = fmt(shownTotals.deposits);
  $("#totOut").textContent = fmt(shownTotals.withdrawals);
  const balEl = $("#balance");
  const endBal = dispBal(windowEndBal);
  balEl.textContent = fmt(endBal);
  // Negative is the attention-worthy state either way: overdrawn checking, or
  // an overpaid card (the raw balance crossed back above zero).
  balEl.classList.toggle("neg", endBal < 0);
  balEl.title = state.filter?.to
    ? `${isCard() ? "Owed" : "Balance"} as of ${state.filter.to}`
    : isCard() ? "Current amount owed" : "Current end balance";

  $("#fClear").hidden = !active;
  $("#fCount").textContent = active ? `showing ${shown.length} of ${rows.length}` : "";
  state._shown = shown;
  updateSelectionUI();
  renderControls();
  tf.refreshSummary();   // the chip also reports the Ledger-only facet count
}


function rowEl(row, bal) {
  const tr = document.createElement("tr");
  tr.dataset.id = row._id;
  if (row._deleted) tr.className = "to-delete";
  else if (row._new) tr.className = "new-row";
  else if (row._edited) tr.className = "edited";
  if (state.selected.has(row._id)) tr.classList.add("row-selected");
  // `bal` is already display-adjusted (dispBal) — negative means overdrawn on
  // checking, overpaid on a card. Both are the attention-worthy state.
  if (!row._deleted && bal < 0) tr.classList.add("neg-row");

  const checkTd = document.createElement("td");
  checkTd.className = "col-check";
  const chk = document.createElement("input");
  chk.type = "checkbox";
  chk.checked = state.selected.has(row._id);
  chk.addEventListener("change", () => {
    if (chk.checked) state.selected.add(row._id); else state.selected.delete(row._id);
    updateSelectionUI();
  });
  checkTd.appendChild(chk);
  tr.appendChild(checkTd);

  const dis = !!row._deleted;
  tr.appendChild(dateCell(row, dis));
  tr.appendChild(cell("text", row.description, "description", "col-cat", "categories", "Category", dis));
  tr.appendChild(cell("text", row.source, "source", "", null, "Source / Recipient", dis));
  tr.appendChild(cell("number", row.deposit || "", "deposit", "num col-dep", null, "", dis));
  tr.appendChild(cell("number", row.withdrawal || "", "withdrawal", "num col-wd", null, "", dis));
  tr.appendChild(amountCell(row, dis)); // phone-only column (CSS-gated); editable

  const balTd = document.createElement("td");
  balTd.className = "bal" + (bal < 0 ? " neg" : "");
  balTd.textContent = row._deleted ? "—" : fmt(bal);
  if (!row._deleted && bal < 0) balTd.title = isCard() ? "You've overpaid as of here" : "Balance goes negative here";
  tr.appendChild(balTd);

  const act = document.createElement("td");
  act.className = "row-actions";
  const badge = rowPairBadge(row);
  if (badge) act.appendChild(badge);
  const btn = document.createElement("button");
  btn.className = "del" + (row._deleted ? " restore" : "");
  btn.title = row._deleted ? "Restore" : "Delete";
  btn.textContent = row._deleted ? "↺" : "×";
  btn.onclick = () => toggleDelete(row);
  act.appendChild(btn);
  tr.appendChild(act);

  // Stage each edit on change (blur/enter) — not on every keystroke.
  tr.querySelectorAll("input[data-field]").forEach((inp) => {
    inp.addEventListener("change", () => stageEdit(row, inp.dataset.field, inp.value));
  });
  return tr;
}

function cell(type, value, field, cls = "", list = null, placeholder = "", disabled = false) {
  const td = document.createElement("td");
  if (cls) td.className = cls;
  const inp = document.createElement("input");
  inp.type = type;
  inp.value = value ?? "";
  if (placeholder) inp.placeholder = placeholder;
  if (list) inp.setAttribute("list", list);
  if (type === "number") { inp.step = "0.01"; inp.min = "0"; }
  if (disabled) inp.disabled = true;
  inp.dataset.field = field;
  td.appendChild(inp);
  return td;
}

function applyStage(row, field, value) {
  if (row._new) {
    const n = state.news.find((x) => x._tempId === row._id);
    if (n) n[field] = value;
  } else {
    const e = state.edits.get(row._id) || {};
    e[field] = value;
    state.edits.set(row._id, e);
    askPropagate(row._id, field);
  }
}

// The staged value of one field, and whether it was staged at all — "not
// staged" is its own state (falls back to server truth), distinct from any
// value, so undo can tell "revert to untouched" from "revert to a prior edit".
function captureField(id, field, isNew) {
  if (isNew) {
    const n = state.news.find((x) => x._tempId === id);
    return { had: n ? field in n : false, value: n ? n[field] : undefined };
  }
  const e = state.edits.get(id);
  return { had: !!(e && field in e), value: e ? e[field] : undefined };
}
function restoreField(id, field, isNew, snap) {
  if (isNew) {
    const n = state.news.find((x) => x._tempId === id);
    if (!n) return;
    if (snap.had) n[field] = snap.value; else delete n[field];
    return;
  }
  const e = state.edits.get(id);
  if (!e) return;
  if (snap.had) e[field] = snap.value;
  else { delete e[field]; if (Object.keys(e).length === 0) state.edits.delete(id); }
}

// Normal-grid date cell: the native <input type=date> for editing (hidden on
// phones via CSS) plus a compact abbreviated span shown only on phones.
function dateCell(row, disabled) {
  const td = document.createElement("td");
  td.className = "col-date";
  const inp = document.createElement("input");
  inp.type = "date";
  inp.className = "date-native";
  inp.value = row.txn_date ?? "";
  inp.dataset.field = "txn_date";
  if (disabled) inp.disabled = true;
  const abbr = document.createElement("span");
  abbr.className = "date-abbr";
  abbr.textContent = fmtDateAbbr(row.txn_date);
  td.append(inp, abbr);
  return td;
}

// Signed "Amount" cell (deposit − withdrawal) for the normal grid. Hidden on
// desktop, shown on phones; editing it stages deposit/withdrawal (see stageEdit).
function amountCell(row, disabled) {
  const amt = (Number(row.deposit) || 0) - (Number(row.withdrawal) || 0);
  const td = document.createElement("td");
  td.className = "num col-amt" + (amt > 0 ? " pos" : amt < 0 ? " neg" : "");
  const inp = document.createElement("input");
  inp.type = "number";
  inp.step = "0.01"; // no min: negative = withdrawal
  inp.value = amt !== 0 ? amt : "";
  inp.dataset.field = "amount";
  if (disabled) inp.disabled = true;
  td.appendChild(inp);
  return td;
}

function stageEdit(row, field, value) {
  const isNew = !!row._new;
  if (field === "amount") {
    // Phone "Amount" column: one signed field → deposit (≥0) or withdrawal (<0).
    const beforeDep = captureField(row._id, "deposit", isNew);
    const beforeWd = captureField(row._id, "withdrawal", isNew);
    const a = Number(value) || 0;
    applyStage(row, "deposit", a > 0 ? a : 0);
    applyStage(row, "withdrawal", a < 0 ? -a : 0);
    undo.push("1 edit", () => {
      restoreField(row._id, "deposit", isNew, beforeDep);
      restoreField(row._id, "withdrawal", isNew, beforeWd);
      render();
    });
  } else {
    const before = captureField(row._id, field, isNew);
    applyStage(row, field, value);
    undo.push("1 edit", () => { restoreField(row._id, field, isNew, before); render(); });
  }
  render();
}

function toggleDelete(row) { toggleDeleteById(row._id); }

async function toggleDeleteById(id) {
  if (String(id).startsWith("new-")) {
    // Undoes the matching staged add outright (if it's still the most recent
    // action) rather than leaving that undo entry to later replay against a
    // row that no longer exists.
    undo.reconcile(id);
    state.news = state.news.filter((x) => x._tempId !== id);
  } else if (state.dels.has(id)) {
    // Un-deleting: if this is undoing the most recent delete, replay its own
    // restore (brings back edits/propagate/unlink the delete wiped) instead
    // of just dropping the dels flag.
    if (!undo.reconcile(id)) {
      state.dels.delete(id);
      state.delPairs.delete(id);
    }
  } else {
    if (!(await askDeletePair(id))) return;
    const before = {
      hadEdits: state.edits.has(id), editsValue: state.edits.get(id),
      hadPropagate: state.propagate.has(id), hadUnlink: state.unlink.has(id),
    };
    state.dels.add(id);
    state.edits.delete(id); // pending edits on a to-be-deleted row are moot
    state.propagate.delete(id);
    state.unlink.delete(id);
    undo.push("1 row deleted", () => {
      state.dels.delete(id);
      if (before.hadEdits) state.edits.set(id, before.editsValue);
      if (before.hadPropagate) state.propagate.add(id);
      if (before.hadUnlink) state.unlink.add(id);
      render();
    }, id);
  }
  render();
}

// --- Low-power renderer: text cells, edit-on-demand ------------------------
// Same data, totals, flags, and staging as the normal grid — but each cell is
// plain TEXT that becomes a single <input> only while you're editing it. That
// removes the thousands of always-live inputs that strain weaker machines.
// Events are delegated on #rows (see init), so there are no per-row listeners.

// The staged-or-original value of one field (what computeView would show).
function stagedValue(id, field) {
  if (String(id).startsWith("new-")) { const n = state.news.find((x) => x._tempId === id); return n ? n[field] : ""; }
  const e = state.edits.get(id); if (e && field in e) return e[field];
  const r = state.rows.find((x) => x.id === id); return r ? r[field] : "";
}

function stageEditRaw(id, field, value) {
  const isNew = String(id).startsWith("new-");
  const before = captureField(id, field, isNew);
  if (isNew) { const n = state.news.find((x) => x._tempId === id); if (n) n[field] = value; }
  else {
    const e = state.edits.get(id) || {}; e[field] = value; state.edits.set(id, e);
    askPropagate(id, field);
  }
  undo.push("1 edit", () => { restoreField(id, field, isNew, before); render(); });
}

function textCell(row, field, type, cls, list, placeholder) {
  const td = document.createElement("td");
  td.className = "tcell" + (cls ? " " + cls : "");
  td.dataset.field = field;
  td.dataset.type = type;
  if (list) td.dataset.list = list;
  const raw = row[field];
  const text = type === "number" ? (Number(raw) > 0 ? fmt(raw) : "") : (raw ? String(raw) : "");
  if (text === "") { td.textContent = placeholder || ""; td.classList.add("empty"); }
  else td.textContent = text;
  return td;
}

function rowElLP(row, bal) {
  const tr = document.createElement("tr");
  tr.dataset.id = row._id;
  if (row._deleted) tr.className = "to-delete";
  else if (row._new) tr.className = "new-row";
  else if (row._edited) tr.className = "edited";
  if (state.selected.has(row._id)) tr.classList.add("row-selected");
  if (!row._deleted && bal < 0) tr.classList.add("neg-row");

  const checkTd = document.createElement("td");
  checkTd.className = "col-check";
  const chk = document.createElement("input");
  chk.type = "checkbox";
  chk.checked = state.selected.has(row._id); // change handled by delegation
  checkTd.appendChild(chk);
  tr.appendChild(checkTd);

  // Date cell: full value + abbreviated span (CSS swaps them by screen size);
  // stays a click-to-edit tcell.
  const dTd = document.createElement("td");
  dTd.className = "tcell col-date";
  dTd.dataset.field = "txn_date";
  dTd.dataset.type = "date";
  if (row.txn_date) {
    const full = document.createElement("span"); full.className = "date-full"; full.textContent = row.txn_date;
    const abbr = document.createElement("span"); abbr.className = "date-abbr"; abbr.textContent = fmtDateAbbr(row.txn_date);
    dTd.append(full, abbr);
  } else { dTd.textContent = "Date"; dTd.classList.add("empty"); }
  tr.appendChild(dTd);
  tr.appendChild(textCell(row, "description", "text", "col-cat", "categories", "Category"));
  tr.appendChild(textCell(row, "source", "text", "", null, "Source / Recipient"));
  tr.appendChild(textCell(row, "deposit", "number", "num col-dep", null, ""));
  tr.appendChild(textCell(row, "withdrawal", "number", "num col-wd", null, ""));

  // Phone-only "Amount" text cell (signed); edit-on-demand handles field "amount".
  const amt = (Number(row.deposit) || 0) - (Number(row.withdrawal) || 0);
  const amtTd = document.createElement("td");
  amtTd.className = "tcell num col-amt" + (amt > 0 ? " pos" : amt < 0 ? " neg" : "");
  amtTd.dataset.field = "amount";
  amtTd.dataset.type = "number";
  if (amt === 0) { amtTd.textContent = ""; amtTd.classList.add("empty"); }
  else amtTd.textContent = fmt(amt);
  tr.appendChild(amtTd);

  const balTd = document.createElement("td");
  balTd.className = "bal" + (bal < 0 ? " neg" : "");
  balTd.textContent = row._deleted ? "—" : fmt(bal);
  if (!row._deleted && bal < 0) balTd.title = isCard() ? "You've overpaid as of here" : "Balance goes negative here";
  tr.appendChild(balTd);

  const act = document.createElement("td");
  act.className = "row-actions";
  const badge = rowPairBadge(row);
  if (badge) act.appendChild(badge);
  const btn = document.createElement("button");
  btn.className = "del" + (row._deleted ? " restore" : "");
  btn.title = row._deleted ? "Restore" : "Delete";
  btn.textContent = row._deleted ? "↺" : "×"; // click handled by delegation
  act.appendChild(btn);
  tr.appendChild(act);
  return tr;
}

/**
 * The pairing badge for one grid row, staged decisions included — the badge has
 * to show what the row WILL be after Save, not what it is on disk, or the
 * preview the whole staging model exists to provide stops at pairs.
 */
function rowPairBadge(row) {
  if (row._new) {
    if (!row._mirror) return null;
    const el = document.createElement("span");
    el.className = "pair-badge paired staged";
    el.textContent = "↔";
    el.title = `Will be paired with a new row on ${row._mirror.toAccountName} when you Save.`;
    return el;
  }
  const el = pairBadge(row, { account: state.account, index: state.transfers, accountById: accountById() });
  if (!el) return null;
  if (state.unlink.has(row._id) || (state.dels.has(row._id) && !state.delPairs.has(row._id))) {
    el.className = "pair-badge unpaired staged";
    el.textContent = "⚠";
    el.title = "Will be unlinked on Save, leaving both ends visibly unpaired.";
  } else if (state.propagate.has(row._id)) {
    el.classList.add("staged");
    el.title = "Both ends will be updated on Save.\n\n" + el.title;
  } else if (state.delPairs.has(row._id)) {
    el.classList.add("staged");
    el.title = "The whole transfer will be deleted on Save.\n\n" + el.title;
  }
  return el;
}

// Upgrade a text cell to an input; commit on blur / Enter / Tab, cancel on Esc.
function beginEdit(td) {
  const existing = td.querySelector("input");
  if (existing) { existing.focus(); return; }
  const tr = td.closest("tr");
  if (!tr || tr.classList.contains("to-delete")) return;
  const id = tr.dataset.id, field = td.dataset.field, type = td.dataset.type;
  const inp = document.createElement("input");
  inp.type = type;
  // Amount is signed (negative = withdrawal), so it gets no min; others are ≥0.
  if (type === "number") { inp.step = "0.01"; if (field !== "amount") inp.min = "0"; }
  if (td.dataset.list) inp.setAttribute("list", td.dataset.list);
  if (field === "amount") {
    const a = (Number(stagedValue(id, "deposit")) || 0) - (Number(stagedValue(id, "withdrawal")) || 0);
    inp.value = a !== 0 ? a : "";
  } else {
    const v = stagedValue(id, field);
    inp.value = type === "number" ? (Number(v) > 0 ? v : "") : (v ?? "");
  }
  td.textContent = "";
  td.classList.remove("empty");
  td.appendChild(inp);
  inp.focus();
  if (inp.select) inp.select();

  let done = false;
  inp.addEventListener("blur", () => { if (!done) { done = true; commitEdit(id, field, inp.value, null); } });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
    else if (e.key === "Escape") { done = true; render(); }
    else if (e.key === "Tab") { e.preventDefault(); done = true; commitEdit(id, field, inp.value, e.shiftKey ? "prev" : "next"); }
  });
}

function commitEdit(id, field, value, advance) {
  if (field === "amount") {
    // Signed amount → deposit (≥0) / withdrawal (<0); only stage if it changed.
    const a = Number(value) || 0;
    const cur = (Number(stagedValue(id, "deposit")) || 0) - (Number(stagedValue(id, "withdrawal")) || 0);
    if (a !== cur) { stageEditRaw(id, "deposit", a > 0 ? a : 0); stageEditRaw(id, "withdrawal", a < 0 ? -a : 0); }
  } else if (String(value) !== String(stagedValue(id, field) ?? "")) {
    stageEditRaw(id, field, value);
  }
  render(); // cheap in text mode; keeps balances/totals/filter/order correct
  if (advance) advanceEdit(id, field, advance);
}

// After a re-render, open the next/previous editable cell for keyboard flow.
function advanceEdit(id, field, dir) {
  // Skip columns hidden by CSS (Amount on desktop; Category/Deposit/Withdrawal on
  // phone) so Tab never lands on an invisible cell. offsetParent is null when hidden.
  const cells = [...document.querySelectorAll('#rows tr:not(.to-delete) td.tcell')]
    .filter((c) => c.offsetParent !== null);
  const idx = cells.findIndex((c) => c.closest("tr").dataset.id === id && c.dataset.field === field);
  if (idx === -1) return;
  const next = cells[idx + (dir === "prev" ? -1 : 1)];
  if (next) beginEdit(next);
}

// --- T34: paired transfers -------------------------------------------------
//
// Every one of these asks BEFORE staging and stages the ANSWER, so a pairing
// decision discards with Discard like any other pending change. None of them
// writes. The one rule they all enforce: declining leaves a VISIBLY UNPAIRED
// row — never a pair whose two halves disagree.

// The three questions themselves (mirror a new row / propagate an edit /
// delete both ends) live in pairing.js now, shared with This Paycheck — see
// its own header. What stays here is wiring them to THIS page's state: which
// account is in view, and where the staged answer goes.

/** Offer to mirror a brand-new payment. Works from either side of a movement:
 * a checking row names its card via `source`; a card row needs the person to
 * pick which checking account it left. */
async function askMirrorForNewForView(draft) {
  const opts = { account: state.account, accounts: state.accounts, readOnly: state.transfers.readOnly };
  return state.account?.type === "credit_card" ? askMirrorForNewFromCard(draft, opts) : askMirrorForNew(draft, opts);
}

async function askPropagate(id, field) {
  if (state.propagate.has(id) || state.unlink.has(id)) return; // asked already
  const row = state.rows.find((r) => r.id === id);
  const merged = { ...row, ...(state.edits.get(id) || {}) };
  const choice = await askPropagateField({ row, merged, field, index: state.transfers, readOnly: state.transfers.readOnly });
  if (choice === "both") state.propagate.add(id);
  else if (choice === "unlink") state.unlink.add(id);
  else if (choice === "cancel") state.edits.delete(id); // Undo: drop the staged edit, re-read from the server copy.
  render();
}

/** Deleting one end of a movement: take both, or leave the survivor unpaired. */
async function askDeletePair(id) {
  const row = state.rows.find((r) => r.id === id);
  const choice = await askDeletePairGroup({ row, index: state.transfers, readOnly: state.transfers.readOnly });
  if (choice === "cancel") return false;
  if (choice === "both") state.delPairs.add(id);
  return true;
}

// --- add row ---------------------------------------------------------------

const freshDraft = () => ({ txn_date: new Date().toISOString().slice(0, 10), description: "", source: "", deposit: "", withdrawal: "" });
let addDraft = freshDraft();
let tempCounter = 0;

function renderAddRow() {
  const foot = $("#addFoot");
  foot.innerHTML = "";
  const tr = document.createElement("tr");
  tr.className = "add";
  tr.appendChild(document.createElement("td")); // checkbox column spacer
  const mk = (type, key, cls = "", list = null, placeholder = "") => {
    const td = document.createElement("td");
    if (cls) td.className = cls;
    const inp = document.createElement("input");
    inp.type = type; inp.value = addDraft[key]; inp.placeholder = placeholder;
    if (list) inp.setAttribute("list", list);
    if (type === "number") { inp.step = "0.01"; inp.min = "0"; }
    inp.addEventListener("input", () => (addDraft[key] = inp.value));
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") stageAdd(); });
    td.appendChild(inp); return td;
  };
  tr.appendChild(mk("date", "txn_date", "col-date"));
  tr.appendChild(mk("text", "description", "col-cat", "categories", "Category"));
  tr.appendChild(mk("text", "source", "", null, "Source / Recipient"));
  tr.appendChild(mk("number", "deposit", "num col-dep", null, "0.00"));
  tr.appendChild(mk("number", "withdrawal", "num col-wd", null, "0.00"));

  // Phone-only Amount input: a single signed field feeding deposit/withdrawal.
  const amtTd = document.createElement("td");
  amtTd.className = "num col-amt";
  const amtInp = document.createElement("input");
  amtInp.type = "number"; amtInp.step = "0.01"; amtInp.placeholder = "0.00";
  amtInp.value = (Number(addDraft.deposit) || 0) - (Number(addDraft.withdrawal) || 0) || "";
  amtInp.addEventListener("input", () => {
    const a = Number(amtInp.value) || 0;
    addDraft.deposit = a > 0 ? a : "";
    addDraft.withdrawal = a < 0 ? -a : "";
  });
  amtInp.addEventListener("keydown", (e) => { if (e.key === "Enter") stageAdd(); });
  amtTd.appendChild(amtInp);
  tr.appendChild(amtTd);

  // Balance column: the balance-check trigger, in line with the add form.
  const balTd = document.createElement("td");
  balTd.className = "col-bal"; // .num only right-aligns inputs; this cell holds a button
  const chk = document.createElement("button");
  chk.type = "button";
  chk.className = "btn ghost bal-check";
  chk.textContent = "Check";
  if (isCard()) {
    chk.disabled = true;
    chk.title = "Balance check isn't available on card accounts — reconcile against your statement instead";
  } else {
    chk.title = "Compare today's projected balance to your bank and add a correction";
  }
  chk.onclick = toggleBalanceCheck;
  balTd.appendChild(chk);
  tr.appendChild(balTd);

  const act = document.createElement("td");
  act.className = "row-actions";
  const add = document.createElement("button");
  add.className = "btn"; add.textContent = "Add"; add.style.padding = "5px 10px";
  add.onclick = stageAdd;
  act.appendChild(add);
  tr.appendChild(act);
  foot.appendChild(tr);
}

async function stageAdd() {
  if (!addDraft.txn_date) return toast("Date is required");
  if (!addDraft.deposit && !addDraft.withdrawal) return toast("Enter a deposit or withdrawal");
  const draft = { _tempId: "new-" + (++tempCounter), created_at: new Date().toISOString(), ...addDraft };
  const mirror = await askMirrorForNewForView(draft);
  if (mirror === "cancel") return;          // the draft stays in the add row
  if (mirror) draft._mirror = mirror;
  state.news.push(draft);
  undo.push("1 row added", () => { state.news = state.news.filter((x) => x._tempId !== draft._tempId); render(); }, draft._tempId);
  addDraft = freshDraft();
  render();
  toast(mirror ? `Row + mirror on ${mirror.toAccountName} added (unsaved)` : "Row added (unsaved)");
}

// --- save / discard --------------------------------------------------------

const pendingCount = () => state.edits.size + state.dels.size + state.news.length;
const hasPending = () => pendingCount() > 0;

function renderControls() {
  const n = pendingCount();
  const save = $("#saveBtn");
  save.disabled = n === 0;
  save.textContent = n ? `Save (${n})` : "Save";
  $("#discardBtn").hidden = n === 0;
  $("#undoBtn").hidden = !undo.canUndo();
  const note = $("#dirtyNote");
  note.hidden = n === 0;
  // Pair work lands on an account you are NOT looking at, so the only place it
  // can be seen before Save is here. Spelling it out is the difference between
  // "I added a payment" and "I added a payment and a row on the Apple Card".
  const mirrors = state.news.filter((x) => x._mirror);
  const bits = [];
  if (mirrors.length) {
    const where = [...new Set(mirrors.map((m) => m._mirror.toAccountName))].join(", ");
    bits.push(`${mirrors.length} mirrored row${mirrors.length === 1 ? "" : "s"} on ${where}`);
  }
  if (state.propagate.size) bits.push(`${state.propagate.size} paired edit${state.propagate.size === 1 ? "" : "s"} will update both ends`);
  if (state.unlink.size) bits.push(`${state.unlink.size} pair${state.unlink.size === 1 ? "" : "s"} will be unlinked`);
  if (state.delPairs.size) bits.push(`${state.delPairs.size} whole transfer${state.delPairs.size === 1 ? "" : "s"} will be deleted`);
  note.textContent = bits.length ? `unsaved changes · ${bits.join(" · ")}` : "unsaved changes";
}

async function applyPending() {
  if (!hasPending()) return;
  const n = pendingCount();
  $("#saveBtn").disabled = true;
  try {
    for (const nr of state.news) {
      const parent = {
        account_id: state.accountId, txn_date: nr.txn_date,
        description: nr.description, source: nr.source,
        deposit: Number(nr.deposit) || 0, withdrawal: Number(nr.withdrawal) || 0,
      };
      if (!nr._mirror) {
        await api("/api/transactions", { method: "POST", body: parent });
        continue;
      }
      // One call, one SQLite transaction: both ends land or neither does. A
      // sequential POST + POST can leave the other side missing if the second
      // call fails, which is a payment that came out of one account and
      // arrived nowhere — exactly the state T37 assertion #3 exists to catch.
      const transferId = newTransferId();
      const plan = state.account?.type === "credit_card"
        ? mirrorPlanFromCard({ ...parent }, { account: state.account, accounts: state.accounts, toAccountId: nr._mirror.toAccountId, transferId })
        : mirrorPlan({ ...parent }, { account: state.account, accounts: state.accounts, transferId });
      if (!plan.ok) throw new Error(`can't mirror onto ${nr._mirror.toAccountName}: ${plan.why}`);
      await api("/api/transfers", { method: "POST", body: { transfer_id: transferId, creates: [parent, plan.draft] } });
    }
    for (const [id, fields] of state.edits) {
      const row = state.rows.find((r) => r.id === id);
      const tid = row?.transfer_id;
      if (tid && state.propagate.has(id)) {
        // Date / amount travel to every end; the rest is this row's own content.
        const merged = { ...row, ...fields };
        const body = {};
        if ("txn_date" in fields) body.txn_date = merged.txn_date;
        if ("deposit" in fields || "withdrawal" in fields) {
          body.amount = Math.abs(signed({ deposit: Number(merged.deposit) || 0, withdrawal: Number(merged.withdrawal) || 0 }));
        }
        if (Object.keys(body).length) await api(`/api/transfers/${encodeURIComponent(tid)}`, { method: "PATCH", body });
        const own = {};
        for (const k of ["description", "source", "note"]) if (k in fields) own[k] = fields[k];
        if (Object.keys(own).length) await api(`/api/transactions/${id}`, { method: "PATCH", body: own });
        continue;
      }
      await api(`/api/transactions/${id}`, { method: "PATCH", body: fields });
      // Declined propagation: break the link rather than leave two ends that
      // disagree. Both rows become visibly unpaired, which is auditable.
      if (tid && state.unlink.has(id)) {
        await api(`/api/transfers/${encodeURIComponent(tid)}/link`, { method: "DELETE" });
      }
    }
    for (const id of state.dels) {
      const row = state.rows.find((r) => r.id === id);
      const tid = row?.transfer_id;
      if (tid && state.delPairs.has(id)) {
        await api(`/api/transfers/${encodeURIComponent(tid)}`, { method: "DELETE" });
        continue;
      }
      await api(`/api/transactions/${id}`, { method: "DELETE" });
      // The survivor would otherwise sit in a one-row group, which reads as
      // paired. Unlink it so it shows as unpaired, which is what it is.
      if (tid) await api(`/api/transfers/${encodeURIComponent(tid)}/link`, { method: "DELETE" });
    }
    await loadAccounts();
    await loadLedger(); // clears pending + re-renders from the server
    loadSyncStatus();   // saved edits are now unpublished → reveal Publish
    toast(`Saved ${n} change${n === 1 ? "" : "s"}`);
  } catch (err) {
    toast("Error saving: " + err.message);
    renderControls(); // re-enable Save so the user can retry
  }
}

function discardPending() {
  if (!hasPending()) return;
  clearPending();
  render();
  toast("Changes discarded");
}

// --- statement upload + review modal ----------------------------------------
//
// One button for every account type — the old split (a checking-only uploader
// here, a card-only one on This Paycheck's Credit subtab) made you pick the
// right page before you'd even picked the file. Now the file picks the
// account: `guessAccount` reads the statement's header (never the filename —
// see its own comment) to find the issuer, narrows to the household accounts
// of the matching type, and uses the filename only to break a tie between two
// accounts of the SAME type (this household has two Chase cards). A checking
// export carries no issuer metadata at all, so that case — and any genuine
// tie the filename doesn't resolve — falls back to the current person's main
// checking account, shown as a guess you can override before anything is
// parsed for real.
//
// The no-leak guarantee (decision #27) is unchanged: the file is read with
// FileReader and parsed in shared/statement-import.js, in this tab, and only
// already-parsed rows ever leave the browser (POSTed to
// /api/transactions/bulk). The File object is never stored, the input is
// cleared the instant it's read, and the raw text otherwise only lives in
// `importState` so switching the account dropdown can re-parse it without
// asking for the file again.
//
// The saved merchant rules (`card_rule` — shared/card-rules.js) are applied
// here too, the same rules This Paycheck's Credit subtab edits, so "ACH
// Withdrawal Wells Fargo Bank NA" resolves to "Car Note" on a checking import
// exactly the way it would on a card one. The Ledger still has no
// rules-EDITING surface — rules are authored on the Credit subtab — so a
// merchant with no rule just keeps the adapter's own classify() guess,
// correctable per row before anything is written, same as always.
//
// A row a rule renamed is also the one case `diffAgainstLedger` will flag as
// a NEAR-duplicate: the same resolved name and amount sitting a few days from
// an existing row that's never going to share a fingerprint (hand-entered, or
// entered before this household had a rule for it). That is surfaced in
// `#impNearDup` and needs a decision per row — overwrite the existing row,
// add this one as a genuine second occurrence, or skip it — before Import is
// enabled, rather than silently picking one (#58).

const signedAmount = (r) => round2((Number(r.withdrawal) || 0) - (Number(r.deposit) || 0));

let importState = null;

// Shared by the real file-input picker and the Accounts page's "Create &
// upload statement" deep link (which hands over text it already read, since
// a brand-new account has no file of its own yet to re-pick) — one place
// that seeds `importState` and opens the review modal. `forcedAccountId`
// skips `guessAccount`'s household-wide guess entirely: the deep link already
// knows exactly which (just-created) account this is for.
async function beginImport(text, fileName, { forcedAccountId } = {}) {
  const guess = guessAccount(text, { accounts: state.accounts, filename: fileName });
  const accountId = forcedAccountId || guess.accountId || preferredAccountId(state.accounts, state.currentUser) || state.accounts[0]?.id;
  if (!accountId) { toast("No account to import into"); return; }
  // `autoAccountId` is frozen here — it's what makes the "detected"/"guessed"
  // note disappear the instant the user picks a different account themselves,
  // rather than re-evaluating "was this a guess?" against a value that moves.
  importState = { text, fileName, guess, autoAccountId: accountId, accountId: null };
  renderAccountOptions($("#impAccount"), state.accounts, accountId);
  const ok = await loadImportForAccount(accountId);
  if (ok) $("#impScrim").classList.add("open");
}

$("#uploadBtn").addEventListener("click", () => { if (state.accounts.length) $("#importFile").click(); });
$("#importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // the File object is never kept beyond this read
  if (!file) return;
  await beginImport(await file.text(), file.name);
});

$("#impAccount").addEventListener("change", async (e) => {
  const prev = importState?.accountId;
  const ok = await loadImportForAccount(e.target.value);
  if (!ok) e.target.value = prev ?? ""; // bad pairing — fall back, don't leave the modal half-updated
});

// (Re)parse the held file text against `accountId` and refresh the modal.
// Returns false (and toasts) on a genuine mismatch — e.g. a card export
// dropped onto a checking account — leaving `importState` on whatever account
// last parsed successfully rather than closing the modal out from under a
// mid-review account switch.
async function loadImportForAccount(accountId) {
  const acct = state.accounts.find((a) => a.id === accountId);
  if (!acct) return false;
  let parsed;
  try {
    parsed = readStatement(importState.text, { accountId });
  } catch (err) {
    if (err instanceof StatementImportError) { toast(`Import failed: ${err.message}`); return false; }
    throw err;
  }
  if (parsed.needsMapping) { toast("Unrecognized statement format — this issuer isn't supported yet"); return false; }

  let existing;
  try {
    existing = (await api(`/api/transactions?account_id=${encodeURIComponent(accountId)}`)).transactions;
  } catch (err) { toast("Couldn't load that account's ledger: " + err.message); return false; }

  // The same merchant rules the Credit subtab edits — resolving "ACH
  // Withdrawal Wells Fargo Bank NA" to "Car Note" before anything downstream
  // ever sees the raw bank text, which is what lets both the same-day dedupe
  // tier AND the near-duplicate tier below recognize it against a
  // hand-entered or previously-ruled row of the same name.
  let rules = [];
  try { rules = (await api(`/api/plan-targets?kind=${RULE_KIND}`)).plan_targets; } catch { rules = []; }
  const renamed = applyRules(parsed.rows, rules, { accountId });

  // Run BEFORE diffAgainstLedger and feed it `fresh` (shared/recurring.js):
  // a projection (a future paycheck/bill staged from This Paycheck's recurring
  // modal) carries no external_id and a guessed date, so the importer's own
  // diff cannot see it — without this step the real row would land beside the
  // projection it predicted instead of replacing it.
  const sup = supersedeProjections(renamed, existing, { today: TODAY });
  const diff = diffAgainstLedger(sup.fresh, existing);

  importState = {
    ...importState,
    accountId,
    issuer: parsed.issuer,
    span: parsed.span,
    rowCount: parsed.rowCount,
    fresh: diff.fresh,
    superseded: sup.superseded,
    duplicates: diff.duplicates,
    conflicts: diff.conflicts.map((c) => ({ ...c, decision: "update" })),
    nearDuplicates: diff.nearDuplicates.map((n) => ({ ...n })),
    totals: diff.totals,
    included: new Set(diff.fresh.map((_, i) => i)),
    categories: new Map(diff.fresh.map((r, i) => [i, r.description])),
  };
  $("#impAccount").value = accountId;
  renderImportModal();
  return true;
}

function renderImportModal() {
  const s = importState;
  const acct = state.accounts.find((a) => a.id === s.accountId);
  $("#impTitle").textContent = `Import statement — ${acct.name}`;
  const spanText = s.span.length ? `${s.span[0]} → ${s.span[1]}` : "no rows";
  $("#impSummary").innerHTML = `Detected <b style="color:var(--text)">${s.issuer}</b> · ${spanText} · ${s.rowCount} rows parsed`;
  // The note only describes how the CURRENT selection was arrived at. Once the
  // user picks a different account than the auto-pick, there's no "guess" left
  // to explain — they made the call.
  $("#impAccountNote").textContent = s.accountId !== s.autoAccountId
    ? ""
    : s.guess?.accountId
      ? "detected from the file"
      : s.guess?.issuer
        ? "couldn't tell which account from the file alone — defaulted below, pick the right one if it's wrong"
        : "unrecognized issuer — pick the right account below";

  const pills = $("#impPills"); pills.innerHTML = "";
  const addPill = (cls, text) => { const sp = document.createElement("span"); sp.className = `pill ${cls}`; sp.textContent = text; pills.appendChild(sp); };
  addPill("new", `${s.fresh.length} new`);
  if (s.duplicates.length) addPill("dup", `${s.duplicates.length} already imported`);
  if (s.conflicts.length) addPill("chg", `${s.conflicts.length} amount changed`);
  if (s.superseded?.length) addPill("chg", `${s.superseded.length} replace a projection`);
  if (s.nearDuplicates?.length) addPill("near", `${s.nearDuplicates.length} possible duplicate${s.nearDuplicates.length === 1 ? "" : "s"} — review`);

  const confHost = $("#impConflicts"); confHost.innerHTML = "";
  for (const c of s.conflicts) {
    const div = document.createElement("div"); div.className = "conflict";
    const info = document.createElement("span");
    info.innerHTML = `⚠ an existing row at a different amount<br>
      <span class="muted sm">${c.row.txn_date} · ${c.row.source} · <b style="color:var(--text)">${fmt(Math.abs(c.from))} → ${fmt(Math.abs(c.to))}</b></span>`;
    const sp = document.createElement("span"); sp.className = "sp";
    const upd = document.createElement("button"); upd.className = c.decision === "update" ? "btn" : "btn ghost"; upd.textContent = "update";
    const skip = document.createElement("button"); skip.className = c.decision === "skip" ? "btn" : "btn ghost"; skip.textContent = "skip";
    upd.onclick = () => { c.decision = "update"; renderImportModal(); };
    skip.onclick = () => { c.decision = "skip"; renderImportModal(); };
    div.append(info, sp, upd, skip);
    confHost.appendChild(div);
  }

  // Near-duplicates: this row's resolved name matches an existing row — a
  // hand entry, or one a past import never had a rule for — at the same
  // amount, within a week. Not auto-merged (#58): overwrite the existing row
  // with this one, add this one alongside it as a genuine second occurrence,
  // or skip importing it.
  const nearHost = $("#impNearDup"); nearHost.innerHTML = "";
  for (const n of s.nearDuplicates || []) {
    const div = document.createElement("div"); div.className = "conflict";
    const info = document.createElement("span");
    info.innerHTML = `⚠ "${n.row.source}" ${fmt(Math.abs(signedAmount(n.row)))} already exists ${n.days_apart} day${n.days_apart === 1 ? "" : "s"} away<br>
      <span class="muted sm">existing: ${n.existing.txn_date} · ${n.existing.source} — new: ${n.row.txn_date} · ${n.row.source}</span>`;
    const sp = document.createElement("span"); sp.className = "sp";
    const ov = document.createElement("button"); ov.className = n.decision === "overwrite" ? "btn" : "btn ghost"; ov.textContent = "overwrite";
    const dup = document.createElement("button"); dup.className = n.decision === "duplicate" ? "btn" : "btn ghost"; dup.textContent = "add duplicate";
    const skip = document.createElement("button"); skip.className = n.decision === "skip" ? "btn" : "btn ghost"; skip.textContent = "skip";
    ov.onclick = () => { n.decision = "overwrite"; renderImportModal(); };
    dup.onclick = () => { n.decision = "duplicate"; renderImportModal(); };
    skip.onclick = () => { n.decision = "skip"; renderImportModal(); };
    div.append(info, sp, ov, dup, skip);
    nearHost.appendChild(div);
  }

  const categories = [...document.querySelectorAll("#categories option")].map((o) => o.textContent);
  const tbody = $("#impRows"); tbody.innerHTML = "";
  s.fresh.forEach((r, i) => {
    const tr = document.createElement("tr");
    if (!r.description) tr.className = "needcat";

    const cbTd = document.createElement("td");
    const chk = document.createElement("input"); chk.type = "checkbox"; chk.checked = s.included.has(i);
    chk.onchange = () => { if (chk.checked) s.included.add(i); else s.included.delete(i); renderImportTotals(); };
    cbTd.appendChild(chk); tr.appendChild(cbTd);

    const dateTd = document.createElement("td"); dateTd.className = "num"; dateTd.textContent = r.txn_date; tr.appendChild(dateTd);
    const srcTd = document.createElement("td"); srcTd.textContent = r.source; tr.appendChild(srcTd);

    const catTd = document.createElement("td");
    const current = s.categories.get(i) || r.description || "?";
    const sel = document.createElement("select");
    const options = categories.includes(current) ? categories : [current, ...categories];
    for (const cat of options) {
      const opt = document.createElement("option"); opt.value = cat; opt.textContent = cat; opt.selected = cat === current;
      sel.appendChild(opt);
    }
    sel.onchange = () => { s.categories.set(i, sel.value); };
    catTd.appendChild(sel);
    if (current === "?") { const note = document.createElement("span"); note.className = "sm muted"; note.style.marginLeft = "6px"; note.textContent = "needs one"; catTd.appendChild(note); }
    tr.appendChild(catTd);

    const net = signedAmount(r);
    const amtTd = document.createElement("td"); amtTd.className = "r" + (net < 0 ? " pos" : "");
    amtTd.textContent = (net < 0 ? "+" : "−") + fmt(Math.abs(net));
    tr.appendChild(amtTd);
    tr.appendChild(document.createElement("td"));
    tbody.appendChild(tr);
  });

  renderImportTotals();
}

function renderImportTotals() {
  const s = importState;
  let deposits = 0, withdrawals = 0;
  for (const i of s.included) {
    const r = s.fresh[i];
    deposits += Number(r.deposit) || 0;
    withdrawals += Number(r.withdrawal) || 0;
  }
  deposits = round2(deposits); withdrawals = round2(withdrawals);
  $("#impTotals").innerHTML =
    `<span>withdrawals <b class="num">−${fmt(withdrawals)}</b></span>` +
    (deposits ? `<span>deposits <b class="num pos">+${fmt(deposits)}</b></span>` : "");

  const match = $("#impMatch");
  const excluded = s.fresh.length - s.included.size;
  if (excluded === 0) {
    const fileFreshNet = round2((s.totals.fresh_charges || 0) - (s.totals.fresh_credits || 0));
    const shownNet = round2(withdrawals - deposits);
    const ok = Math.abs(fileFreshNet - shownNet) < 0.01;
    match.textContent = ok ? `✓ matches the statement total ${fmt(fileFreshNet)}` : `⚠ totals don't reconcile — ${fmt(shownNet)} shown vs ${fmt(fileFreshNet)} parsed`;
    match.style.color = ok ? "" : "var(--warn)";
  } else {
    match.textContent = `${excluded} row${excluded === 1 ? "" : "s"} excluded by you — totals above reflect what will import`;
    match.style.color = "";
  }

  const n = s.included.size
    + s.conflicts.filter((c) => c.decision === "update").length
    + (s.nearDuplicates || []).filter((nd) => nd.decision !== "skip").length;
  $("#impConfirm").textContent = `Import ${n} row${n === 1 ? "" : "s"}`;
  $("#impConfirm").disabled = n === 0 && !s.duplicates.some((d) => d.matched_by !== "external_id");
}

function closeImport() { $("#impScrim").classList.remove("open"); importState = null; }
$("#impCancel").addEventListener("click", closeImport);
$("#impScrim").addEventListener("click", (e) => { if (e.target.id === "impScrim") closeImport(); });

$("#impConfirm").addEventListener("click", async () => {
  const s = importState;
  const acct = s && state.accounts.find((a) => a.id === s.accountId);
  if (!s || !acct) return closeImport();
  // Confirming reloads the ledger (same as switching the `#account` picker),
  // which would otherwise silently drop whatever's staged behind Save.
  if (hasPending() && !confirm("Importing reloads the ledger. Discard unsaved changes?")) return;
  const batch = `import-${acct.id}-${s.span[0] || "x"}-${s.span[1] || "x"}-${s.rowCount}`;
  const rows = [];
  for (const i of s.included) {
    const r = s.fresh[i];
    rows.push(toBulkRow({ ...r, description: s.categories.get(i) || r.description }));
  }
  for (const d of s.duplicates) {
    if (d.matched_by === "external_id") continue; // exact match already — nothing to adopt
    rows.push(toBulkRow(d.row, { update_id: d.adopt_id }));
  }
  for (const c of s.conflicts) {
    if (c.decision !== "update") continue;
    rows.push(toBulkRow(c.row, { update_id: c.update_id }));
  }
  for (const x of s.superseded || []) {
    rows.push(toBulkRow(x.row, { update_id: x.update_id }));
  }
  // Near-duplicates: "overwrite" adopts the existing row (same id, its fields
  // replaced — identical to a duplicate's adopt_id above), "duplicate" inserts
  // this row alongside it as its own new row, "skip" writes nothing for it.
  for (const n of s.nearDuplicates || []) {
    if (n.decision === "skip") continue;
    rows.push(toBulkRow(n.row, n.decision === "overwrite" ? { update_id: n.existing.id } : {}));
  }
  if (!rows.length) { closeImport(); return; }
  $("#impConfirm").disabled = true;
  try {
    const res = await api("/api/transactions/bulk", { method: "POST", body: { account_id: acct.id, owner: acct.owner, import_batch: batch, rows } });
    closeImport();
    // Jump the Ledger to whatever account the import actually landed on, which
    // may not be the one it was open to when Upload was clicked — that's the
    // whole point of letting the file pick the account.
    state.accountId = acct.id;
    $("#account").value = acct.id;
    await loadLedger();
    loadSyncStatus();
    toast(`Imported ${res.inserted} new, updated ${res.updated}, skipped ${res.skipped} — onto ${acct.name}`);
  } catch (e) {
    toast("Import failed: " + e.message);
    $("#impConfirm").disabled = false;
  }
});

// --- init ------------------------------------------------------------------

$("#account").addEventListener("change", (e) => {
  if (hasPending() && !confirm("Discard unsaved changes and switch account?")) {
    e.target.value = state.accountId;
    return;
  }
  state.accountId = e.target.value;
  loadLedger();
});

$("#userChip").addEventListener("click", showWho);
$("#who").addEventListener("click", (e) => { if (e.target.id === "who") closeWho(); });
$("#saveBtn").addEventListener("click", applyPending);
$("#discardBtn").addEventListener("click", discardPending);
$("#undoBtn").addEventListener("click", (e) => {
  const rect = e.currentTarget.getBoundingClientRect(); // before undo()'s own render() can hide the button
  const label = undo.undo();
  if (label) flashUndo(rect, label);
  render();
});

// Low-power mode: one set of delegated listeners on the ledger body instead of
// per-row/-cell listeners. Guarded so the normal grid is completely unaffected.
$("#rows").addEventListener("click", (e) => {
  if (!state.lowPower) return;
  const del = e.target.closest("button.del");
  if (del) { toggleDeleteById(del.closest("tr").dataset.id); return; }
  const td = e.target.closest("td.tcell");
  if (td && document.contains(td)) beginEdit(td);
});
$("#rows").addEventListener("change", (e) => {
  if (!state.lowPower) return;
  const cb = e.target.closest('input[type="checkbox"]');
  const id = cb && cb.closest("tr")?.dataset.id;
  if (!id) return;
  if (cb.checked) state.selected.add(id); else state.selected.delete(id);
  updateSelectionUI();
});

// The toggle itself lives in the global Settings panel (settings.js), which
// owns the localStorage flag and the `body.lowpower` class. All the Ledger has
// to do is swap renderers when it changes — it is the only page with a lighter
// renderer to swap to, so the other four never listen.
window.addEventListener("lowpowerchange", (e) => {
  state.lowPower = !!e.detail?.on;
  render();
});

$("#fClear").addEventListener("click", () => {
  // Clear wipes to show-all (not the default window), so nothing is hidden.
  const { from, to } = tf.clear({ silent: true });
  state.filter = { from, to, categories: new Set(), sources: new Set() };
  buildFilters(); render();
});
document.addEventListener("click", () => closeAllPanels()); // click-away closes dropdowns

$("#selectAll").addEventListener("change", (e) => {
  if (e.target.checked) for (const r of state._shown) state.selected.add(r._id);
  else state.selected.clear();
  updateSelectionUI();
});
$("#bulkField").addEventListener("change", renderBulkValue);
$("#bulkApply").addEventListener("click", () => {
  const field = $("#bulkField").value;
  const valEl = $("#bulkValue");
  if (!field || !valEl) return;
  const n = state.selected.size;
  bulkSetField(field, valEl.value);
  toast(`Updated ${n} row${n === 1 ? "" : "s"} — review and Save`);
});
$("#bulkDelete").addEventListener("click", () => {
  const n = state.selected.size;
  if (!n) return;
  bulkDelete();
  toast(`Marked ${n} row${n === 1 ? "" : "s"} for deletion — Save to apply`);
});
$("#bulkClearSel").addEventListener("click", () => { state.selected.clear(); updateSelectionUI(); });

// --- publish / refresh (Phase 7) -------------------------------------------

async function loadSyncStatus() {
  try {
    const s = await api("/api/sync-status");
    // When, not which version: the most recent moment this machine's data
    // changed hands — published out or pulled in. (Both stamps are ISO UTC, so
    // a lexical sort is a chronological one.)
    const newest = [s.last_published_at, s.last_pulled_at].filter(Boolean).sort().pop() || null;
    const el = $("#syncStatus");
    el.textContent = lastUpdated(newest) + (s.site_stale ? " · site behind" : "");
    el.classList.toggle("stale", !!s.site_stale);
    el.title = [
      `Published from here: ${formatStamp(s.last_published_at)}${s.published_by ? " by " + s.published_by : ""}`,
      `Last refreshed: ${formatStamp(s.last_pulled_at)}`,
      s.site_note || "",
    ].filter(Boolean).join("\n");
    // Only show Publish when there's something to push, Sync when there's something to pull.
    // Hide only when the server explicitly says false, so an older server (or a
    // missing field) leaves the buttons visible rather than hiding them.
    // A stale site also keeps Publish available: the data may match the DB while
    // the *site* is behind because an earlier push failed.
    $("#publishBtn").hidden = s.has_unpublished === false && !s.site_stale;
    $("#refreshBtn").hidden = s.has_unpulled === false;
  } catch { /* ignore */ }
}
$("#publishBtn").addEventListener("click", async () => {
  if (hasPending() && !confirm("You have unsaved changes that won't be included. Publish anyway?")) return;
  if (!confirm("Publish a snapshot to the PUBLIC site? This commits and pushes real balances.")) return;
  $("#publishBtn").disabled = true;
  try {
    const r = await api("/api/publish", { method: "POST", body: { publishedBy: state.currentUser } });
    if (r.pushed) {
      toast(`Published to the site — ${r.stamp}`);
    } else if (r.readonly) {
      toast("This is the read-only published view — nothing to publish from here");
    } else {
      // A failed push means everyone else is still looking at the old numbers.
      // That is far too important to leave as a console warning.
      toast("Publish FAILED — the site was NOT updated");
      alert(
        "The snapshot was written locally but could not be pushed, so the published site is still showing the old data.\n\n" +
        (r.gitOut || "unknown git error") +
        "\n\nFix that, then click Publish again."
      );
    }
    loadSyncStatus();
  } catch (e) { toast("Publish failed: " + e.message); }
  $("#publishBtn").disabled = false;
});
$("#refreshBtn").addEventListener("click", async () => {
  if (hasPending() && !confirm("Sync merges the latest published data. Discard unsaved changes?")) return;
  try {
    const r = await api("/api/refresh", { method: "POST", body: {} });
    toast(`Synced from v${r.version || 0}`);
    await loadAccounts(); await loadLedger(); loadSyncStatus();
  } catch (e) { toast("Sync failed: " + e.message); }
});
window.addEventListener("beforeunload", (e) => { if (hasPending()) { e.preventDefault(); e.returnValue = ""; } });

(async function init() {
  try {
    await loadPeople();
    if (state.people.length <= 1) {
      // Single-person (or empty) household: auto-select and skip the popup.
      state.currentUser = state.people[0]?.id ?? null;
      if (state.currentUser) localStorage.setItem("currentUser", state.currentUser);
    } else if (!state.people.some((p) => p.id === state.currentUser)) {
      showWho(); // multi-person with no valid stored choice → ask who they are
    } else {
      localStorage.setItem("currentUser", state.currentUser); // persist a valid choice
    }
    renderUserChip();
    await loadAccounts();
    await loadLedger();
    loadSyncStatus();
    // Deep-linked from Accounts' "Create & upload statement". A browser will
    // only open a file picker from a real click, and this page load is not
    // one — so that button reads the file itself (still inside its own click)
    // and hands the text across the navigation via sessionStorage, keyed to
    // the account it's for. Landing here just picks that text back up and
    // feeds it into the exact same `beginImport` the real uploader uses.
    if (params.get("upload") === "1" && state.accountId === params.get("account")) {
      const pendingRaw = sessionStorage.getItem(PENDING_IMPORT_KEY);
      if (pendingRaw) {
        sessionStorage.removeItem(PENDING_IMPORT_KEY);
        try {
          const pending = JSON.parse(pendingRaw);
          if (pending.accountId === state.accountId) await beginImport(pending.text, pending.fileName, { forcedAccountId: state.accountId });
        } catch { /* malformed/foreign sessionStorage value — ignore, land on the ledger as normal */ }
      }
    }
  } catch (e) {
    document.querySelector("main").innerHTML = `<div class="empty">Failed to load: ${e.message}</div>`;
  }
})();
