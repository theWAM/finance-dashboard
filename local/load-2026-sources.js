// Load the 2026 source statements (Marcus savings, Wells Fargo auto loan, student
// loan, Fidelity, plus the Jan–Feb checking/Apple backfill) into the ledger.
//
// The plan is built by local/build-2026-load-plan.py (PDF parsing lives there);
// this script owns every DB write. Idempotent: each row carries an `external_id`,
// and the whole load carries one `import_batch` so it can be undone.
//
// Usage:
//   node local/load-2026-sources.js              # dry run (default)
//   node local/load-2026-sources.js --commit
//   node local/load-2026-sources.js --revert <import_batch>

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import db from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const COMMIT = argv.includes("--commit");
const REVERT = argv.includes("--revert") ? argv[argv.indexOf("--revert") + 1] : null;
const now = new Date().toISOString();
const BATCH = `src2026-${now}`;

// ─────────────────────────────── revert ───────────────────────────────
if (REVERT) {
  const n = db.prepare("SELECT COUNT(*) c FROM transactions WHERE import_batch = ?").get(REVERT).c;
  const a = db.prepare("SELECT COUNT(*) c FROM accounts WHERE json_extract(data,'$.import_batch') = ?").get(REVERT).c;
  if (!n && !a) { console.error(`No rows carry import_batch '${REVERT}'.`); process.exit(1); }
  if (!COMMIT) {
    console.log(`Would hard-delete ${n} transaction(s) and ${a} account(s) for '${REVERT}'. Re-run with --commit.`);
    process.exit(0);
  }
  db.prepare("DELETE FROM transactions WHERE import_batch = ?").run(REVERT);
  db.prepare("DELETE FROM accounts WHERE json_extract(data,'$.import_batch') = ?").run(REVERT);
  console.log(`Reverted ${n} transaction(s) and ${a} account(s) (import_batch '${REVERT}').`);
  process.exit(0);
}

const plan = JSON.parse(readFileSync(join(__dirname, "2026-review", "load-plan.json"), "utf8"));
const fmt = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ───────────────────────── pre-flight checks ─────────────────────────
const problems = [];
const ids = plan.transactions.map((t) => t.external_id);
if (new Set(ids).size !== ids.length) problems.push(`duplicate external_id within the plan (${ids.length - new Set(ids).size})`);
const existingExt = new Set(
  db.prepare("SELECT external_id FROM transactions WHERE external_id IS NOT NULL").all().map((r) => r.external_id)
);
const collides = ids.filter((i) => existingExt.has(i));
if (collides.length) problems.push(`${collides.length} external_id(s) already in the ledger (already loaded?)`);
for (const a of plan.accounts) {
  const row = db.prepare("SELECT id FROM accounts WHERE id = ?").get(a.id);
  if (row) problems.push(`account '${a.id}' already exists`);
}
const known = new Set([...plan.accounts.map((a) => a.id),
  ...db.prepare("SELECT id FROM accounts WHERE deleted_at IS NULL").all().map((r) => r.id)]);
for (const t of plan.transactions) if (!known.has(t.account_id)) problems.push(`unknown account_id '${t.account_id}'`);
for (const t of plan.transactions) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.txn_date)) problems.push(`bad date '${t.txn_date}'`);
  if (t.deposit < 0 || t.withdrawal < 0) problems.push(`negative amount on ${t.external_id}`);
  if (t.deposit > 0 && t.withdrawal > 0) problems.push(`two-sided row ${t.external_id}`);
}

// ───────────────────────────── summary ─────────────────────────────
console.log(`\n${COMMIT ? "COMMIT" : "DRY RUN"} — 2026 source load\n`);
console.log("New accounts:");
for (const a of plan.accounts) {
  const n = plan.transactions.filter((t) => t.account_id === a.id).length;
  console.log(`  ${a.id.padEnd(22)} ${a.type.padEnd(11)} opening ${fmt(a.opening_balance).padStart(11)}  ${String(n).padStart(3)} rows`);
}
const byAcct = {};
for (const t of plan.transactions) {
  const k = t.account_id;
  byAcct[k] ??= { n: 0, dep: 0, wd: 0 };
  byAcct[k].n++; byAcct[k].dep += t.deposit; byAcct[k].wd += t.withdrawal;
}
console.log("\nTransactions by account:");
for (const [k, v] of Object.entries(byAcct).sort())
  console.log(`  ${k.padEnd(22)} ${String(v.n).padStart(3)} rows   +${fmt(v.dep).padStart(10)}  -${fmt(v.wd).padStart(10)}`);
console.log(`\nRow fixes: ${plan.fixes.length}`);
for (const f of plan.fixes)
  console.log(`  split ${f.id} (${f.was.txn_date} $${fmt(f.was.withdrawal)}) → ${f.into.map((i) => `${i.txn_date} $${fmt(i.withdrawal)}`).join(" + ")}`);

if (problems.length) {
  console.error(`\n✗ ${problems.length} pre-flight problem(s):`);
  for (const p of [...new Set(problems)].slice(0, 20)) console.error(`   - ${p}`);
  process.exit(1);
}
console.log("\n✅ pre-flight clean: unique external_ids, no collisions, all accounts resolvable");

if (!COMMIT) {
  console.log(`\nNothing written. Re-run with --commit to apply.\n`);
  process.exit(0);
}

// ───────────────────────────── write ─────────────────────────────
const insAcct = db.prepare(`INSERT INTO accounts
  (id, owner, type, name, opening_balance, data, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const insTxn = db.prepare(`INSERT INTO transactions
  (id, account_id, owner, txn_date, description, source, deposit, withdrawal, note,
   external_id, import_batch, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const updTxn = db.prepare(`UPDATE transactions
  SET txn_date = ?, withdrawal = ?, note = ?, updated_at = ? WHERE id = ?`);

db.exec("BEGIN");
try {
  for (const a of plan.accounts)
    insAcct.run(a.id, a.owner, a.type, a.name, a.opening_balance,
      JSON.stringify({ ...a.data, import_batch: BATCH }), now, now);
  for (const t of plan.transactions)
    insTxn.run(randomUUID(), t.account_id, t.owner, t.txn_date, t.description, t.source,
      t.deposit, t.withdrawal, t.note, t.external_id, BATCH, now, now);
  for (const f of plan.fixes) {
    if (f.kind !== "split_cashapp") continue;
    const [keep, ...rest] = f.into;
    updTxn.run(keep.txn_date, keep.withdrawal, keep.note, now, f.id);
    for (const r of rest)
      insTxn.run(randomUUID(), "woody-checking", "woody", r.txn_date, "Bill", "Cashapp",
        0, r.withdrawal, r.note, `disc:fix:cashapp:${r.txn_date}`, BATCH, now, now);
  }
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  console.error("✗ rolled back:", e.message);
  process.exit(1);
}
console.log(`\n✅ wrote ${plan.accounts.length} accounts + ${plan.transactions.length} transactions`);
console.log(`   import_batch → ${BATCH}`);
console.log(`   undo with: node local/load-2026-sources.js --revert ${BATCH} --commit\n`);
