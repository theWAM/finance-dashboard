// Repairs woody-checking for 2026-01-17 .. 2026-10-31 against the authoritative
// full-year Discover export the user supplied in ~/Downloads/year's values/
// (woody_discover.csv, with the bank's own post-transaction Balance column).
//
// WHY THIS EXISTS. The account's computed balance had drifted deeply negative
// relative to every real statement. A per-class month-by-month comparison
// (ledger net vs real net, grouped by merchant class so the bank's generic
// aggregate strings and odd-cent transfer splits don't look like mismatches)
// found several single-merchant classes — Car Note, Chase Card, Capital One,
// Apple Card, Affirm/Rajna Affirm, Student Loans, Progressive Car Insurance,
// Braces, Home Warranty, Cashapp — where the hand-entered rows for this window
// disagree with the real statement on DATE or AMOUNT (never on which goal the
// money went to, since each of these is already a single canonical name with
// no sub-account ambiguity). For those classes the safest fix is a wholesale
// per-class replace: delete the existing rows for that class in this window,
// insert the real ones from the CSV with the renamed/categorized source the
// household already uses (shared/card-rules.js `card_rule`s), fingerprinted so
// a future re-upload of the same statement dedupes cleanly.
//
// Deliberately NOT touched here: the GOLDMAN SACHS (HYSA) / FID BKG
// (Fidelity) aggregate classes, where the bank's generic string can't say
// which of several named sub-goals/sub-accounts the money went to — replacing
// those wholesale would erase information only the hand entries carry. The
// "other" catch-all (one-off purchases) is also not touched here — see the
// investigation notes for what's planned there.
//
// Usage:
//   node local/fix-woody-checking-2026.js                 # dry run (default)
//   node local/fix-woody-checking-2026.js --commit         # write
//   node local/fix-woody-checking-2026.js --revert <batch> # undo one run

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
const revertIdx = process.argv.indexOf("--revert");
const now = () => new Date().toISOString();

// --- revert -----------------------------------------------------------------
if (revertIdx !== -1) {
  const batch = process.argv[revertIdx + 1];
  if (!batch) { console.error("usage: --revert <import_batch>"); process.exit(1); }
  const ts = now();
  const info = db.prepare("UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE import_batch = ? AND deleted_at IS NULL")
    .run(ts, ts, batch);
  console.log(`Reverted ${info.changes} row(s) from batch ${batch}.`);
  process.exit(0);
}

// --- classes to wholesale-replace -------------------------------------------
// Each: a regex on the CSV's raw `Transaction Description`, and the canonical
// {source, description} the household already uses (so the existing-row
// lookup and the fresh insert agree on spelling).
const CLASSES = [
  { re: /WELLS FARGO BANK NA/i, source: "Car Note", description: "Loan Payment" },
  { re: /CHASE CREDIT CRD/i, source: "Chase Card", description: "Credit Card Payment" },
  { re: /CAPITAL ONE MOBILE PMT/i, source: "Capital One", description: "Credit Card Payment" },
  { re: /APPLECARD GSBANK PAYMENT/i, source: "Apple Card", description: "Credit Card Payment" },
  // Order matters: the longer/more specific Rajna string must be tried first,
  // or every Affirm debit would fall into the generic bucket.
  { re: /AFFIRM\.COM PAYME AFFIRM\.COM/i, source: "Rajna Affirm", description: "Loan Payment" },
  { re: /AFFIRM\.COM PAYM/i, source: "Affirm", description: "Loan Payment" },
  { re: /ADVS ED SERV.*STUDNTLOAN/i, source: "Student Loans", description: "Loan Payment" },
  { re: /PROG PREMIER INS/i, source: "Progressive Car Insurance", description: "Bill" },
  { re: /SMILES FOREVER/i, source: "Braces", description: "Bill" },
  { re: /AHS\.COM/i, source: "Home Warranty", description: "Bill" },
  { re: /CASH APP\*CASH A/i, source: "Cashapp", description: "Bill" },
];

function classify(desc) {
  for (const c of CLASSES) if (c.re.test(desc)) return c;
  return null;
}

