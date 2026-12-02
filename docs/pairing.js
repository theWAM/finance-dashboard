// T34 — the Ledger's half of the paired-transfer flow.
//
// All the arithmetic and every pairing rule lives in /shared/transfers.js, which
// the backfill and T37's checker import too. This module is only the browser
// side: fetch the group index, badge the rows, and ask the question.
//
// Why a question at all. A card payment has two ends and the Ledger shows one
// account at a time, so the second end is always somewhere you are not looking.
// Writing it silently would be worse than not writing it: the row you cannot
// see is the row you cannot check. So every pairing decision is explicit, and
// DECLINING LEAVES A VISIBLY UNPAIRED ROW — never a half-updated pair. A $1,240
// withdrawal sitting against a $900 deposit under one `transfer_id` reconciles
// to nothing and looks joined; an unpaired row carries a ⚠ and T37 finds it.

import { PAYMENT_CATEGORY, cardAliasIndex, cardForSource, mirrorDraft, newTransferId, pairState, seededGuard, signed } from "./shared/transfers.js";

export { PAYMENT_CATEGORY, newTransferId, signed };

// Fields that both ends of a movement share, and so must travel together or
// break the link on an edit (see askPropagateField below).
export const PAIR_FIELDS = new Set(["txn_date", "deposit", "withdrawal", "amount"]);

/**
 * The group index, or an inert one.
 *
 * `/api/transfers` does not exist on the published site (docs/mock-api.js 404s
 * unknown routes), and a published Ledger must still render. A 404 therefore
 * degrades to no badges and no offers rather than an exception — `readOnly`
 * tells the caller which world it is in.
 */
export async function loadTransferIndex() {
  try {
    const res = await fetch("/api/transfers");
    if (!res.ok) throw new Error(String(res.status));
    const j = await res.json();
    return {
      groups: j.groups || {},
      unpaired: new Set(j.unpaired || []),
      cards: j.cards || [],
      summary: j.summary || null,
      readOnly: false,
    };
  } catch {
    return { groups: {}, unpaired: new Set(), cards: [], summary: null, readOnly: true };
  }
}

/** The group a row belongs to, as `{ net, rows }`, or null. */
export const groupOf = (index, row) => (row?.transfer_id ? index.groups[row.transfer_id] || null : null);

/**
 * The badge for one row: an element, or null when the row is not an end of a
 * movement. Three states, and the asymmetry between them is decision #48:
 *
 *   ↔  paired      — hover names the other account, the other date, the amount
 *   ⚠  unpaired    — ERROR, but only on money LEAVING checking toward a card
 *   ·  solo        — fine. A card-side payment with no checking counterpart is
 *                    real (Apple Cash pays Apple directly); so is a balance
 *                    transfer leg whose counterparty has no ledger (#47).
 */
// `pairState` wants a Map of transfer_id → rows; the index carries trimmed rows,
// which is all it reads. Built once per index rather than once per row: the
// naive version rebuilt 116 groups for each of ~2,000 grid rows on every render.
const groupMaps = new WeakMap();
const groupMapFor = (index) => {
  let m = groupMaps.get(index);
  if (!m) { m = new Map(Object.entries(index.groups).map(([k, g]) => [k, g.rows])); groupMaps.set(index, m); }
  return m;
};

export function pairBadge(row, { account, index, accountById }) {
  if (!account || !index) return null;
  // No index, no badges. Without the groups a PAIRED row is indistinguishable
  // from an unpaired one, and `pairState` would read every one of them as a
  // one-row group and flag it ⚠ — which is exactly what the published view did
  // before this guard: 11 correctly-paired payments, all marked broken. A
  // badge that cannot be computed must be absent, not wrong.
  if (index.readOnly) return null;
  const st = pairState(row, { account, groups: groupMapFor(index), accountById });
  if (st.state === "none") return null;

  const el = document.createElement("span");
  el.className = "pair-badge " + st.state;
  if (st.state === "paired") {
    const g = index.groups[row.transfer_id];
    el.textContent = g && g.rows.length > 2 ? `↔${g.rows.length - 1}` : "↔";
    const peers = (g?.rows || []).filter((r) => r.id !== row.id);
    el.title = "Paired with\n" + peers
      .map((p) => `  ${p.account_name} · ${p.txn_date} · ${money(p.deposit - p.withdrawal)}`)
      .join("\n") + (g && g.rows.length > 2 ? `\n\nA 1:${g.rows.length - 1} split — one payment that arrived as several rows.` : "");
  } else if (st.state === "mismatched") {
    el.textContent = "✗";
    el.title = `Half-updated pair: ${st.why}. Fix one side or break the link.`;
  } else if (st.state === "unpaired") {
    el.textContent = "⚠";
    el.title = st.why + "\nNothing on the card side received this. Pair it or fix the amount.";
  } else {
    el.textContent = "·";
    el.title = st.why;
  }
  return el;
}

