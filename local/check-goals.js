// Acceptance harness for Phase 17 / T54 — the Goals page's data (shared/drift.js's
// `loanPayoffDrift`, plus the numeric fields `debtPayoffResult`/`computeSavings`
// now expose so a caller can render its own layout).
//
//   npm run check:goals
//
// READ-ONLY. It opens local/dashboard.db read-only and never writes anything.
//
// Three parts:
//   1. Synthetic fixtures — loanPayoffDrift's two deliberate differences from
//      the card version, as deterministic cases: the balance is taken as of
//      `asOf` (a loan ledger carries loan-mirror.js's FUTURE payments, so the
//      whole-ledger balance is the maturity balance, not what is owed today),
//      and `actualMonthly` counts principal paydown from real rows only.
//   2. Field integrity — `owed`/`targetMonth`/`projectedMonth` must agree with
//      the `detail` sentence they were extracted from, and `savedToDate` must
//      equal the posted-only contribution sum, independently recomputed.
//   3. The real ledger — the Pay down tab's composition rule: cards + loans +
//      unabsorbed hand-entered targets must cover every debt_payoff target
//      EXACTLY once. Showing one debt twice (once real, once hand-entered) is
//      the specific failure T54 set out not to ship, so it gets a test.

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { computeDrift, debtPayoffResult, cardPayoffDrift, loanPayoffDrift } from "../shared/drift.js";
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

// ---------------------------------------------------------------------------
// 1. Synthetic fixtures — loanPayoffDrift
// ---------------------------------------------------------------------------

head("1. synthetic fixtures — loanPayoffDrift");

{
  const asOf = "2026-03-31";
  const loan = {
    id: "L1", owner: "woody", type: "loan", name: "Test Auto Loan", opening_balance: -1000,
    data: { lender: "Test Bank", monthly_payment: 100, maturity: "2026-12-15", apr: 0.06 },
  };
  // Three real payments (a deposit for the payment, a withdrawal for the
  // interest portion — the row-pair shape both real loans use), then two
  // loan-mirror projections beyond asOf.
  const pay = (date, amount, interest, projected = null) => ([
    { id: `${date}-p`, account_id: "L1", txn_date: date, description: "Loan Payment", source: "Note", deposit: amount, withdrawal: 0, projected },
    { id: `${date}-i`, account_id: "L1", txn_date: date, description: "Loan Payment", source: "Note Interest", deposit: 0, withdrawal: interest, projected },
  ]);
  const txns = [
    ...pay("2026-01-15", 100, 10),
    ...pay("2026-02-15", 100, 10),
    ...pay("2026-03-15", 100, 10),
    ...pay("2026-04-15", 100, 10, "loan-mirror:L1"),
    ...pay("2026-05-15", 100, 10, "loan-mirror:L1"),
  ];

  const [r] = loanPayoffDrift(txns, [loan], [], { asOf });

  // 3 real payments × $90 principal = $270 paid down against a $1,000 opening.
  check(r.owed === 730, `owed is the balance as of ${asOf} ($730 = 1000 − 3×90), not the maturity balance (got $${r.owed})`);
  check(round2(-accountBalance(txns, loan)) === 550,
    `and the UNFILTERED whole-ledger balance really is different ($550) — proving the asOf filter is load-bearing`);

  // 3 months of activity, $90 principal each → $90/mo, NOT $100 (the payment)
  // and NOT inflated by the two projected rows.
  check(r.actualValue === 90, `actualMonthly is principal paydown ($90/mo), not the $100 payment (got $${r.actualValue})`);
  const withProjectedCounted = round2((90 * 5) / 3);
  check(r.actualValue !== withProjectedCounted, `and the projected rows did not inflate it (would have been $${withProjectedCounted}/mo)`);

  check(r.planValue === 100, "plan side falls back to accounts.data.monthly_payment when no debt_payoff target matches");
  check(r.targetMonth === "2026-12", "target payoff falls back to accounts.data.maturity");
  check(r.matchedPlanId === null, "matchedPlanId is null when nothing matched");
  check(r.id === "loan:L1", "row id is namespaced `loan:<accountId>`, so it can't collide with a plan target id");

  // A hand-entered target naming the lender wins over accounts.data.
  const target = { id: "T1", kind: "debt_payoff", owner: "woody", name: "Auto", data: { monthly_payment: 250, target_date: "2027-01-31", sources: ["Test Bank"] } };
  const [r2] = loanPayoffDrift(txns, [loan], [target], { asOf });
  check(r2.planValue === 250 && r2.targetMonth === "2027-01", "a debt_payoff target matching the lender overrides accounts.data's plan side");
  check(r2.matchedPlanId === "T1", "and reports matchedPlanId so the caller can drop the now-redundant hand-entered row");

  // Owner scoping, same rule as cardAccounts.
  check(loanPayoffDrift(txns, [loan], [], { owner: "rajna", asOf }).length === 0, "owner scoping excludes another person's loan");
  check(loanPayoffDrift(txns, [loan], [], { owner: "woody", asOf }).length === 1, "…and includes their own");
  check(loanPayoffDrift(txns, [{ ...loan, owner: "shared" }], [], { owner: "rajna", asOf }).length === 1, "…and a shared loan shows for either person");

  // A loan with no payments at all must not divide by zero.
  const [r3] = loanPayoffDrift([], [loan], [], { asOf });
  check(r3.actualValue === 0 && r3.owed === 1000 && r3.detail === "no payments yet",
    "a loan with no payments reports $0/mo and the full balance, not NaN");
}

