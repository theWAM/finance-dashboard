// Part 3 of the woody-checking reconciliation (#60): the Marcus/Goldman Sachs
// HYSA goals, for 2026-01-17..2026-10-31.
//
// Unlike the single-merchant classes in fix-woody-checking-2026.js, the bank's
// generic "ACH Withdrawal GOLDMAN SACHS BA TRANSFER" string can't say which of
// six named goals (Emergency/Vacation/Apartment/Wedding/Honeymoon/Ring) a
// contribution went to, so this does NOT wholesale-replace. Three things,
// found by comparing the hand rows' MONTHLY total against the real CSV's
// monthly total (debits and credits tracked separately, since the household
// never hand-entered a withdrawal-BACK-to-checking event at all):
//
// 1. One exact, verifiable row error: 2026-03-19 "Emergency HYSA" is $100 in
//    the ledger; the real statement's only 03-19 Goldman Sachs debit is $50.
//    Corrected directly rather than left as a flagged adjustment, since the
//    specific wrong row is known.
//
// 2. Nine real "ACH Deposit From Goldman Sachs" credits — money moving BACK
//    from a HYSA goal into checking — that were never entered by hand at all
//    (the tenth, 2026-10-26 $200, was already relabeled in
//    fix-woody-checking-zelle.js). Inserted as deposits under the same
//    "Goldman Sachs (HYSA withdrawal)" naming.
//
// 3. Five months (May, Jun, Aug, Sep, Oct) where the hand total and the real
//    debit total disagree by $5-$50 and the error isn't isolable to one row
//    (the per-day split into six goals is itself a judgment call the bank
//    text can't resolve). Inserted as a flagged, dated adjustment under
//    description "Savings" rather than guessed into one of the six goals —
//    same principle as card-rules.js's `_needsCategory`: unknown stays
//    visible, never silently assigned.
//
// Usage: node local/fix-woody-checking-hysa.js [--commit]

import { randomUUID } from "node:crypto";
import db from "./db.js";

const ACCOUNT_ID = "woody-checking";
const commit = process.argv.includes("--commit");
const now = () => new Date().toISOString();
const ts = now();

console.log(`${commit ? "COMMITTING" : "DRY RUN"} — HYSA, 2026-01-17..2026-10-31\n`);

// --- 1. the one exact row fix ------------------------------------------
console.log("-- row fix --");
const marchRow = db.prepare(
  `SELECT * FROM transactions WHERE account_id = ? AND deleted_at IS NULL
   AND source = 'Emergency HYSA' AND txn_date = '2026-03-19' AND withdrawal = 100`
).get(ACCOUNT_ID);
if (marchRow) console.log(`  2026-03-19 Emergency HYSA: $100 -> $50 (real Goldman Sachs debit that day is $50)`);
else console.log("  2026-03-19 $100 Emergency HYSA row NOT FOUND — skipping");

// --- 2. the missing withdrawal-back-to-checking credits -----------------
const MISSING_CREDITS = [
  { txn_date: "2026-05-18", amount: 65.00 },
  { txn_date: "2026-06-17", amount: 16.00 },
  { txn_date: "2026-06-18", amount: 10.00 },
  { txn_date: "2026-07-03", amount: 200.00 },
  { txn_date: "2026-07-10", amount: 284.00 },
  { txn_date: "2026-07-24", amount: 219.84 },
  { txn_date: "2026-09-16", amount: 100.00 },
  { txn_date: "2026-09-24", amount: 130.00 },
  { txn_date: "2026-10-08", amount: 40.00 },
];
console.log(`\n-- missing withdrawal-back credits -- ${MISSING_CREDITS.length} rows, net +${MISSING_CREDITS.reduce((a, r) => a + r.amount, 0).toFixed(2)}`);
for (const r of MISSING_CREDITS) console.log(`  ${r.txn_date}  +$${r.amount.toFixed(2)}`);

// --- 3. flagged monthly adjustments --------------------------------------
// sign: positive = hand total was LOW (insert a withdrawal to bring it up to
// the real total); negative = hand total was HIGH (insert a deposit to bring
// it back down).
const ADJUSTMENTS = [
  { txn_date: "2026-05-31", amount: 5.00 },
  { txn_date: "2026-06-30", amount: 10.00 },
  { txn_date: "2026-08-31", amount: -50.00 },
  { txn_date: "2026-09-30", amount: 50.00 },
  { txn_date: "2026-10-31", amount: 40.00 },
];
console.log(`\n-- flagged adjustments -- net ${ADJUSTMENTS.reduce((a, r) => a - r.amount, 0).toFixed(2)}`);
for (const r of ADJUSTMENTS) console.log(`  ${r.txn_date}  ${r.amount >= 0 ? "withdrawal" : "deposit"} $${Math.abs(r.amount).toFixed(2)}`);

if (!commit) { console.log("\nDry run only — pass --commit to write."); process.exit(0); }

const batch = `recon60-hysa-${ts}`;
const insert = db.prepare(`INSERT INTO transactions
  (id, account_id, owner, txn_date, description, source, deposit, withdrawal, note, external_id, import_batch, created_at, updated_at)
  VALUES (?, ?, 'woody', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

db.exec("BEGIN");
try {
  if (marchRow) {
    db.prepare("UPDATE transactions SET withdrawal = 50, updated_at = ? WHERE id = ?").run(ts, marchRow.id);
  }
  for (const r of MISSING_CREDITS) {
    insert.run(randomUUID(), ACCOUNT_ID, r.txn_date, "Savings", "Goldman Sachs (HYSA withdrawal)", r.amount, 0,
      "Discover Bank · ACH Deposit From Goldman Sachs Ba MONTILUSWOODY",
      `recon60:hysa-credit:${r.txn_date}:${r.amount}`, batch, ts, ts);
  }
  for (const r of ADJUSTMENTS) {
    const deposit = r.amount < 0 ? Math.abs(r.amount) : 0;
    const withdrawal = r.amount > 0 ? r.amount : 0;
    insert.run(randomUUID(), ACCOUNT_ID, r.txn_date, "Savings", "Reconciliation adjustment — needs goal allocation",
      deposit, withdrawal, "2026 reconciliation #60: monthly HYSA total vs statement disagreed by an amount no single row explained",
      null, batch, ts, ts);
  }
  db.exec("COMMIT");
} catch (e) { db.exec("ROLLBACK"); throw e; }
console.log(`\nDone. Revert inserts with: node local/fix-woody-checking-2026.js --revert ${batch}`);