// --- load the authoritative CSV ----------------------------------------------
const lines = readFileSync(CSV_PATH, "utf8").split("\n").filter(Boolean);
const header = lines[0];
if (!/^Transaction Date,Transaction Description,Transaction Type,Debit,Credit,Balance/.test(header)) {
  throw new Error(`unexpected header in ${CSV_PATH}: ${header}`);
}
const num = (s) => (s && s.startsWith("$") ? parseFloat(s.slice(1)) : parseFloat(s) || 0);
const toIso = (mdy) => { const [m, d, y] = mdy.split("/"); return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`; };

const csvRows = lines.slice(1).map((l) => {
  const [date, desc, , debit, credit] = l.split(",");
  return { iso: toIso(date), desc, debit: num(debit), credit: num(credit) };
}).filter((r) => r.iso >= START && r.iso <= END);

// --- plan the writes ----------------------------------------------------------
const byClass = new Map(CLASSES.map((c) => [c.source, { toDelete: [], toInsert: [] }]));

// "Rajna Affirm" turned out to also carry 5 deposit rows that are real Zelle
// reimbursements FROM Rajna, mislabeled under this source — not anything the
// CSV's Affirm-withdrawal pattern would ever produce (verified against the
// CSV: each amount/date matches a real "Zelle Payment From RUWAIDA..." credit
// exactly). Deleting those would remove real money with nothing in this
// script's insert set to replace it, so they're excluded from deletion here;
// the `zelle` class (not yet automated) is where they get relabeled.
const PRESERVE_DEPOSITS_FOR = new Set(["Rajna Affirm"]);

for (const cls of CLASSES) {
  const extra = PRESERVE_DEPOSITS_FOR.has(cls.source) ? "AND withdrawal > 0" : "";
  const existing = db.prepare(
    `SELECT id, withdrawal, deposit FROM transactions
     WHERE account_id = ? AND deleted_at IS NULL AND source = ? ${extra} AND txn_date BETWEEN ? AND ?`
  ).all(ACCOUNT_ID, cls.source, START, END);
  byClass.get(cls.source).toDelete.push(...existing);
}

let occurrence = new Map(); // de-dupe identical same-day rows, same fingerprint formula spirit as assignExternalIds
for (const row of csvRows) {
  const cls = classify(row.desc);
  if (!cls) continue;
  const key = `${row.iso}|${cls.source}|${row.debit}|${row.credit}`;
  const n = occurrence.get(key) || 0;
  occurrence.set(key, n + 1);
  byClass.get(cls.source).toInsert.push({
    txn_date: row.iso,
    description: cls.description,
    source: cls.source,
    deposit: row.credit || 0,
    withdrawal: row.debit || 0,
    note: `Discover Bank · ${row.desc}`,
    external_id: `recon60:${cls.source.toLowerCase().replace(/\s+/g, "-")}:${row.iso}:${row.debit}:${row.credit}:${n}`,
  });
}

const batch = `recon60-${now()}`;
let totalDel = 0, totalIns = 0, netDelta = 0;
console.log(`${commit ? "COMMITTING" : "DRY RUN"} — window ${START}..${END}, batch ${batch}\n`);
for (const cls of CLASSES) {
  const { toDelete, toInsert } = byClass.get(cls.source);
  const delNet = toDelete.reduce((a, r) => a + (r.deposit || 0) - (r.withdrawal || 0), 0);
  const insNet = toInsert.reduce((a, r) => a + (r.deposit || 0) - (r.withdrawal || 0), 0);
  netDelta += insNet - delNet;
  totalDel += toDelete.length; totalIns += toInsert.length;
  console.log(
    `${cls.source.padEnd(26)} delete ${String(toDelete.length).padStart(3)} (net ${delNet.toFixed(2).padStart(9)})` +
    `  →  insert ${String(toInsert.length).padStart(3)} (net ${insNet.toFixed(2).padStart(9)})` +
    `   Δ ${(insNet - delNet).toFixed(2).padStart(9)}`
  );
}
console.log(`\nTOTAL: delete ${totalDel}, insert ${totalIns}, net balance change ${netDelta.toFixed(2)}`);

if (!commit) {
  console.log("\nDry run only — pass --commit to write. (Back up first: npm run backup.)");
  process.exit(0);
}

const ts = now();
const del = db.prepare("UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ?");
const insert = db.prepare(`INSERT INTO transactions
  (id, account_id, owner, txn_date, description, source, deposit, withdrawal, note, external_id, import_batch, created_at, updated_at)
  VALUES (?, ?, 'woody', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

db.exec("BEGIN");
try {
  for (const cls of CLASSES) {
    const { toDelete, toInsert } = byClass.get(cls.source);
    for (const r of toDelete) del.run(ts, ts, r.id);
    for (const r of toInsert) {
      insert.run(randomUUID(), ACCOUNT_ID, r.txn_date, r.description, r.source, r.deposit, r.withdrawal, r.note, r.external_id, batch, ts, ts);
    }
  }
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  throw e;
}
console.log(`\nDone. Revert with: node local/fix-woody-checking-2026.js --revert ${batch}`);
