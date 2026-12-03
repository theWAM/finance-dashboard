// Mirrors a loan account's future payments from its linked checking source.
//
// wf-auto-loan and student-loan each record every REAL payment as a pair of
// rows — a deposit for the full payment, a withdrawal for the interest
// portion, net effect = principal paydown — sourced from the lender's own
// statements (see each account's `data.statements`). The linked checking
// account (woody-checking) carries the same bills, including bills the
// recurring-projection UI has already projected months into the future
// (T30). Those future checking rows are real money the household expects to
// send; this module is what lets the loan side's balance (and any future
// payoff chart) reflect them too, instead of going stale the moment the last
// real statement lands.
//
// Deliberately NOT a 1:1 row copy: woody-checking pays the auto loan in
// biweekly half-payments while the loan itself bills monthly, so copying
// every checking row would invent a biweekly billing cycle the lender doesn't
// have. Instead this continues the loan's OWN monthly cadence (same
// day-of-month as its last real payment, same `data.monthly_payment`),
// amortized forward at `data.apr`, for as many months as the checking side
// has actually committed to — i.e. `sum(future checking withdrawals) /
// monthly_payment`, rounded. Shrinks and grows automatically as the
// recurring engine's projection horizon moves.
//
// Every row this produces is marked `projected: "loan-mirror:<accountId>"` —
// a guess, same spirit as T30's `<cadence>:<stem>` marker, just never
// superseded by a matching statement (nothing here claims to BE the real
// payment, only to estimate it). The caller is expected to delete any
// previous "loan-mirror:<accountId>" rows before inserting what this
// returns, so a re-run never doubles up and always reflects the current
// checking forecast.

import { occurrenceDates } from "./recurring.js";

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** The marker written to `transactions.projected` for a row this module produced. */
export const loanMirrorMarker = (accountId) => `loan-mirror:${accountId}`;

/**
 * Which checking source feeds which loan account. Configuration, not
 * detected — same reasoning as card-rules.js's hand-maintained match list:
 * a bank's ACH description string can't say which loan it's paying on its
 * own, and guessing wrong here would amortize the wrong debt.
 */
export const LOAN_LINKS = [
  {
    accountId: "wf-auto-loan",
    checkingAccountId: "woody-checking",
    source: "Car Note",
    interestSource: "Auto Loan Interest",
  },
  {
    accountId: "student-loan",
    checkingAccountId: "woody-checking",
    source: "Student Loans",
    interestSource: "Student Loan Interest",
  },
];

/**
 * One amortization step. `owed` and `payment` are positive dollars (owed =
 * the debt's magnitude, not the signed ledger balance). Clamps the final
 * payment so principal never overshoots what's left — the loan paying off
 * mid-projection stops the schedule rather than going negative.
 */
export function amortizeStep(owed, apr, payment) {
  const interest = round2(owed * (apr / 12));
  const principal = Math.min(round2(payment - interest), owed);
  return { interest, principal, owed: round2(owed - principal) };
}

/**
 * Build the future mirror rows for one loan link.
 *
 *   computeLoanMirrorRows({ link, account, loanTxns, checkingTxns })
 *     → [{ txn_date, account_id, owner, description, source, deposit,
 *          withdrawal, note, projected }, ...]
 *
 * `loanTxns` / `checkingTxns` are that account's own live (non-deleted) rows
 * — any previous loan-mirror rows should already be excluded by the caller
 * (deleted before this runs) so "the last real payment" below is never a
 * previous guess. `account.data` must carry `apr` and `monthly_payment`
 * (both already stored on wf-auto-loan and student-loan).
 */
export function computeLoanMirrorRows({ link, account, loanTxns, checkingTxns }) {
  const data = typeof account.data === "string" ? JSON.parse(account.data || "{}") : account.data || {};
  const apr = Number(data.apr) || 0;
  const payment = Number(data.monthly_payment) || 0;
  if (!apr || !payment) return [];

  const ownLoanRows = (loanTxns || []).filter((t) => t.account_id === link.accountId && !t.deleted_at);
  if (!ownLoanRows.length) return []; // nothing to anchor the schedule to

  let owed = -(Number(account.opening_balance) || 0);
  let lastDate = null;
  for (const t of ownLoanRows.slice().sort((a, b) => (a.txn_date < b.txn_date ? -1 : 1))) {
    owed -= (Number(t.deposit) || 0) - (Number(t.withdrawal) || 0);
    lastDate = t.txn_date;
  }
  if (!lastDate || owed <= 0) return [];

  const futureChecking = (checkingTxns || []).filter(
    (t) => t.account_id === link.checkingAccountId && t.source === link.source &&
      !t.deleted_at && t.txn_date > lastDate
  );
  const futureTotal = futureChecking.reduce((s, t) => s + (Number(t.withdrawal) || 0) - (Number(t.deposit) || 0), 0);
  const monthsToGenerate = Math.round(futureTotal / payment);
  if (monthsToGenerate <= 0) return [];

  // Same monthly arithmetic the recurring engine uses for a bill projected on
  // a fixed day-of-month (skips months that don't have that day).
  const [y] = lastDate.split("-").map(Number);
  const farOut = `${y + Math.ceil(monthsToGenerate / 12) + 2}-12-31`;
  const dates = occurrenceDates(lastDate, "monthly", farOut, {}).slice(0, monthsToGenerate);

  const rows = [];
  for (const txn_date of dates) {
    const { interest, principal, owed: nextOwed } = amortizeStep(owed, apr, payment);
    if (principal <= 0) break;
    const paid = round2(interest + principal);
    rows.push({
      txn_date, account_id: link.accountId, owner: account.owner,
      description: "Loan Payment", source: link.source,
      deposit: paid, withdrawal: 0,
      note: `Projected amortization (principal $${principal.toFixed(2)} / interest $${interest.toFixed(2)})`,
      projected: loanMirrorMarker(link.accountId),
    });
    rows.push({
      txn_date, account_id: link.accountId, owner: account.owner,
      description: "Loan Payment", source: link.interestSource,
      deposit: 0, withdrawal: interest,
      note: "Interest portion of the projected monthly payment",
      projected: loanMirrorMarker(link.accountId),
    });
    owed = nextOwed;
    if (owed <= 0) break; // paid off mid-projection — stop, don't go negative
  }
  return rows;
}
