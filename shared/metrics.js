// Metric + sync computations shared by the local app and the published view,
// so both show identical numbers. Phase 0 provides the running-balance
// foundation; later phases add net worth, debt paydown, and the plan-vs-actual
// sync checks on top of these same helpers.

import { live } from "./merge.js";

/**
 * Compute the running balance over a ledger, oldest → newest.
 * Returns live transactions sorted by date, each with a `running_balance`.
 * @param {Array<object>} transactions
 * @param {number} openingBalance
 */
export function withRunningBalance(transactions = [], openingBalance = 0) {
  const sorted = live(transactions)
    .slice()
    .sort((a, b) => cmp(a.txn_date, b.txn_date) || cmp(a.created_at, b.created_at));

  let balance = openingBalance;
  return sorted.map((t) => {
    balance += (Number(t.deposit) || 0) - (Number(t.withdrawal) || 0);
    return { ...t, running_balance: round2(balance) };
  });
}

/**
 * Compute the running balance for a single account: filter the ledger to that
 * account, then run the balance from the account's opening_balance. Returns the
 * account's live transactions (oldest → newest) each with a `running_balance`.
 * @param {Array<object>} transactions  full ledger (any accounts)
 * @param {{id:string, opening_balance?:number}} account
 */
export function accountLedger(transactions = [], account) {
  if (!account) return [];
  const rows = transactions.filter((t) => t.account_id === account.id);
  return withRunningBalance(rows, Number(account.opening_balance) || 0);
}

/** Current (latest) running balance for an account, given the full ledger. */
export function accountBalance(transactions = [], account) {
  const led = accountLedger(transactions, account);
  return led.length ? led[led.length - 1].running_balance : round2(Number(account?.opening_balance) || 0);
}

/** Total in / out / net across the given transactions. */
export function totals(transactions = []) {
  const rows = live(transactions);
  const deposits = sum(rows.map((t) => Number(t.deposit) || 0));
  const withdrawals = sum(rows.map((t) => Number(t.withdrawal) || 0));
  return { deposits: round2(deposits), withdrawals: round2(withdrawals), net: round2(deposits - withdrawals) };
}

// Categories that are money moving *within* the household's own pots, not spending.
// Exported so a consumer needing the same exclusion on the DEPOSIT side (a
// transfer's or a card/loan payment's mirror-side landing on another account)
// can reuse this identity instead of re-deriving it — `incomeVsExpense`'s own
// `income` breakdown deliberately does NOT apply this exclusion itself (every
// deposit counts, so it reconciles to `summary().income` to the cent, per
// `check:reports`), so a caller wanting "real income only" filters it here.
export const NON_SPEND = new Set(["Savings", "Investments", "Credit Card Payment", "Loan Payment", "Transfer"]);

/**
 * Roll up income / outflow / where-it-went across a set of transactions,
 * optionally within [from, to]. "spend" excludes savings, investments, debt
 * payments and transfers (mirrors the Monthly Spending chart).
 */
export function summary(transactions = [], { from, to } = {}) {
  const rows = live(transactions).filter((t) => (!from || t.txn_date >= from) && (!to || t.txn_date <= to));
  let income = 0, outflow = 0, saved = 0, invested = 0, debtPaid = 0, spend = 0;
  for (const t of rows) {
    const dep = Number(t.deposit) || 0, wd = Number(t.withdrawal) || 0;
    income += dep; outflow += wd;
    if (wd > 0) {
      const c = t.description;
      if (c === "Savings") saved += wd;
      else if (c === "Investments") invested += wd;
      else if (c === "Credit Card Payment" || c === "Loan Payment") debtPaid += wd;
      else if (!NON_SPEND.has(c)) spend += wd;
    }
  }
  return {
    income: round2(income), outflow: round2(outflow), saved: round2(saved),
    invested: round2(invested), debtPaid: round2(debtPaid), spend: round2(spend),
    savingsRate: income ? round2((saved / income) * 100) : 0,
    investRate: income ? round2((invested / income) * 100) : 0,
  };
}

/** Monthly spend (excl. savings/investments/debt/transfers): [{ month, amount }] ascending. */
export function monthlySpend(transactions = []) {
  const m = new Map();
  for (const t of live(transactions)) {
    const wd = Number(t.withdrawal) || 0;
    if (wd <= 0 || NON_SPEND.has(t.description)) continue;
    const key = String(t.txn_date).slice(0, 7);
    m.set(key, round2((m.get(key) || 0) + wd));
  }
  return [...m.entries()].sort((a, b) => cmp(a[0], b[0])).map(([month, amount]) => ({ month, amount }));
}

/**
 * Spend grouped by category (`description`), windowed, sorted descending by
 * amount. Same NON_SPEND exclusion as monthlySpend/summary's `spend`, so the
 * sum of every row here equals `summary(transactions, {from,to}).spend` to
 * the cent (`check:reports` asserts this) — Reports' "by category" view is
 * just this total broken out, not a second definition of spend.
 */
export function byCategory(transactions = [], { from, to } = {}) {
  const rows = live(transactions).filter((t) => (!from || t.txn_date >= from) && (!to || t.txn_date <= to));
  const m = new Map();
  for (const t of rows) {
    const wd = Number(t.withdrawal) || 0;
    if (wd <= 0 || NON_SPEND.has(t.description)) continue;
    const key = t.description || "Uncategorized";
    m.set(key, round2((m.get(key) || 0) + wd));
  }
  const total = sum([...m.values()]);
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([category, amount]) => ({ category, amount, pct: total ? round2((amount / total) * 100) : 0 }));
}

/** Same spend definition as byCategory, grouped by `source` (merchant) instead. */
export function byMerchant(transactions = [], { from, to } = {}) {
  const rows = live(transactions).filter((t) => (!from || t.txn_date >= from) && (!to || t.txn_date <= to));
  const m = new Map();
  for (const t of rows) {
    const wd = Number(t.withdrawal) || 0;
    if (wd <= 0 || NON_SPEND.has(t.description)) continue;
    const key = t.source || "Unknown";
    m.set(key, round2((m.get(key) || 0) + wd));
  }
  const total = sum([...m.values()]);
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([merchant, amount]) => ({ merchant, amount, pct: total ? round2((amount / total) * 100) : 0 }));
}

/**
 * The Cash Flow report's data: income broken out by category (deposit side),
 * `summary()`'s own totals, and the same spend-by-category breakdown as
 * `byCategory` — enough for a three-column flow (income sources → net income
 * → spend categories) without inventing a "group" concept this app's ledger
 * doesn't have (categories here are flat, unlike Monarch's grouped ones).
 */
export function incomeVsExpense(transactions = [], { from, to } = {}) {
  const rows = live(transactions).filter((t) => (!from || t.txn_date >= from) && (!to || t.txn_date <= to));
  const m = new Map();
  for (const t of rows) {
    const dep = Number(t.deposit) || 0;
    if (dep <= 0) continue;
    const key = t.description || "Uncategorized";
    m.set(key, round2((m.get(key) || 0) + dep));
  }
  const income = [...m.entries()].sort((a, b) => b[1] - a[1]).map(([category, amount]) => ({ category, amount }));
  return { income, totals: summary(rows), expense: byCategory(rows) };
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
