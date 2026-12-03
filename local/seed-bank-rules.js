// Seed the checking-account merchant → established-name rules from
// local/bank-rules-seed.json into plan_targets as `card_rule` rows — the same
// kind and storage as T30(b)'s card merchant rules (shared/card-rules.js),
// just scoped to `woody-checking` and aimed at `source` rather than category.
// See that file's `note` field for why each one is there and what is
// deliberately left out.
//
//   npm run seed:bank-rules              insert anything missing, touch nothing else
//   npm run seed:bank-rules -- --replace re-apply the file over the seeded rows
//   npm run seed:bank-rules -- --dry-run show what would change, write nothing
//
// Mirrors local/seed-card-rules.js exactly — same validation, same
// content-addressed ids, same epoch `updated_at` so a seeded rule always loses
// the merge against anything a person actually edits in the app.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import db from "./db.js";
import { RULE_KIND, compileRule, MATCH_TYPES } from "../shared/card-rules.js";

const SEED_TS = "1970-01-01T00:00:00.000Z";

const replace = process.argv.includes("--replace");
const dryRun = process.argv.includes("--dry-run");

const here = dirname(fileURLToPath(import.meta.url));
const seed = JSON.parse(readFileSync(join(here, "bank-rules-seed.json"), "utf8"));
const rules = seed.rules || [];

const problems = [];
const seen = new Set();
for (const r of rules) {
  if (!r.id) problems.push(`rule with no id: ${JSON.stringify(r.name)}`);
  if (seen.has(r.id)) problems.push(`duplicate id: ${r.id}`);
  seen.add(r.id);
  if (r.match_type && !MATCH_TYPES.includes(r.match_type)) problems.push(`${r.id}: unknown match_type ${r.match_type}`);
  const compiled = compileRule(toPlanTarget(r));
  if (compiled.error) problems.push(`${r.id}: ${compiled.error}`);
}
if (problems.length) {
  console.error(`bank-rules-seed.json is not usable:\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}

function toPlanTarget(r) {
  return {
    id: r.id,
    owner: r.owner || "shared",
    kind: RULE_KIND,
    name: r.name ?? r.match,
    data: {
      match: r.match,
      match_type: r.match_type || "contains",
      account_id: r.account_id ?? null,
      description: r.description ?? "",
      source: r.source ?? "",
      priority: r.priority ?? 0,
      why: r.why ?? "",
    },
  };
}

const existing = new Map(
  db.prepare("SELECT id, name, owner, kind, data, deleted_at FROM plan_targets").all().map((r) => [r.id, r])
);

const inserts = [], updates = [];
for (const r of rules) {
  const pt = toPlanTarget(r);
  const data = JSON.stringify(pt.data);
  const cur = existing.get(pt.id);
  if (!cur) { inserts.push({ ...pt, data }); continue; }
  if (!replace) continue;
  const same = cur.name === pt.name && cur.owner === pt.owner && cur.kind === pt.kind && cur.data === data && !cur.deleted_at;
  if (!same) updates.push({ ...pt, data });
}

const summary = `${inserts.length} insert(s), ${updates.length} update(s), ${rules.length - inserts.length - updates.length} unchanged`;

if (dryRun) {
  console.log(`[dry run] ${summary}`);
  for (const r of inserts) console.log(`  + ${r.id.padEnd(28)} ${String(r.data && JSON.parse(r.data).match).padEnd(22)} → ${JSON.parse(r.data).source}`);
  for (const r of updates) console.log(`  ~ ${r.id.padEnd(28)} ${JSON.parse(r.data).match.padEnd(22)} → ${JSON.parse(r.data).source}`);
  if (!replace && rules.some((r) => existing.has(r.id))) {
    console.log("  (rules that already exist are left alone — pass --replace to re-apply the file)");
  }
  process.exit(0);
}

const insert = db.prepare(
  `INSERT INTO plan_targets (id, owner, kind, name, data, created_at, updated_at, deleted_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
);
const update = db.prepare(
  `UPDATE plan_targets SET owner = ?, kind = ?, name = ?, data = ?, updated_at = ?, deleted_at = NULL WHERE id = ?`
);

db.exec("BEGIN");
try {
  for (const r of inserts) insert.run(r.id, r.owner, r.kind, r.name, r.data, SEED_TS, SEED_TS);
  for (const r of updates) update.run(r.owner, r.kind, r.name, r.data, SEED_TS, r.id);
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  throw e;
}

const live = db.prepare(`SELECT COUNT(*) AS n FROM plan_targets WHERE kind = ? AND deleted_at IS NULL`).get(RULE_KIND);
console.log(`Seeded bank rules: ${summary}.`);
console.log(`Now in the database: ${live.n} live \`${RULE_KIND}\` row(s) total (bank + card).`);
if (!inserts.length && !updates.length) {
  console.log("Nothing to do — pass --replace to re-apply bank-rules-seed.json over the existing rules.");
}
