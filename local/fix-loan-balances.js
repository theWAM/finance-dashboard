// Refresh the two loan accounts' opening_balance from fresh payoff quotes,
// the same back-derivation already used when wf-auto-loan was first seeded
// (see its `data.opening_basis`): opening_balance = -(payoff quote + principal
// paid so far this year), so the computed running balance matches what the
// servicer quotes today.
//
// wf-auto-loan: Wells Fargo auto payoff screen, $14,050.19 (was $14,062.85 on
// 2026-11-26 — this just rolls the quote forward a week).
//
// student-loan: was seeded with opening_balance 0 ("balance unknown" — the
// CSV export had payment history but no outstanding principal). The
// 2026-12-02 servicer screenshot gives the real total across all six Direct
// Loans ($21,739.99), so this fills in the real balance for the first time
// and drops "(balance unknown)" from the account name.
//
// Usage: node local/fix-loan-balances.js [--commit]
import db from "./db.js";

const commit = process.argv.includes("--commit");
const ts = new Date().toISOString();
const AS_OF = "2026-12-02";

function principalPaidSoFar(accountId) {
  const rows = db.prepare(
    "SELECT deposit, withdrawal FROM transactions WHERE account_id = ? AND deleted_at IS NULL"
  ).all(accountId);
  return rows.reduce((sum, r) => sum + r.deposit - r.withdrawal, 0);
}

const FIXES = [
  {
    id: "wf-auto-loan",
    payoff: 14050.19,
    renameTo: null,
    extraData: (data) => ({
      ...data,
      statements: { ...data.statements, as_of: AS_OF, payoff: 14050.19 },
    }),
    basisNote: (principalPaid, opening) =>
      `back-derived: ${AS_OF} payoff quote 14,050.19 + 2026 principal paid ${principalPaid.toFixed(2)} = ${Math.abs(opening).toFixed(2)}`,
  },
  {
    id: "student-loan",
    payoff: 21739.99,
    renameTo: "Woody — Student Loan",
    extraData: (data) => ({
      ...data,
      statements: { ...data.statements, as_of: AS_OF, payoff: 21739.99 },
      loans: [
        { id: "1-01", type: "Direct Loan - Subsidized", balance: 716.10, apr: 0.0405 },
        { id: "1-02", type: "Direct Loan - Unsubsidized", balance: 7003.89, apr: 0.0405 },
        { id: "1-03", type: "Direct Loan - Subsidized", balance: 5190.49, apr: 0.0353 },
        { id: "1-04", type: "Direct Loan - Unsubsidized", balance: 1957.36, apr: 0.0353 },
        { id: "1-05", type: "Direct Loan - Subsidized", balance: 5020.61, apr: 0.0175 },
        { id: "1-06", type: "Direct Loan - Unsubsidized", balance: 1851.54, apr: 0.0175 },
      ],
      note: "Outstanding principal confirmed by the 2026-12-02 servicer screenshot (6 Direct Loans, $21,739.99 total). opening_balance is back-derived the same way as wf-auto-loan: payoff quote + principal paid so far this year.",
    }),
    basisNote: (principalPaid, opening) =>
      `back-derived: ${AS_OF} payoff quote 21,739.99 + 2026 principal paid ${principalPaid.toFixed(2)} = ${Math.abs(opening).toFixed(2)}`,
  },
];

console.log(`${commit ? "COMMITTING" : "DRY RUN"} — loan balance refresh, as of ${AS_OF}\n`);

const plans = FIXES.map((fix) => {
  const row = db.prepare("SELECT * FROM accounts WHERE id = ?").get(fix.id);
  if (!row) {
    console.log(`  ${fix.id}: NOT FOUND — skipping`);
    return null;
  }
  const principalPaid = principalPaidSoFar(fix.id);
  const newOpening = -(fix.payoff + principalPaid);
  const data = JSON.parse(row.data || "{}");
  const newData = fix.extraData(data);
  newData.opening_basis = fix.basisNote(principalPaid, newOpening);
  console.log(`${row.name}`);
  console.log(`  opening_balance: ${row.opening_balance} -> ${newOpening.toFixed(2)}`);
  console.log(`  (payoff ${fix.payoff.toFixed(2)} + principal paid ${principalPaid.toFixed(2)})`);
  if (fix.renameTo) console.log(`  name: "${row.name}" -> "${fix.renameTo}"`);
  return { id: fix.id, newOpening, newData, renameTo: fix.renameTo };
}).filter(Boolean);

if (!commit) { console.log("\nDry run only — pass --commit to write."); process.exit(0); }

const update = db.prepare(
  "UPDATE accounts SET opening_balance = ?, data = ?, name = ?, updated_at = ? WHERE id = ?"
);
db.exec("BEGIN");
try {
  for (const p of plans) {
    const row = db.prepare("SELECT name FROM accounts WHERE id = ?").get(p.id);
    update.run(p.newOpening, JSON.stringify(p.newData), p.renameTo || row.name, ts, p.id);
  }
  db.exec("COMMIT");
} catch (e) { db.exec("ROLLBACK"); throw e; }
console.log("\nDone.");