const CURRENCY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (n) => CURRENCY.format(Number(n) || 0);

/**
 * Would this row want a mirror, and where would it land?
 *
 * Composes the two halves the shared module keeps apart: which card claims the
 * `source`, and whether that card's reconciliation allows a row to be WRITTEN
 * at that date. The second half is the one that matters — a mirror inside a
 * card's imported window makes an already-imported payment exist twice, and the
 * only symptom is a card balance quietly off by about a month of payments.
 *
 * @returns {{ok:boolean, card?:object, draft?:object, why:string}}
 */
export function mirrorPlan(draft, { account, accounts, transferId }) {
  const row = { ...draft, deposit: Number(draft.deposit) || 0, withdrawal: Number(draft.withdrawal) || 0 };
  if (row.description !== PAYMENT_CATEGORY) return { ok: false, why: "not a card payment" };
  const amt = signed(row);
  if (Math.abs(amt) < 0.005) return { ok: false, why: "a $0.00 payment has no other end" };
  if (account?.type === "credit_card") return { ok: false, why: "card-side rows are paired from the checking side" };
  const { index } = cardAliasIndex(accounts);
  const card = cardForSource(index, row.source);
  if (!card) return { ok: false, why: `no card claims the source “${row.source || "—"}”` };
  const guard = seededGuard(card, row.txn_date);
  if (!guard.ok) return { ok: false, card, why: guard.why };
  return {
    ok: true, card, why: guard.why,
    draft: mirrorDraft(row, { fromAccount: account, toAccount: card, transferId }),
  };
}

/**
 * The checking accounts a CARD-side payment could have come from. Unlike the
 * checking side (which names its card via `source`), a card's own row carries
 * no clue which checking account paid it — every issuer writes its own opaque
 * string — so the caller offers candidates and a person picks. Narrowed to the
 * card's own owner when that's unambiguous; a shared card (decision #24) falls
 * back to every checking account in scope, because this household's shared
 * cards get paid from either person's checking with no fixed rule.
 */
export function candidateCheckingAccounts(card, accounts) {
  const checkings = accounts.filter((a) => a.type === "checking");
  const matched = checkings.filter((a) => a.owner === card.owner);
  return matched.length ? matched : checkings;
}

/**
 * The reverse of `mirrorPlan`: a CARD-side row that reduces debt (money
 * arrived) wants a checking-side withdrawal. `toAccountId` is the checking
 * account a person already picked (see `askMirrorForNewFromCard`) — this just
 * builds the draft, the same way `mirrorPlan` does for the other direction.
 *
 * A balance transfer (`Transfer`, decision #47) is deliberately excluded: it
 * moves debt card-to-card, no cash moved, so it never gets a checking mirror.
 */
export function mirrorPlanFromCard(draft, { account, accounts, toAccountId, transferId }) {
  const row = { ...draft, deposit: Number(draft.deposit) || 0, withdrawal: Number(draft.withdrawal) || 0 };
  if (account?.type !== "credit_card") return { ok: false, why: "not a card-side row" };
  if (row.description !== PAYMENT_CATEGORY) return { ok: false, why: "not a card payment" };
  const amt = signed(row);
  if (Math.abs(amt) < 0.005) return { ok: false, why: "a $0.00 payment has no other end" };
  if (amt >= 0) return { ok: false, why: "this charges the card rather than paying it down — nothing to mirror" };
  const checking = accounts.find((a) => a.id === toAccountId && a.type === "checking");
  if (!checking) return { ok: false, why: `no checking account "${toAccountId}"` };
  const mirror = mirrorDraft(row, { fromAccount: account, toAccount: checking, transferId });
  // `mirrorDraft` defaults a mirror's `source` to the account it came FROM
  // (here, the card's display name, e.g. "Woody — Apple Card"). That's fine on
  // the card side, where `source` is free text, but on checking it is the
  // field `cardForSource` reads to recognize a payment by issuer alias (e.g.
  // "Apple Card") — every imported checking-side payment uses that convention,
  // so a hand-picked mirror matches it too instead of silently falling outside
  // the alias index.
  mirror.source = account.data?.source_aliases?.[0] || mirror.source;
  return { ok: true, checking, why: "", draft: mirror };
}

