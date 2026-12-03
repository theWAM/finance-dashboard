// Part 2 of the woody-checking reconciliation (#60): Zelle.
//
// Two things this fixes, for 2026-01-17..2026-10-31:
//
// 1. RELABEL. Six deposit rows sit under source "Rajna Affirm"/description
//    "Bill" or "Loan Payment" — not anything the Affirm merchant pattern
//    would produce. Five are real Zelle credits FROM Ruwaida/Rajna (matched
//    to the CSV by amount, nearest date — see MANUAL_RELABEL below); the
//    sixth ($200, 2026-10-25) is a real $200 "ACH Deposit From Goldman Sachs
//    Ba MONTILUSWOODY" dated 2026-10-26 in the CSV — money moving BACK from a
//    HYSA goal into checking, not a Zelle at all. Relabeling only; the money
//    was always correctly counted toward the balance, just miscategorized.
//
// 2. FILL. The real statement has 70 Zelle rows in this window; the ledger
//    (after the relabel) has 17. The other 53 were simply never entered. No
//    per-sender naming convention exists in the hand-entered rows (they're
//    all generically "Zelle transfer"), so missing ones are inserted the same
//    way rather than inventing per-person names the household never used.
//    Matched (already-present) rows are found by amount + nearest date, same
//    discipline as the rest of this reconciliation.
//
// Usage: node local/fix-woody-checking-zelle.js [--commit]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import db from "./db.js";

const ACCOUNT_ID = "woody-checking";
const START = "2026-01-17";
const END = "2026-10-31";
const CSV_PATH = join(homedir(), "Downloads", "year's values", "woody_discover.csv");
const commit = process.argv.includes("--commit");
const now = () => new Date().toISOString();

const MANUAL_RELABEL = [
  // existing row (date, old amount) -> corrected {txn_date, description, source}
  { find: { txn_date: "2026-07-01", deposit: 400 }, set: { description: "Zelle", source: "Zelle transfer" } },
  { find: { txn_date: "2026-07-31", deposit: 400 }, set: { txn_date: "2026-08-05", description: "Zelle", source: "Zelle transfer" } },
  { find: { txn_date: "2026-08-30", deposit: 400 }, set: { description: "Zelle", source: "Zelle transfer" } },
  { find: { txn_date: "2026-09-30", deposit: 600 }, set: { description: "Zelle", source: "Zelle transfer" } },
  { find: { txn_date: "2026-10-31", deposit: 400 }, set: { description: "Zelle", source: "Zelle transfer" } },
  { find: { txn_date: "2026-10-25", deposit: 200 }, set: { txn_date: "2026-10-26", description: "Savings", source: "Goldman Sachs (HYSA withdrawal)" } },
];

const num = (s) => (s && s.startsWith("$") ? parseFloat(s.slice(1)) : parseFloat(s) || 0);
const toIso = (mdy) => { const [m, d, y] = mdy.split("/"); return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`; };
const csvRows = readFileSync(CSV_PATH, "utf8").split("\n").filter(Boolean).slice(1).map((l) => {
  const [date, desc, , debit, credit] = l.split(",");
  return { iso: toIso(date), desc, debit: num(debit), credit: num(credit) };
}).filter((r) => r.iso >= START && r.iso <= END && /zelle/i.test(r.desc));

console.log(`${commit ? "COMMITTING" : "DRY RUN"} — Zelle, ${START}..${END}\n`);

// --- step 1: relabel ----------------------------------------------------
console.log("-- relabel --");
const relabelPlan = [];
for (const r of MANUAL_RELABEL) {
  const row = db.prepare(
    `SELECT * FROM transactions WHERE account_id = ? AND deleted_at IS NULL AND source = 'Rajna Affirm'
     AND txn_date = ? AND deposit = ?`
  ).get(ACCOUNT_ID, r.find.txn_date, r.find.deposit);
  if (!row) { console.log(`  NOT FOUND: ${r.find.txn_date} $${r.find.deposit} — skipping`); continue; }
  relabelPlan.push({ row, set: r.set });
  console.log(`  ${row.txn_date} $${row.deposit} "${row.source}" -> ${JSON.stringify(r.set)}`);
}

// --- step 2: fill genuinely-missing Zelle rows ---------------------------
const existingAfterRelabel = db.prepare(
  `SELECT id, txn_date, deposit, withdrawal FROM transactions
   WHERE account_id = ? AND deleted_at IS NULL AND description = 'Zelle' AND txn_date BETWEEN ? AND ?`
).all(ACCOUNT_ID, START, END);
// plus the 5 about to be relabeled to Zelle (not yet committed, so not in the query above)
const willBeZelle = relabelPlan.filter((p) => p.set.description === "Zelle").map((p) => p.row);
const pool = [...existingAfterRelabel, ...willBeZelle];
const used = new Set();
const DAY = 86400000;

const toInsert = [];
let occurrence = new Map();
for (const r of csvRows) {
  const signed = r.credit - r.debit;
  const best = pool
    .filter((p) => !used.has(p.id))
    .map((p) => ({ p, days: Math.abs(new Date(p.txn_date) - new Date(r.iso)) / DAY }))
    .filter(({ p, days }) => Math.abs(((p.deposit || 0) - (p.withdrawal || 0)) - signed) < 0.005 && days <= 10)
    .sort((a, b) => a.days - b.days)[0];
  if (best) { used.add(best.p.id); continue; }
  const key = `${r.iso}|${signed}`;
  const n = occurrence.get(key) || 0;
  occurrence.set(key, n + 1);
  toInsert.push({
    txn_date: r.iso,
    description: "Zelle",
    source: "Zelle transfer",
    deposit: r.credit || 0,
    withdrawal: r.debit || 0,
    note: `Discover Bank · ${r.desc}`,
    external_id: `recon60:zelle:${r.iso}:${r.debit}:${r.credit}:${n}`,
  });
}
console.log(`\n-- fill -- ${csvRows.length} real Zelle rows, ${pool.length - (pool.length - used.size)} already matched, ${toInsert.length} to insert`);
const insNet = toInsert.reduce((a, r) => a + r.deposit - r.withdrawal, 0);
console.log(`insert net: ${insNet.toFixed(2)}`);

if (!commit) { console.log("\nDry run only — pass --commit to write."); process.exit(0); }

const ts = now();
const batch = `recon60-zelle-${ts}`;
const updateStmt = db.prepare("UPDATE transactions SET txn_date = ?, description = ?, source = ?, updated_at = ? WHERE id = ?");
const insert = db.prepare(`INSERT INTO transactions
  (id, account_id, owner, txn_date, description, source, deposit, withdrawal, note, external_id, import_batch, created_at, updated_at)
  VALUES (?, ?, 'woody', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

db.exec("BEGIN");
try {
  for (const { row, set } of relabelPlan) {
    updateStmt.run(set.txn_date ?? row.txn_date, set.description, set.source, ts, row.id);
  }
  for (const r of toInsert) {
    insert.run(randomUUID(), ACCOUNT_ID, r.txn_date, r.description, r.source, r.deposit, r.withdrawal, r.note, r.external_id, batch, ts, ts);
  }
  db.exec("COMMIT");
} catch (e) { db.exec("ROLLBACK"); throw e; }
console.log(`\nDone. Relabeled ${relabelPlan.length}, inserted ${toInsert.length}. Revert inserts with: node local/fix-woody-checking-2026.js --revert ${batch}`);
