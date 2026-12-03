// Acceptance harness for Phase 17 / T56 — shared/forecast.js's net-worth
// projection engine (the Forecasting page's only source of truth).
//
//   npm run check:forecast
//
// READ-ONLY. It opens local/dashboard.db read-only (part 2 only) and never
// writes anything.
//
// Two parts:
//   1. Synthetic fixtures — deterministic math on projectNetWorth (pure
//      number-crunching, no ledger needed) plus currentNetWorth/
//      monthlySavingsRate/defaultSavingsWindow on small hand-built ledgers.
//   2. The real ledger — currentNetWorth's per-type sums must reconcile
//      exactly to summing shared/metrics.js's own accountBalance() per
//      account, same bar every other check:* script holds: a breakdown that
//      doesn't sum back to the total it's breaking down is worse than none.

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { currentNetWorth, monthlySavingsRate, defaultSavingsWindow, projectNetWorth } from "../shared/forecast.js";
import { accountBalance } from "../shared/metrics.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DB_FILE = join(ROOT, "local", "dashboard.db");

let failures = 0;
const pass = (msg) => console.log(`     ✅ ${msg}`);
const fail = (msg, detail) => {
  failures++;
  console.log(`     ✗  ${msg}`);
  if (detail) console.log(String(detail).split("\n").map((l) => `        ${l}`).join("\n"));
};
const check = (ok, msg, detail) => (ok ? pass(msg) : fail(msg, detail));
const head = (title) => console.log(`\n${"═".repeat(84)}\n${title}\n${"═".repeat(84)}`);
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const close = (a, b, eps = 0.01) => Math.abs(a - b) < eps;

// ---------------------------------------------------------------------------
// 1. Synthetic fixtures
// ---------------------------------------------------------------------------

head("1. synthetic fixtures");

{
  // --- projectNetWorth: pure math, no ledger ---
  const growthOnly = projectNetWorth({ startNetWorth: 1000, monthlySavings: 0, growthRatePct: 12, horizonYears: 1 });
  check(growthOnly.years[0].netWorth === 1000, "year 0 is exactly startNetWorth, before any compounding");
  check(close(growthOnly.final.netWorth, 1120), `12 monthly compoundings of the 12th root of 1.12 recovers 1.12 exactly (got ${growthOnly.final.netWorth}, want ~1120)`);

  const savingsOnly = projectNetWorth({ startNetWorth: 1000, monthlySavings: 100, growthRatePct: 0, horizonYears: 1 });
  check(savingsOnly.final.netWorth === 2200, `zero growth: 1000 + 12×$100 saved = $2200 (got ${savingsOnly.final.netWorth})`);

  const inflation = projectNetWorth({ startNetWorth: 1000, monthlySavings: 100, growthRatePct: 0, horizonYears: 2, expenseInflationPct: 10 });
  check(inflation.years[1].netWorth === 2200 && inflation.years[1].monthlySavings === 90,
    `year 1: $2200 net worth, savings shrunk 10% to $90/mo (got ${JSON.stringify(inflation.years[1])})`);
  check(inflation.years[2].netWorth === 3280 && inflation.years[2].monthlySavings === 81,
    `year 2: 2200 + 12×$90 = $3280, savings shrunk again to $81/mo (got ${JSON.stringify(inflation.years[2])})`);

  const zeroHorizon = projectNetWorth({ startNetWorth: 500, monthlySavings: 50, growthRatePct: 5, horizonYears: 0 });
  check(zeroHorizon.years.length === 1 && zeroHorizon.final.netWorth === 500, "a 0-year horizon returns only the starting year, unchanged");

  // --- currentNetWorth: cross-checked against accountBalance directly ---
  const accounts = [
    { id: "chk", type: "checking", opening_balance: 1000 },
    { id: "sav", type: "savings", opening_balance: 2000 },
    { id: "inv", type: "investment", opening_balance: 5000 },
    { id: "loan", type: "loan", opening_balance: -3000 },
    { id: "card", type: "credit_card", opening_balance: -400 },
  ];
  const txns = [
    { id: "t1", account_id: "chk", txn_date: "2026-01-05", deposit: 500, withdrawal: 0 },
    { id: "t2", account_id: "inv", txn_date: "2026-01-10", deposit: 200, withdrawal: 0 },
    { id: "t3", account_id: "card", txn_date: "2026-01-12", deposit: 0, withdrawal: 50 },
  ];
  const nw = currentNetWorth(accounts, txns);
  const manual = Object.fromEntries(accounts.map((a) => [a.id, accountBalance(txns, a)]));
  check(nw.cash === round2(manual.chk + manual.sav), `cash = checking + savings balances (${nw.cash} vs ${round2(manual.chk + manual.sav)})`);
  check(nw.investments === round2(manual.inv), "investments = the investment account's own balance");
  check(nw.loans === round2(manual.loan) && nw.creditCards === round2(manual.card), "loans/creditCards carry their own (negative) balances unchanged");
  check(nw.total === round2(nw.assets + nw.liabilities), "total = assets + liabilities (liabilities already negative)");
  check(nw.total === round2(manual.chk + manual.sav + manual.inv + manual.loan + manual.card), "total reconciles to summing every account's own accountBalance()");

  // --- monthlySavingsRate: same summary() fields, divided by the window's months ---
  const savingsTxns = [
    { id: "s1", txn_date: "2026-01-02", description: "Savings", deposit: 0, withdrawal: 300 },
    { id: "s2", txn_date: "2026-02-02", description: "Investments", deposit: 0, withdrawal: 200 },
  ];
  const rate = monthlySavingsRate(savingsTxns, { from: "2026-01-01", to: "2026-02-28" });
  check(rate === 250, `($300 saved + $200 invested) / 2 whole months = $250/mo (got ${rate})`);
  check(monthlySavingsRate([], {}) === 0, "no transactions, no window ⇒ $0/mo, not NaN or a divide-by-zero");

  // --- defaultSavingsWindow: clamps to the ledger's own extent ---
  const shortLedger = [{ id: "e1", txn_date: "2026-06-01", deposit: 1, withdrawal: 0 }];
  const shortWin = defaultSavingsWindow(shortLedger, "2026-08-15");
  check(shortWin.from === "2026-06-01", `a 2.5-month-old ledger clamps the window to its own first row, not a manufactured 12 months back (got ${shortWin.from})`);

  const longLedger = [{ id: "e2", txn_date: "2020-01-01", deposit: 1, withdrawal: 0 }];
  const longWin = defaultSavingsWindow(longLedger, "2026-08-15");
  check(longWin.from === "2025-08-15" && longWin.to === "2026-08-15", `a ledger older than 12 months uses the trailing 12 (got ${longWin.from} → ${longWin.to})`);
}

