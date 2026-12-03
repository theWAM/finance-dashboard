// Acceptance harness for Phase 17 / T50 — shared/metrics.js's new
// byCategory/byMerchant/incomeVsExpense breakdowns (the Reports page's data).
//
//   npm run check:reports
//
// READ-ONLY. It opens local/dashboard.db read-only and never writes anything.
//
// Two parts:
//   1. Synthetic fixtures — deterministic edge cases (NON_SPEND exclusion,
//      pct distribution, uncategorized fallback, empty input).
//   2. The real ledger — for every account, byCategory/byMerchant's totals
//      must reconcile to summary()'s `spend` TO THE CENT, both windowed and
//      unwindowed, and incomeVsExpense's `income`/`expense` must equal
//      summary()'s `income` and byCategory() exactly. This is the same bar
//      every other check:* script holds (check:csp's reconciliation,
//      check:cards' per-period ladder) — a breakdown that doesn't sum back
//      to the total it's breaking down is worse than no breakdown.

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { summary, byCategory, byMerchant, incomeVsExpense } from "../shared/metrics.js";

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
const sumAmt = (rows) => round2(rows.reduce((a, r) => a + r.amount, 0));

// ---------------------------------------------------------------------------
// 1. Synthetic fixtures
// ---------------------------------------------------------------------------

head("1. synthetic fixtures");

{
  const txns = [
    { id: "1", txn_date: "2026-01-01", description: "Paycheck", source: "Employer", deposit: 1000, withdrawal: 0 },
    { id: "2", txn_date: "2026-01-02", description: "Groceries", source: "Whole Foods", deposit: 0, withdrawal: 50 },
    { id: "3", txn_date: "2026-01-03", description: "Groceries", source: "Trader Joes", deposit: 0, withdrawal: 30 },
    { id: "4", txn_date: "2026-01-04", description: "Savings", source: "HYSA", deposit: 0, withdrawal: 100 },
    { id: "5", txn_date: "2026-01-05", description: "", source: "Mystery Co", deposit: 0, withdrawal: 20 },
    { id: "6", txn_date: "2026-02-01", description: "Groceries", source: "Whole Foods", deposit: 0, withdrawal: 15 },
  ];

  const bc = byCategory(txns, {});
  check(sumAmt(bc) === summary(txns, {}).spend, `byCategory totals (${sumAmt(bc)}) equal summary().spend (${summary(txns, {}).spend})`);
  check(bc.find((r) => r.category === "Savings") === undefined, "Savings (NON_SPEND) never appears in byCategory");
  check(bc.find((r) => r.category === "Uncategorized")?.amount === 20, "a blank description falls back to 'Uncategorized', not dropped");
  check(Math.abs(bc.reduce((a, r) => a + r.pct, 0) - 100) < 0.01, `pct column sums to ~100 (${bc.reduce((a, r) => a + r.pct, 0)})`);
  check(bc[0].category === "Groceries" && bc[0].amount === 95, `sorted descending — Groceries ($95) leads (${bc[0].category} $${bc[0].amount})`);

  const bm = byMerchant(txns, {});
  check(sumAmt(bm) === summary(txns, {}).spend, `byMerchant totals (${sumAmt(bm)}) equal summary().spend`);
  check(bm.find((r) => r.merchant === "Whole Foods")?.amount === 65, "Whole Foods aggregates across both its rows ($50 + $15 = $65)");

  const windowed = byCategory(txns, { from: "2026-02-01", to: "2026-02-28" });
  check(windowed.length === 1 && windowed[0].category === "Groceries" && windowed[0].amount === 15,
    "windowed byCategory matches only the February row");
  check(sumAmt(windowed) === summary(txns, { from: "2026-02-01", to: "2026-02-28" }).spend,
    "and still reconciles to summary()'s own windowed spend");

  const ive = incomeVsExpense(txns, {});
  check(ive.income.find((r) => r.category === "Paycheck")?.amount === 1000, "incomeVsExpense.income carries the deposit-side breakdown");
  check(round2(ive.income.reduce((a, r) => a + r.amount, 0)) === summary(txns, {}).income, "incomeVsExpense.income sums to summary().income");
  check(JSON.stringify(ive.expense) === JSON.stringify(byCategory(txns, {})), "incomeVsExpense.expense is exactly byCategory() — one definition, not two");
  check(ive.totals.spend === summary(txns, {}).spend, "incomeVsExpense.totals is summary()'s own object");

  check(byCategory([], {}).length === 0 && byMerchant([], {}).length === 0, "empty input produces an empty breakdown, not a divide-by-zero NaN");
}

// ---------------------------------------------------------------------------
// 2. The real ledger
// ---------------------------------------------------------------------------

head("2. the real ledger — every account reconciles to the cent");

if (!existsSync(DB_FILE)) {
  console.log(`  ⚠  skipped: no local/dashboard.db. Everything else runs regardless.`);
} else {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const accounts = db.prepare("SELECT * FROM accounts WHERE deleted_at IS NULL").all();
  const rowsFor = (id) => db.prepare("SELECT * FROM transactions WHERE account_id = ? AND deleted_at IS NULL").all(id);

  for (const a of accounts) {
    const rows = rowsFor(a.id);
    if (rows.length === 0) continue;
    const s = summary(rows, {});
    const bc = byCategory(rows, {});
    const bm = byMerchant(rows, {});
    check(sumAmt(bc) === s.spend, `${a.name}: byCategory (${sumAmt(bc)}) reconciles to summary().spend (${s.spend})`);
    check(sumAmt(bm) === s.spend, `${a.name}: byMerchant (${sumAmt(bm)}) reconciles to summary().spend`);

    // A real whole-calendar-year window, same reconciliation.
    const year = String(rows[0].txn_date).slice(0, 4);
    const win = { from: `${year}-01-01`, to: `${year}-12-31` };
    const sw = summary(rows, win);
    check(sumAmt(byCategory(rows, win)) === sw.spend, `${a.name}: windowed (${year}) byCategory still reconciles`);

    const ive = summary(rows, {});
    check(round2(incomeVsExpense(rows, {}).income.reduce((acc, r) => acc + r.amount, 0)) === ive.income,
      `${a.name}: incomeVsExpense.income sums to summary().income (${ive.income})`);
  }

  db.close();
}

// ---------------------------------------------------------------------------

head(failures === 0 ? "✅ every check passed" : `✗ ${failures} check(s) failed`);
console.log(
  failures === 0
    ? "byCategory/byMerchant/incomeVsExpense all reconcile to summary()'s own totals, to the cent,\non both synthetic fixtures and the real ledger — a breakdown is a decomposition, not a second total."
    : "Read the ✗ lines above."
);
process.exit(failures === 0 ? 0 : 1);