// --- the question ----------------------------------------------------------

let modalEl = null;

/**
 * Ask, and resolve to the chosen option's `value`. Esc / scrim resolves to the
 * option flagged `cancel` (or null), so dismissing never commits anything.
 *
 * @param {{title:string, body:string, options:Array<{value:string,label:string,hint?:string,primary?:boolean,cancel?:boolean}>}} spec
 */
export function askPair({ title, body, options }) {
  if (!modalEl) {
    modalEl = document.createElement("div");
    modalEl.className = "modal pair-modal";
    modalEl.hidden = true;
    modalEl.innerHTML = `<div class="modal-card pair-card">
      <h2></h2><p class="pair-body"></p><div class="pair-options"></div></div>`;
    document.body.appendChild(modalEl);
  }
  const card = modalEl.querySelector(".pair-card");
  card.querySelector("h2").textContent = title;
  card.querySelector(".pair-body").innerHTML = body;
  const box = card.querySelector(".pair-options");
  box.innerHTML = "";
  modalEl.hidden = false;

  return new Promise((resolve) => {
    const close = (v) => {
      modalEl.hidden = true;
      document.removeEventListener("keydown", onKey);
      modalEl.removeEventListener("click", onScrim);
      resolve(v);
    };
    const cancelValue = options.find((o) => o.cancel)?.value ?? null;
    const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); close(cancelValue); } };
    const onScrim = (e) => { if (e.target === modalEl) close(cancelValue); };
    document.addEventListener("keydown", onKey);
    modalEl.addEventListener("click", onScrim);
    for (const o of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pair-opt" + (o.primary ? " primary" : "");
      btn.innerHTML = `<span class="pair-opt-label">${o.label}</span>` + (o.hint ? `<span class="pair-opt-hint">${o.hint}</span>` : "");
      btn.onclick = () => close(o.value);
      box.appendChild(btn);
    }
    box.querySelector("button")?.focus();
  });
}

// --- generic pairing decisions -----------------------------------------
//
// Everything below is shared by any page that edits a paired ledger — the
// Ledger (app.js) and This Paycheck (paycheck.js) both call these instead of
// keeping their own copies, so the three questions a pairing decision can ask
// (mirror a new row, propagate an edit, delete both ends) can't drift between
// pages the way shared/transfers.js's own header warns against (#51).

const peerLines = (group, selfId) => (group?.rows || [])
  .filter((r) => r.id !== selfId)
  .map((r) => `<li>${r.account_name} · ${r.txn_date} · ${money(r.deposit - r.withdrawal)}</li>`).join("");

/** Offer to mirror a brand-new CHECKING-side payment onto the card its `source` names. */
export async function askMirrorForNew(draft, { account, accounts, readOnly }) {
  if (readOnly) return null;
  const plan = mirrorPlan(draft, { account, accounts });
  if (plan.ok) {
    const amt = Math.abs(signed({ deposit: Number(draft.deposit) || 0, withdrawal: Number(draft.withdrawal) || 0 }));
    const choice = await askPair({
      title: `Mirror this onto ${plan.card.name}?`,
      body: `<b>${money(amt)}</b> on ${draft.txn_date} leaves ${account.name} toward <b>${plan.card.name}</b>.`
        + ` A payment has two ends, and the other one belongs on the card.`
        + `<br><span class="pair-note">Both rows save together under one transfer id, or neither saves.</span>`,
      options: [
        { value: "mirror", label: `Add both rows`, hint: `${account.name} −${money(amt)} and ${plan.card.name} +${money(amt)}`, primary: true },
        { value: "solo", label: "Add this row only", hint: "The card side stays missing, and the row is flagged ⚠ unpaired" },
        { value: "cancel", label: "Cancel", cancel: true },
      ],
    });
    if (choice === "cancel") return "cancel";
    return choice === "mirror" ? { toAccountId: plan.card.id, toAccountName: plan.card.name } : null;
  }
  // A card DOES claim this source but its reconciliation forbids a row here.
  // Worth a sentence: silently not offering looks identical to not noticing.
  if (plan.card) {
    const choice = await askPair({
      title: `Can't mirror onto ${plan.card.name}`,
      body: `${plan.why}.<br><span class="pair-note">Adding the row here is fine — it just won't get a card-side twin, so it will show as ⚠ unpaired.</span>`,
      options: [
        { value: "solo", label: "Add this row only", primary: true },
        { value: "cancel", label: "Cancel", cancel: true },
      ],
    });
    return choice === "cancel" ? "cancel" : null;
  }
  return null;
}

