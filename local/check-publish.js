// check:publish — nothing that identifies a real-world account may reach the
// published snapshot.
//
// `docs/data/snapshot.json` is committed and served by GitHub Pages, so every
// field in it is a public broadcast. Balances, transactions and plan figures
// being public is the published view's entire purpose and is NOT what this
// guards. What it guards is the narrow class that has no display purpose and
// carries real-world risk: a bank account number, which paired with a bank's
// public routing number is enough to attempt an ACH debit.
//
// Written 2026-12-01, after 11 identifiers (6 Marcus account numbers, the Wells
// Fargo Auto loan, 3 Fidelity accounts, the Vanguard plan number) plus 13
// transaction notes carrying account numbers transcribed off the statements
// were found live at https://thewam.github.io/finance-dashboard/data/snapshot.json.
//
// Two assertions, because the leak had two vectors and the first fix missed the
// second one entirely:
//   1. the structured one — `account_number` / `plan_number` keys in accounts.data
//   2. the free-text one — a raw 9+ digit run anywhere a human wrote prose
// (2) is why this checks the FILE rather than only unit-testing the redactor:
// the file is what is actually served, and it is the thing that was wrong.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildSnapshot } from "../shared/snapshot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILE = join(ROOT, "docs", "data", "snapshot.json");

let failed = 0;
const ok = (m) => console.log(`   ✅ ${m}`);
const bad = (m) => { failed++; console.log(`   ❌ ${m}`); };

// An account number leaks through PROSE — text a human or a bank wrote, where
// the number sits among words ("…transfer to SAV account 300105832412"). So the
// file sweep reads the prose-bearing fields and nothing else.
//
// The machine-generated columns are deliberately excluded, and not as a
// convenience: `id`, `external_id`, `transfer_id` and `import_batch` hold UUIDs
// and T26b content digests, which are full of long digit runs by coincidence and
// reference nothing outside this database. An earlier draft of this check swept
// everything and reported 410 "leaks", all of them hashes — a check that cannot
// be passed is a check that gets ignored, which would have been worse than no
// check at all.
// `note` only — matching the redactor exactly. `source` carries merchant
// descriptors whose long digit runs are the merchant's own phone and order
// numbers, so asserting on it would fail forever on data that leaks nothing.
const PROSE_FIELDS = new Set(["note"]);
const LONG_RUN = /\d{9,}/g;

/** Collect raw identifier runs from the prose fields of one record. */
function proseHits(rec, path) {
  const out = [];
  for (const [k, v] of Object.entries(rec || {})) {
    if (!PROSE_FIELDS.has(k) || typeof v !== "string") continue;
    for (const m of v.match(LONG_RUN) || []) out.push({ path: `${path}.${k}`, run: m, ctx: v.slice(0, 80) });
  }
  return out;
}

console.log("\n" + "═".repeat(78));
console.log("the redactor itself — buildSnapshot strips both vectors");

{
  const s = buildSnapshot({
    version: 1,
    accounts: [{ id: "a", data: JSON.stringify({ institution: "Marcus", account_number: "300082644643", plan_number: "090535", last4: "1234", credit_limit: 500 }) }],
    transactions: [{ id: "t", note: "DEPOSIT Internet transfer from SAV account 300082644643" }],
  });
  const blob = JSON.stringify(s);
  blob.includes("300082644643") ? bad("account_number survived buildSnapshot") : ok("account_number stripped from accounts.data");
  blob.includes("090535") ? bad("plan_number survived buildSnapshot") : ok("plan_number stripped from accounts.data");
  s.transactions[0].note.includes("300082644643") ? bad("a raw account number survived in a transaction note") : ok(`transaction note masked → "${s.transactions[0].note.slice(-24)}"`);
  // The other half of correctness: redaction must not strip what the published
  // view renders. cards.js reads both of these to draw utilization.
  const d = JSON.parse(s.accounts[0].data);
  d.last4 === "1234" && d.credit_limit === 500
    ? ok("last4 + credit_limit preserved — published card view still renders")
    : bad("redaction over-reached and removed a field the published view needs");
}

console.log("\n" + "═".repeat(78));
console.log("the published file as actually served");

if (!existsSync(FILE)) {
  console.log("   ·  no docs/data/snapshot.json — nothing published yet, skipping");
} else {
  const snap = JSON.parse(readFileSync(FILE, "utf8"));
  const hits = [];
  for (const [i, t] of (snap.transactions || []).entries()) hits.push(...proseHits(t, `transactions[${i}]`));
  for (const [i, p] of (snap.people || []).entries()) hits.push(...proseHits(p, `people[${i}]`));
  for (const [i, a] of (snap.accounts || []).entries()) {
    hits.push(...proseHits(a, `accounts[${i}]`));
    // accounts.data is a JSON string; sweep its own prose values, skipping the
    // T34 `transfer_ids` array (UUIDs) for the reason given above.
    let d; try { d = JSON.parse(a.data || "{}"); } catch { continue; }
    for (const [k, v] of Object.entries(d)) {
      if (k === "transfer_ids" || typeof v !== "string") continue;
      for (const m of v.match(LONG_RUN) || []) hits.push({ path: `accounts[${i}].data.${k}`, run: m, ctx: v.slice(0, 80) });
    }
  }

  const keyed = JSON.stringify(snap.accounts).match(/account_number|plan_number/g) || [];
  keyed.length ? bad(`${keyed.length} account_number/plan_number key(s) still in the published accounts`)
               : ok("no account_number / plan_number key in the published accounts");

  if (hits.length) {
    bad(`${hits.length} raw 9+ digit run(s) still published:`);
    for (const h of hits.slice(0, 10)) console.log(`      ${h.path} → ${h.run}  |  ${h.ctx}`);
    if (hits.length > 10) console.log(`      …and ${hits.length - 10} more`);
  } else {
    ok(`no raw identifier anywhere in ${snap.accounts.length} accounts / ${snap.transactions.length} transactions`);
  }
}

console.log(failed ? `\n❌ ${failed} CHECK(S) FAILED — do not publish` : "\n✅ ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