// ---------------------------------------------------------------------------
// 2. Field integrity — the numbers must match the prose
// ---------------------------------------------------------------------------

head("2. field integrity — the numeric fields agree with `detail`");

{
  const r = debtPayoffResult({
    id: "x", name: "Card", owner: "woody", balance: 1000, actualMonthly: 100,
    planMonthly: 100, targetDate: "2027-06-30",
    bonuses: [{ date: "2027-01-01", amount: 400 }, { date: "2020-01-01", amount: 999 }],
    asOf: "2026-01-01",
  });
  check(r.owed === 600, `owed nets out only FUTURE one-time payments ($1000 − $400 = $600, the $999 past one ignored) — got $${r.owed}`);
  check(r.detail.includes("$600") === false && r.detail.includes("incl. $400 one-time"), "detail names the one-time payment it applied");
  check(r.projectedMonth === "2026-07", `projectedMonth is ceil(600/100)=6 months on from asOf (got ${r.projectedMonth})`);
  check(r.detail.includes(r.projectedMonth), "and detail quotes the same projected month");
  check(r.targetMonth === "2027-06" && r.detail.includes("2027-06"), "targetMonth is the target_date's month, as quoted in detail");

  const paid = debtPayoffResult({ id: "y", name: "Done", owner: "woody", balance: 0, actualMonthly: 0, asOf: "2026-01-01" });
  check(paid.owed === 0 && paid.status === "good", "a zero balance is `good`, with owed clamped at 0");

  const over = debtPayoffResult({ id: "z", name: "Over", owner: "woody", balance: 100, actualMonthly: 0, bonuses: [{ date: "2027-01-01", amount: 500 }], asOf: "2026-01-01" });
  check(over.owed === 0, "a one-time payment larger than the balance clamps owed to 0 rather than going negative");
}

{
  // savedToDate must be the posted-only subset of the plan-funded figure.
  const txns = [
    { id: "a", account_id: "S1", txn_date: "2026-01-15", description: "Savings", source: "HYSA", deposit: 0, withdrawal: 100 },
    { id: "b", account_id: "S1", txn_date: "2026-02-15", description: "Savings", source: "HYSA", deposit: 0, withdrawal: 100 },
    { id: "c", account_id: "S1", txn_date: "2026-09-15", description: "Savings", source: "HYSA", deposit: 0, withdrawal: 100, projected: "biweekly:hysa" },
  ];
  const goal = { id: "G1", kind: "savings_goal", owner: "woody", name: "Pot", data: { target_amount: 400, start_date: "2026-01-01", end_date: "2026-12-31", sources: ["HYSA"] } };
  const [g] = computeDrift(txns, [goal], { asOf: "2026-03-01" });
  check(g.actualValue === 300, `actualValue is what the PLAN funds, projections included ($300) — got $${g.actualValue}`);
  check(g.savedToDate === 200, `savedToDate is only what has posted by asOf ($200) — got $${g.savedToDate}`);
  check(g.savedToDate <= g.actualValue, "savedToDate never exceeds actualValue");
  check(g.detail.includes("$200 saved so far"), "and detail quotes the same saved-so-far figure");
  check(g.startDate === "2026-01-01" && g.endDate === "2026-12-31", "start/end dates ride along so a caller needn't re-read data");
  check(g.rolledOver === 0, "a goal with nothing ahead of it in its source chain reports rolledOver 0");
}