/** Offer to mirror a brand-new CARD-side payment onto the checking account it left. */
export async function askMirrorForNewFromCard(draft, { account, accounts, readOnly }) {
  if (readOnly) return null;
  const row = { ...draft, deposit: Number(draft.deposit) || 0, withdrawal: Number(draft.withdrawal) || 0 };
  if (account?.type !== "credit_card" || row.description !== PAYMENT_CATEGORY) return null;
  const amt = signed(row);
  if (Math.abs(amt) < 0.005 || amt >= 0) return null; // a charge, not a payment — nothing to offer
  const checkings = candidateCheckingAccounts(account, accounts);
  if (!checkings.length) return null;

  const options = checkings.map((c, i) => ({
    value: c.id, label: `Mirror from ${c.name}`,
    hint: `${c.name} −${money(Math.abs(amt))} and ${account.name} +${money(Math.abs(amt))}`,
    primary: i === 0,
  }));
  options.push({ value: "solo", label: "Add this row only", hint: "No checking-side twin — valid (decision #48), but won't show as paired" });
  options.push({ value: "cancel", label: "Cancel", cancel: true });

  const choice = await askPair({
    title: "Mirror this onto checking?",
    body: `<b>${money(Math.abs(amt))}</b> on ${draft.txn_date} pays down <b>${account.name}</b>.`
      + ` A payment has two ends — pick the checking account it left.`
      + `<br><span class="pair-note">Both rows save together under one transfer id, or neither saves.</span>`,
    options,
  });
  if (choice === "cancel" || choice == null) return "cancel";
  if (choice === "solo") return null;
  const checking = checkings.find((c) => c.id === choice);
  return checking ? { toAccountId: checking.id, toAccountName: checking.name } : null;
}

/**
 * An edit landed on a field both ends of a movement share. Propagate it, or
 * break the link — the only two sound answers, because leaving only one end
 * changed is what makes a pair reconcile to nothing while still looking
 * joined.
 *
 * @param {object} row     the row as it is on the server (pre-edit)
 * @param {object} merged  the row with the pending edit(s) applied
 * @param {string} field   the field that was just edited
 * @param {object} index   the transfers index (loadTransferIndex's shape)
 * @returns {Promise<"both"|"unlink"|"cancel"|null>} null = not a pair field, or not paired
 */
export async function askPropagateField({ row, merged, field, index, readOnly }) {
  if (readOnly || !row?.transfer_id || !PAIR_FIELDS.has(field)) return null;
  const group = groupOf(index, row);
  if (!group || group.rows.length < 2) return null;

  const amountChanged = field !== "txn_date";
  const split = group.rows.length > 2;
  const now = Math.abs(signed({ deposit: Number(merged.deposit) || 0, withdrawal: Number(merged.withdrawal) || 0 }));
  const was = Math.abs(signed(row));

  const body = `This row is one end of a transfer:<ul class="pair-peers">${peerLines(group, row.id)}</ul>`
    + (amountChanged ? `Amount ${money(was)} → <b>${money(now)}</b>.` : `Date ${row.txn_date} → <b>${merged.txn_date}</b>.`)
    + (split && amountChanged
      ? `<br><span class="pair-note">This is a 1:${group.rows.length - 1} split — one payment that arrived as several rows — so a new total can't be divided across them without guessing. Change them individually.</span>`
      : `<br><span class="pair-note">Leaving only one end changed would make the pair reconcile to nothing, so the other option breaks the link instead.</span>`);

  const options = [];
  if (!(split && amountChanged)) {
    options.push({ value: "both", label: "Update both ends", hint: "Keeps the transfer balanced", primary: true });
  }
  options.push({ value: "unlink", label: "Change only this row", hint: "Breaks the link; both rows show as ⚠ unpaired" });
  options.push({ value: "cancel", label: "Undo my edit", cancel: true });

  return askPair({ title: "This payment is paired", body, options });
}

