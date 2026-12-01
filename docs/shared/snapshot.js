// The snapshot.json contract — the single, versioned, PUBLIC data file
// (committed at docs/data/snapshot.json, served by GitHub Pages) that bridges
// the two people's local databases and feeds the published view.
//
// Shape:
// {
//   "schema_version": 1,          // bumped only on breaking structural changes
//   "version": 12,                // monotonically increasing per publish
//   "published_at": "2026-07-06T20:00:00.000Z",
//   "published_by": "woody",      // which person published this version
//   "people":       [ { id, name, created_at, updated_at, deleted_at }, ... ],
//   "accounts":     [ { id, owner, type, name, opening_balance, created_at, updated_at, deleted_at }, ... ],
//   "transactions": [ { id, account_id, owner, txn_date, description, source, deposit,
//                        withdrawal, note, created_at, updated_at, deleted_at }, ... ],
//   "plan_targets": [ { id, owner, kind, name, data, created_at, updated_at, deleted_at }, ... ]
// }
//
// Tombstoned (deleted_at != null) records ARE included so deletions propagate
// through the per-record merge on the other machine.

export const SCHEMA_VERSION = 1;

// Fields inside `accounts.data` that must never reach the published file.
//
// `snapshot.json` is committed to docs/ and served by GitHub Pages, so every
// field in it is a public broadcast. That is fine — and intended — for
// balances, transactions and plan figures: showing those IS the published
// view's purpose. It is NOT fine for a real-world account identifier, which
// has no display purpose at all and, paired with a bank's (public) routing
// number, is enough to attempt an ACH debit.
//
// The test for adding a name here is therefore not "is it sensitive" but **is
// it an identifier nothing renders**. `last4`, `credit_limit` and `apr` are
// deliberately NOT on this list: `shared/cards.js` reads all three to render
// utilization on the published view, and a last4 is printed on every receipt.
//
// Added 2026-12-01 after the 10 account numbers written by the T-src2026 load
// (6 Marcus, Wells Fargo Auto, 3 Fidelity) and the Vanguard plan number were
// found live at https://thewam.github.io/finance-dashboard/data/snapshot.json.
// Nothing in the app reads any of them — verified by grep across shared/,
// local/ and docs/ — so stripping them is display-neutral by construction.
const REDACT_ACCOUNT_DATA = ["account_number", "plan_number"];

/**
 * Strip identifiers out of one `accounts` row's `data` blob.
 *
 * `data` is a JSON *string* in SQLite and stays a string in the snapshot, so
 * this parses, deletes, and re-serializes — and returns the row untouched if
 * the blob is absent or unparseable, since publishing a row with its metadata
 * dropped is worse than publishing one that was never at risk.
 */
function redactAccount(row) {
  if (!row || typeof row.data !== "string" || !row.data) return row;
  let parsed;
  try { parsed = JSON.parse(row.data); } catch { return row; }
  if (typeof parsed !== "object" || parsed === null) return row;
  let hit = false;
  for (const k of REDACT_ACCOUNT_DATA) if (k in parsed) { delete parsed[k]; hit = true; }
  return hit ? { ...row, data: JSON.stringify(parsed) } : row;
}

/**
 * Redact every account row for publication. Exported so the scrub of an
 * already-published file and the publish path share one definition of what
 * "safe to publish" means, rather than two that can drift.
 */
export function redactForSnapshot(accounts = []) {
  return accounts.map(redactAccount);
}

// The SECOND leak vector, and the one a field allow-list would have missed:
// account numbers also arrive inside free-text `note`, transcribed verbatim off
// the statements ("WITHDRL Internet transfer to SAV account 300105832412").
// Redacting `accounts.data` alone left 13 such rows published.
//
// So the rule here is deliberately pattern-based rather than a list of known
// numbers: any run of 9+ digits is masked down to its last four, whoever it
// belongs to. That catches identifiers the accounts table does not even model —
// the live file was serving 300102515254, a Marcus account with no row at all —
// and it will keep catching them in notes nobody has written yet.
//
// 9 is the threshold because every shorter run in this corpus is meaningful:
// a YYYYMMDD date is 8, and amounts carry separators. Last four stay visible so
// a note remains traceable to its account, which is the convention every bank
// statement already uses.
const LONG_DIGIT_RUN = /\d{9,}/g;

/** Mask long digit runs in one free-text string. Returns it unchanged if clean. */
function maskIdentifiers(s) {
  if (typeof s !== "string" || !s) return s;
  return s.replace(LONG_DIGIT_RUN, (m) => "*".repeat(4) + m.slice(-4));
}

/**
 * Redact the free-text fields of every transaction row for publication.
 *
 * **`note` only, deliberately.** It is the one field carrying transcribed bank
 * prose, and the only one an account number has ever appeared in.
 *
 * `source` is explicitly NOT swept, having been tried and reverted: it holds the
 * merchant descriptor from `normalizeMerchant`, whose long digit runs are
 * merchant *phone and order* numbers — `TESLA SERVICE US 8777983752 CA`,
 * `DEPOP* P477138921555`. Masking those degraded 34 merchant strings on the
 * published ledger and protected nothing, since a merchant's support line is
 * already on the back of the card. `description` comes from a fixed category
 * vocabulary and can't carry digits at all.
 *
 * The line is therefore "where a *bank* wrote prose about an *account*", not
 * "anywhere a long number appears" — a distinction `check:publish` enforces on
 * the same terms.
 */
export function redactTransactionsForSnapshot(transactions = []) {
  return transactions.map((t) => {
    if (!t) return t;
    const note = maskIdentifiers(t.note);
    return note === t.note ? t : { ...t, note };
  });
}

/**
 * Build a snapshot object ready to be written to data/snapshot.json.
 *
 * Redaction happens HERE rather than at the call site: `buildSnapshot` is the
 * only way a snapshot is constructed, so putting it here makes "identifiers
 * never get published" a property of the contract instead of something each
 * caller has to remember.
 */
export function buildSnapshot({ version, publishedBy, publishedAt, people = [], accounts = [], transactions = [], planTargets = [] }) {
  return {
    schema_version: SCHEMA_VERSION,
    version,
    // Caller may pass the stamp so the snapshot, the commit message, and the
    // local sync metadata all report the same moment.
    published_at: publishedAt ?? new Date().toISOString(),
    published_by: publishedBy ?? "",
    people,
    accounts: redactForSnapshot(accounts),
    transactions: redactTransactionsForSnapshot(transactions),
    plan_targets: planTargets,
  };
}

/** Parse/validate a snapshot fetched over HTTP or read from disk. Throws on obvious corruption. */
export function parseSnapshot(raw) {
  const snap = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (typeof snap !== "object" || snap === null) throw new Error("snapshot is not an object");
  if (!Array.isArray(snap.transactions)) throw new Error("snapshot.transactions must be an array");
  if (!Array.isArray(snap.plan_targets)) throw new Error("snapshot.plan_targets must be an array");
  if (typeof snap.version !== "number") throw new Error("snapshot.version must be a number");
  // people/accounts were added in Phase 1; tolerate older snapshots that omit them.
  if (!Array.isArray(snap.people)) snap.people = [];
  if (!Array.isArray(snap.accounts)) snap.accounts = [];
  return snap;
}

/** The empty starting snapshot committed before anyone has published real data. */
export function emptySnapshot() {
  return {
    schema_version: SCHEMA_VERSION,
    version: 0,
    published_at: null,
    published_by: null,
    people: [],
    accounts: [],
    transactions: [],
    plan_targets: [],
  };
}