{
  // Two goals on one source pool: the first overfunds, the remainder rolls to
  // the second, and `rolledOver` must name the amount `detail` describes.
  const txns = [{ id: "a", account_id: "S1", txn_date: "2026-01-15", description: "Savings", source: "HYSA", deposit: 0, withdrawal: 500 }];
  const first = { id: "G1", kind: "savings_goal", owner: "woody", name: "First", data: { target_amount: 200, start_date: "2026-01-01", end_date: "2026-06-30", sources: ["HYSA"] } };
  const second = { id: "G2", kind: "savings_goal", owner: "woody", name: "Second", data: { target_amount: 400, start_date: "2026-01-01", end_date: "2026-12-31", sources: ["HYSA"] } };
  const [a, b] = computeDrift(txns, [first, second], { asOf: "2026-03-01" });
  check(a.rolledOver === 0, "the earliest goal in a chain rolls nothing in");
  check(b.rolledOver === 300, `the next goal reports the $300 rolled into it (got $${b.rolledOver})`);
  check(b.detail.includes("incl. $300 rolled over"), "…matching the figure `detail` states");
  check(b.actualValue === 800, "…and its plan-funded total includes both the carry and its own window");
}

// ---------------------------------------------------------------------------
// 3. The real ledger — the Pay down composition rule
// ---------------------------------------------------------------------------

head("3. the real ledger — every debt appears exactly once");

if (!existsSync(DB_FILE)) {
  console.log(`  ⚠  skipped: no local/dashboard.db. Everything else runs regardless.`);
} else {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const sp = (s) => { try { return JSON.parse(s || "{}"); } catch { return {}; } };
  const accounts = db.prepare("SELECT * FROM accounts WHERE deleted_at IS NULL").all().map((a) => ({ ...a, data: sp(a.data) }));
  const transactions = db.prepare("SELECT * FROM transactions WHERE deleted_at IS NULL").all();
  const planTargets = db.prepare("SELECT * FROM plan_targets WHERE deleted_at IS NULL").all().map((p) => ({ ...p, data: sp(p.data) }));
  const asOf = new Date().toISOString().slice(0, 10);

  const cards = cardPayoffDrift(transactions, accounts, planTargets, { asOf });
  const loans = loanPayoffDrift(transactions, accounts, planTargets, { asOf });
  const absorbed = [...cards, ...loans].map((r) => r.matchedPlanId).filter(Boolean);
  const absorbedSet = new Set(absorbed);
  const standalone = computeDrift(transactions, planTargets.filter((t) => t.kind === "debt_payoff" && !absorbedSet.has(t.id)), { asOf });

  const allTargets = planTargets.filter((t) => t.kind === "debt_payoff");
  check(absorbed.length === absorbedSet.size, `no plan target is absorbed by two accounts at once (${absorbed.length} absorptions, ${absorbedSet.size} distinct)`);
  check(absorbed.every((id) => allTargets.some((t) => t.id === id)), "every matchedPlanId names a real, undeleted debt_payoff target");
  check(absorbedSet.size + standalone.length === allTargets.length,
    `absorbed (${absorbedSet.size}) + standalone (${standalone.length}) covers all ${allTargets.length} debt_payoff targets exactly once`);

  const loanAccounts = accounts.filter((a) => a.type === "loan");
  check(loans.length === loanAccounts.length, `one row per loan account (${loans.length} of ${loanAccounts.length})`);
  for (const r of loans) {
    const a = loanAccounts.find((x) => `loan:${x.id}` === r.id);
    const rows = transactions.filter((t) => t.account_id === a.id && t.txn_date <= asOf);
    check(r.owed === Math.max(0, round2(-accountBalance(rows, a))),
      `${a.name}: owed ($${r.owed}) equals the as-of-${asOf} ledger balance`);
    const hasFuture = transactions.some((t) => t.account_id === a.id && t.txn_date > asOf);
    if (hasFuture) {
      check(r.owed !== Math.max(0, round2(-accountBalance(transactions.filter((t) => t.account_id === a.id), a))),
        `${a.name}: and differs from the whole-ledger balance, as it must (it carries ${transactions.filter((t) => t.account_id === a.id && t.txn_date > asOf).length} future mirrored rows)`);
    }
  }

  for (const r of [...cards, ...loans, ...standalone]) {
    check(r.owed >= 0, `${r.name}: owed is never negative (got $${r.owed})`);
    check(["good", "warn", "bad"].includes(r.status), `${r.name}: status is one of good/warn/bad (got ${r.status})`);
  }

  for (const g of computeDrift(transactions, planTargets.filter((t) => t.kind === "savings_goal"), { asOf })) {
    check(g.savedToDate <= g.actualValue + 0.005, `${g.name}: savedToDate ($${g.savedToDate}) ≤ plan-funded ($${g.actualValue})`);
    check(g.savedToDate >= 0, `${g.name}: savedToDate is never negative`);
  }

  db.close();
}

// ---------------------------------------------------------------------------

head(failures === 0 ? "✅ every check passed" : `✗ ${failures} check(s) failed`);
console.log(
  failures === 0
    ? "loanPayoffDrift reads a loan's balance as of today (not at maturity) and its real principal\ncadence (not its payment); the Pay down composition shows every debt exactly once."
    : "Read the ✗ lines above."
);
process.exit(failures === 0 ? 0 : 1);
