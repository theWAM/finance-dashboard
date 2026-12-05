// Accounts page (Phase 17 / T51) — groups the current person's (+ shared)
// accounts by type (Cash / Credit Cards / Loans / Investments), each balance
// computed with the same `metrics.accountBalance` every other balance figure
// in this app uses, but scoped to transactions dated today or earlier (the
// `txn_date <= TODAY` convention app.js/drift.js already use) so this page
// shows accounts as they stand right now, not with recurring/forecast/loan-
// mirror projections folded in, plus an Assets/Liabilities summary sidebar. Read-only;
// "Refresh from site" re-pulls the published snapshot (`/api/refresh`, the
// same action the Ledger's "Sync" button already performs) — it is not a
// bank/Plaid-style sync, there is no such integration in this app.

import { mountPersonScope } from "./person-scope.js";
import { accountBalance } from "/shared/metrics.js";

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
const ICON = { checking: "🏦", savings: "🏦", credit_card: "💳", loan: "🏦", investment: "📈" };

// Display order mirrors the Monarch-style mock approved 2026-12-02.
const GROUPS = [
  { key: "cash", label: "Cash", types: ["checking", "savings"] },
  { key: "credit_card", label: "Credit Cards", types: ["credit_card"] },
  { key: "loan", label: "Loans", types: ["loan"] },
  { key: "investment", label: "Investments", types: ["investment"] },
];

let people = [], accounts = [], txnsByAccount = {}, scope = null;

// Account names carry a legacy "Person — " prefix (e.g. "Woody — Checking")
// that's redundant with the owner already shown in the row's subtitle — strip
// it for display only, leaving any other parenthetical/descriptive part of
// the name (bank, loan collateral, etc.) alone.
function displayName(name) {
  for (const p of people) {
    if (!p?.name) continue;
    const re = new RegExp(`^\\s*${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*—\\s*`, "i");
    if (re.test(name)) return name.replace(re, "");
  }
  return name;
}

