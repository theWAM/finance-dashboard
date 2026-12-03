// Keeps wf-auto-loan and student-loan's ledgers extended to match
// woody-checking's current forecast — see shared/loan-mirror.js for why this
// isn't a row-for-row copy. Safe to re-run any time (e.g. every publish,
// since the recurring engine's projection horizon moves as time passes):
// previous "loan-mirror:<accountId>" rows are tombstoned before the current
// checking forecast is re-amortized, so it never double-counts and always
// reflects whatever checking is projecting right now.
//
// Usage: node local/sync-loan-ledgers.js [--commit]
import { randomUUID } from "node:crypto";
import db from "./db.js";
import { LOAN_LINKS, computeLoanMirrorRows, loanMirrorMarker } from "../shared/loan-mirror.js";

export function syncLoanLedgers(database, { commit = false } = {}) {
  const ts = new Date().toISOString();
  const results = [];

  if (commit) database.exec("BEGIN");
  try {
    for (const link of LOAN_LINKS) {
      const account = database.prepare("SELECT * FROM accounts WHERE id = ?").get(link.accountId);
      if (!account) { results.push({ link, skipped: "account not found" }); continue; }

      const marker = loanMirrorMarker(link.accountId);
      const stalePrior = database.prepare(
        "SELECT id FROM transactions WHERE account_id = ? AND projected = ? AND deleted_at IS NULL"
      ).all(link.accountId, marker);

      if (commit && stalePrior.length) {
        const tombstone = database.prepare("UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ?");
        for (const r of stalePrior) tombstone.run(ts, ts, r.id);
      }

      // Re-read with any prior mirror rows excluded (committed) or still
      // present (dry run) — dry run ignores them anyway since
      // computeLoanMirrorRows anchors on the latest row regardless of
      // whether it's a real payment or a previous mirror guess; only report
      // the removal, don't double-amortize.
      const loanTxns = database.prepare(
        "SELECT * FROM transactions WHERE account_id = ? AND deleted_at IS NULL"
      ).all(link.accountId).filter((t) => commit || t.projected !== marker);
      const checkingTxns = database.prepare(
        "SELECT * FROM transactions WHERE account_id = ? AND source = ? AND deleted_at IS NULL"
      ).all(link.checkingAccountId, link.source);

      const newRows = computeLoanMirrorRows({ link, account, loanTxns, checkingTxns });
      results.push({ link, account, stalePriorCount: stalePrior.length, newRows });

      if (commit) {
        const insert = database.prepare(`INSERT INTO transactions
          (id, account_id, owner, txn_date, description, source, deposit, withdrawal, note, projected, import_batch, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const batch = `loan-mirror-${ts}`;
        for (const r of newRows) {
          insert.run(randomUUID(), r.account_id, r.owner, r.txn_date, r.description, r.source,
            r.deposit, r.withdrawal, r.note, r.projected, batch, ts, ts);
        }
      }
    }
    if (commit) database.exec("COMMIT");
  } catch (e) {
    if (commit) database.exec("ROLLBACK");
    throw e;
  }
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const commit = process.argv.includes("--commit");
  console.log(`${commit ? "COMMITTING" : "DRY RUN"} — loan ledger mirror sync\n`);
  const results = syncLoanLedgers(db, { commit });
  for (const { link, account, skipped, stalePriorCount, newRows } of results) {
    if (skipped) { console.log(`${link.accountId}: ${skipped}`); continue; }
    console.log(`${account.name}`);
    if (stalePriorCount) console.log(`  removing ${stalePriorCount} previous mirror row(s)`);
    if (!newRows.length) { console.log("  nothing to project — checking has no future rows for this source"); continue; }
    const months = newRows.length / 2;
    const total = newRows.reduce((s, r) => s + r.deposit - r.withdrawal, 0);
    console.log(`  projecting ${months} month(s) forward, through ${newRows[newRows.length - 1].txn_date}, +$${total.toFixed(2)} principal`);
  }
  console.log(commit ? "\nDone." : "\nDry run only — pass --commit to write.");
}