// ---------------------------------------------------------------------------
// 2. The real ledger
// ---------------------------------------------------------------------------

head("2. the real ledger — currentNetWorth reconciles to accountBalance() per account");

if (!existsSync(DB_FILE)) {
  console.log(`  ⚠  skipped: no local/dashboard.db. Everything else runs regardless.`);
} else {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const accounts = db.prepare("SELECT * FROM accounts WHERE deleted_at IS NULL").all();
  const transactions = db.prepare("SELECT * FROM transactions WHERE deleted_at IS NULL").all();

  const nw = currentNetWorth(accounts, transactions);
  let cash = 0, investments = 0, loans = 0, creditCards = 0;
  for (const a of accounts) {
    const bal = accountBalance(transactions, a);
    if (a.type === "investment") investments += bal;
    else if (a.type === "checking" || a.type === "savings") cash += bal;
    else if (a.type === "loan") loans += bal;
    else if (a.type === "credit_card") creditCards += bal;
  }
  check(nw.cash === round2(cash), `household cash (${nw.cash}) reconciles to a direct sum of checking+savings accountBalance() (${round2(cash)})`);
  check(nw.investments === round2(investments), `household investments (${nw.investments}) reconciles (${round2(investments)})`);
  check(nw.loans === round2(loans) && nw.creditCards === round2(creditCards), "household loans/creditCards reconcile");
  check(nw.total === round2(cash + investments + loans + creditCards), `household net worth total (${nw.total}) reconciles to the direct sum (${round2(cash + investments + loans + creditCards)})`);

  db.close();
}

// ---------------------------------------------------------------------------

head(failures === 0 ? "✅ every check passed" : `✗ ${failures} check(s) failed`);
console.log(
  failures === 0
    ? "projectNetWorth's compounding checks out against hand-computed numbers, and currentNetWorth/\nmonthlySavingsRate reconcile to the same accountBalance()/summary() engines every other page uses —\nthe Forecasting page invents no second definition of net worth or savings."
    : "Read the ✗ lines above."
);
process.exit(failures === 0 ? 0 : 1);