function render(mine) {
  const root = document.querySelector("#accRoot");
  const visible = accounts.filter((a) => mine(a.owner));
  if (!visible.length) { root.innerHTML = `<p class="muted">No accounts for this view.</p>`; return; }

  // Balance as of today — future/projected rows (recurring forecasts, loan
  // mirror schedules) don't count yet, so this matches what the bank actually
  // shows right now, not where the plan says it'll end up.
  const balances = new Map(
    visible.map((a) => [a.id, accountBalance((txnsByAccount[a.id] || []).filter((t) => t.txn_date <= TODAY), a)])
  );
  let investments = 0, cash = 0, loans = 0, creditCards = 0;
  for (const a of visible) {
    const bal = balances.get(a.id) || 0;
    if (a.type === "investment") investments += bal;
    else if (a.type === "checking" || a.type === "savings") cash += bal;
    else if (a.type === "loan") loans += bal; // already negative
    else if (a.type === "credit_card") creditCards += bal; // already negative
  }
  const assets = investments + cash;
  const liabilities = loans + creditCards;

  const groupsHTML = GROUPS.map((g) => {
    const rows = visible.filter((a) => g.types.includes(a.type));
    if (!rows.length) return "";
    const groupTotal = rows.reduce((sum, a) => sum + (balances.get(a.id) || 0), 0);
    const rowsHTML = rows
      .map((a) => {
        const bal = balances.get(a.id) || 0;
        return `<div class="acc-row" data-id="${esc(a.id)}" data-owner="${esc(a.owner)}" tabindex="0" role="link">
          <span class="ico">${ICON[a.type] || "🏦"}</span>
          <span class="mid"><span class="t">${esc(displayName(a.name))}</span><span class="s">${esc(a.type)} · ${esc(a.owner)}</span></span>
          <span class="bal${bal < 0 ? " neg" : ""}">${fmt(bal)}</span>
          <button type="button" class="del-acc" data-id="${esc(a.id)}" data-name="${esc(a.name)}" data-type="${esc(a.type)}" data-owner-label="${esc(a.owner)}" data-balance="${bal}" data-count="${Number(a.txn_count) || 0}" title="Delete account" aria-label="Delete ${esc(a.name)}">✕</button>
        </div>`;
      })
      .join("");
    return `<div class="acc-group">
      <div class="ghead">${g.label}<span class="sp"></span><span class="${groupTotal < 0 ? "neg" : ""}">${fmt(groupTotal)}</span></div>
      ${rowsHTML}
    </div>`;
  }).join("");

  root.innerHTML = `
    <div class="acc-layout">
      <div>${groupsHTML}</div>
      <div class="card">
        <h2>Summary</h2>
        <div class="summary-total">${fmt(assets)} <span class="muted" style="font-size:12px;font-weight:400">assets</span></div>
        <div class="sumline"><span><i class="sw" style="background:var(--accent)"></i>Investments</span><span>${fmt(investments)}</span></div>
        <div class="sumline"><span><i class="sw" style="background:var(--pos)"></i>Cash</span><span>${fmt(cash)}</span></div>
        <div style="height:1px;background:var(--line);margin:8px 0"></div>
        <div class="summary-total${liabilities < 0 ? " neg" : ""}" style="font-size:18px">${fmt(liabilities)} <span class="muted" style="font-size:12px;font-weight:400">liabilities</span></div>
        <div class="sumline"><span><i class="sw" style="background:var(--warn)"></i>Loans</span><span>${fmt(loans)}</span></div>
        <div class="sumline"><span><i class="sw" style="background:var(--neg)"></i>Credit Cards</span><span>${fmt(creditCards)}</span></div>
      </div>
    </div>`;
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function fetchData() {
  const [pRes, aRes] = await Promise.all([api("/api/people"), api("/api/accounts")]);
  people = pRes.people; accounts = aRes.accounts;
  txnsByAccount = {};
  await Promise.all(accounts.map(async (a) => {
    const { transactions } = await api(`/api/transactions?account_id=${encodeURIComponent(a.id)}`);
    txnsByAccount[a.id] = transactions;
  }));
}

async function load() {
  const root = document.querySelector("#accRoot");
  try {
    await fetchData();
    scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: () => render(scope.mine) });
    render(scope.mine);
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

// Re-fetch + redraw without remounting the person-scope control, so a delete
// doesn't reset the current "View" selection back to its default.
async function reload() {
  await fetchData();
  render(scope.mine);
}

// Row click → the Ledger, pre-filtered to this one account. `?user=` pins the
// Ledger's person scope to the account's owner so the account is guaranteed to
// be in that scope's visible list; a shared account needs no pin since every
// person's scope already includes "shared".
document.querySelector("#accRoot").addEventListener("click", async (e) => {
  const del = e.target.closest(".del-acc");
  if (del) {
    e.stopPropagation();
    openDeleteModal(del.dataset);
    return;
  }
  const row = e.target.closest(".acc-row");
  if (!row) return;
  goToLedger(row);
});

document.querySelector("#accRoot").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const row = e.target.closest(".acc-row");
  if (!row) return;
  e.preventDefault();
  goToLedger(row);
});

// A shared account is visible under any person's Ledger scope, so fall back
// to whoever is currently selected on this page (if anyone) rather than
// leaving the Ledger to prompt "who are you?" on landing.
function ledgerUserParam(owner) {
  const who = owner !== "shared" ? owner : scope?.current();
  return who ? `&user=${encodeURIComponent(who)}` : "";
}

function goToLedger(row) {
  location.href = `./index.html?account=${encodeURIComponent(row.dataset.id)}${ledgerUserParam(row.dataset.owner)}`;
}

// --- Delete account: a confirm modal, not a bare window.confirm — deleting an
// account cascades to every transaction on it, so the bar to clear is typing
// the account's exact name before the button even enables. -----------------

const delModal = document.querySelector("#delAcctModal");
const delSummary = document.querySelector("#delSummary");
const delConfirmName = document.querySelector("#delConfirmName");
const delConfirmBtn = document.querySelector("#delConfirmBtn");
let pendingDelete = null;

function openDeleteModal(ds) {
  pendingDelete = { id: ds.id, name: ds.name };
  delSummary.innerHTML = `
    <div class="t">${esc(ds.name)}</div>
    <div class="s">${esc(ds.type)} · ${esc(ds.ownerLabel)} · ${fmt(Number(ds.balance) || 0)} · ${esc(ds.count)} transaction${ds.count === "1" ? "" : "s"}</div>`;
  delConfirmName.value = "";
  delConfirmBtn.disabled = true;
  delModal.hidden = false;
  delConfirmName.focus();
}

function closeDeleteModal() {
  delModal.hidden = true;
  pendingDelete = null;
}