/** Deleting one end of a movement: take both, or leave the survivor unpaired. */
export async function askDeletePairGroup({ row, index, readOnly }) {
  if (readOnly || !row?.transfer_id) return "one";
  const group = groupOf(index, row);
  if (!group || group.rows.length < 2) return "one";
  return askPair({
    title: "Delete both ends?",
    body: `This row is one end of a transfer:<ul class="pair-peers">${peerLines(group, row.id)}</ul>`
      + `<span class="pair-note">Deleting one end alone leaves the other as money with no counterpart, so it gets unlinked and flagged ⚠ rather than left in a one-sided pair.</span>`,
    options: [
      { value: "both", label: "Delete the whole transfer", hint: `${group.rows.length} rows across ${new Set(group.rows.map((r) => r.account_id)).size} accounts`, primary: true },
      { value: "one", label: "Delete only this row", hint: "The other end survives, unlinked and flagged" },
      { value: "cancel", label: "Cancel", cancel: true },
    ],
  });
}

/**
 * Apply one staged slice (news/edits/dels, with their pairing decisions) to
 * the API. `api` is the caller's own fetch wrapper, so error toasts stay with
 * the caller. `rows` is the slice's live rows, for resolving an edited or
 * deleted id back to its `transfer_id`. `buildParent(newRow)` turns one
 * staged `news` entry into the POST body for its own account — the only part
 * that differs between a Debit add and a Credit add.
 */
export async function applyStagedSlice({ news, edits, dels, propagate, unlink, delPairs, rows, accountsById, api, buildParent }) {
  for (const nr of news) {
    const parent = buildParent(nr);
    if (!nr._mirror) { await api("/api/transactions", { method: "POST", body: parent }); continue; }
    // One call, one SQLite transaction (server.js's /api/transfers): both ends
    // land or neither does, so a failed second write can't leave a payment
    // that left one account and arrived nowhere.
    const transferId = newTransferId();
    const toAccount = accountsById.get(nr._mirror.toAccountId);
    if (!toAccount) throw new Error(`mirror target ${nr._mirror.toAccountId} not found`);
    // Re-check the window guard at SAVE time, not just at ask time: a staged
    // new row's date is editable right up until Save, and a date edited after
    // the mirror was offered could now fall inside the card's already-imported
    // window (see `seededGuard`'s own header for why that's silent corruption).
    if (toAccount.type === "credit_card") {
      const guard = seededGuard(toAccount, parent.txn_date);
      if (!guard.ok) throw new Error(`can't mirror onto ${toAccount.name}: ${guard.why}`);
    }
    const fromAccount = accountsById.get(parent.account_id);
    const draft = mirrorDraft(parent, { fromAccount, toAccount, transferId });
    await api("/api/transfers", { method: "POST", body: { transfer_id: transferId, creates: [parent, draft] } });
  }
  for (const [id, fields] of edits) {
    const row = rows.find((r) => r.id === id);
    const tid = row?.transfer_id;
    if (tid && propagate.has(id)) {
      const merged = { ...row, ...fields };
      const body = {};
      if ("txn_date" in fields) body.txn_date = merged.txn_date;
      if ("deposit" in fields || "withdrawal" in fields) {
        body.amount = Math.abs(signed({ deposit: Number(merged.deposit) || 0, withdrawal: Number(merged.withdrawal) || 0 }));
      }
      if (Object.keys(body).length) await api(`/api/transfers/${encodeURIComponent(tid)}`, { method: "PATCH", body });
      const own = {};
      for (const k of ["description", "source", "note"]) if (k in fields) own[k] = fields[k];
      if (Object.keys(own).length) await api(`/api/transactions/${id}`, { method: "PATCH", body: own });
      continue;
    }
    await api(`/api/transactions/${id}`, { method: "PATCH", body: fields });
    // Declined propagation: break the link rather than leave two ends that
    // disagree. Both rows become visibly unpaired, which is auditable.
    if (tid && unlink.has(id)) await api(`/api/transfers/${encodeURIComponent(tid)}/link`, { method: "DELETE" });
  }
  for (const id of dels) {
    const row = rows.find((r) => r.id === id);
    const tid = row?.transfer_id;
    if (tid && delPairs.has(id)) { await api(`/api/transfers/${encodeURIComponent(tid)}`, { method: "DELETE" }); continue; }
    await api(`/api/transactions/${id}`, { method: "DELETE" });
    // The survivor would otherwise sit in a one-row group, which reads as
    // paired. Unlink it so it shows as unpaired, which is what it is.
    if (tid) await api(`/api/transfers/${encodeURIComponent(tid)}/link`, { method: "DELETE" });
  }
}