// Account names carry an em dash ("—"), which isn't a key on a normal
// keyboard — typing "-" or "--" in its place is the expected way to hit it,
// not a typo, so any run of hyphen-ish characters counts as a match for it.
const normalizeForConfirm = (s) => String(s ?? "").trim().replace(/[-–—]+/g, "—");

delConfirmName.addEventListener("input", () => {
  delConfirmBtn.disabled = !pendingDelete || normalizeForConfirm(delConfirmName.value) !== normalizeForConfirm(pendingDelete.name);
});

document.querySelector("#delCancel").addEventListener("click", closeDeleteModal);
delModal.addEventListener("click", (e) => { if (e.target === delModal) closeDeleteModal(); });

delConfirmBtn.addEventListener("click", async () => {
  if (!pendingDelete || delConfirmBtn.disabled) return;
  const { id } = pendingDelete;
  delConfirmBtn.disabled = true;
  try {
    await api(`/api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
    closeDeleteModal();
    await reload();
  } catch (err) {
    delConfirmBtn.disabled = false;
    alert("Delete failed: " + err.message);
  }
});

// --- Add account -------------------------------------------------------

const addModal = document.querySelector("#addAcctModal");
const aaName = document.querySelector("#aaName");
const aaType = document.querySelector("#aaType");
const aaOwner = document.querySelector("#aaOwner");
const aaOpening = document.querySelector("#aaOpening");
const aaErr = document.querySelector("#addAcctErr");

function openAddModal() {
  aaName.value = "";
  aaType.value = "checking";
  aaOwner.innerHTML = people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")
    + `<option value="shared">Shared</option>`;
  aaOpening.value = "0";
  aaErr.textContent = "";
  addModal.hidden = false;
  aaName.focus();
}

function closeAddModal() { addModal.hidden = true; }

document.querySelector("#addAcctBtn").addEventListener("click", openAddModal);
document.querySelector("#aaCancel").addEventListener("click", closeAddModal);
addModal.addEventListener("click", (e) => { if (e.target === addModal) closeAddModal(); });

async function createAccount() {
  const name = aaName.value.trim();
  if (!name) { aaErr.textContent = "Name is required."; aaName.focus(); return null; }
  aaErr.textContent = "";
  const { account } = await api("/api/accounts", {
    method: "POST",
    body: { name, type: aaType.value, owner: aaOwner.value, opening_balance: Number(aaOpening.value) || 0 },
  });
  return account;
}

document.querySelector("#aaCreate").addEventListener("click", async () => {
  try {
    const account = await createAccount();
    if (!account) return;
    closeAddModal();
    await reload();
  } catch (err) {
    aaErr.textContent = "Could not create account: " + err.message;
  }
});

// A browser only opens a file picker from a direct click, so the file has to
// be picked FIRST, inside this click, before the account even exists — then
// the account is created and the file's already-read text rides across the
// navigation in sessionStorage (keyed to the new account id) for app.js's
// `?upload=1` handling to pick back up. See PENDING_IMPORT_KEY in app.js.
const PENDING_IMPORT_KEY = "fd-pending-import";
const aaUploadFile = document.querySelector("#aaUploadFile");

document.querySelector("#aaCreateUpload").addEventListener("click", () => {
  if (!aaName.value.trim()) { aaErr.textContent = "Name is required."; aaName.focus(); return; }
  aaErr.textContent = "";
  aaUploadFile.click();
});

aaUploadFile.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    const account = await createAccount();
    if (!account) return;
    sessionStorage.setItem(PENDING_IMPORT_KEY, JSON.stringify({ accountId: account.id, fileName: file.name, text }));
    location.href = `./index.html?account=${encodeURIComponent(account.id)}${ledgerUserParam(account.owner)}&upload=1`;
  } catch (err) {
    aaErr.textContent = "Could not create account: " + err.message;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!delModal.hidden) closeDeleteModal();
  if (!addModal.hidden) closeAddModal();
});

document.querySelector("#refreshBtn").addEventListener("click", async () => {
  try {
    const r = await api("/api/refresh", { method: "POST", body: {} });
    await load();
    document.querySelector("#refreshBtn").textContent = `↻ Synced from v${r.version || 0}`;
    setTimeout(() => { document.querySelector("#refreshBtn").textContent = "↻ Refresh from site"; }, 2000);
  } catch (e) {
    alert("Refresh failed: " + e.message);
  }
});

load();
