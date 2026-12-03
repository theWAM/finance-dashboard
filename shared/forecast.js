// Net-worth projection engine (Phase 17 / T56) — the Forecasting page's only
// source of truth for its one projection line. Explicitly NOT a Monte-Carlo
// "chance of success": today's net worth (from real account balances, the
// same computed figures Accounts/T51 groups by type — not a hand-typed
// number) plus a monthly savings rate (from the SAME `summary()` every other
// savings/invest figure in this app already comes from) compounded forward at
// a single user-entered growth-rate assumption. No separate income/expense
// model exists in this app, so yearly expense inflation is modeled the only
// honest way available: it shrinks the monthly savings rate itself, year over
// year, rather than inventing expense line items this app has no plan-target
// kind for.

import { live } from "./merge.js";
import { summary, accountBalance } from "./metrics.js";
import { monthsInWindow } from "./timeframe.js";

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Today's net worth from real account balances — assets (cash + investments)
 * minus liabilities (loans + credit cards, both already negative balances),
 * same grouping Accounts' summary sidebar uses.
 * @param {Array<{id:string, type:string}>} accounts  already filtered to the accounts in scope
 * @param {Array} transactions  full ledger — accountBalance scopes to each account itself
 */
export function currentNetWorth(accounts = [], transactions = []) {
  let cash = 0, investments = 0, loans = 0, creditCards = 0;
  for (const a of accounts) {
    const bal = accountBalance(transactions, a);
    if (a.type === "investment") investments += bal;
    else if (a.type === "checking" || a.type === "savings") cash += bal;
    else if (a.type === "loan") loans += bal; // already negative
    else if (a.type === "credit_card") creditCards += bal; // already negative
  }
  const assets = round2(cash + investments);
  const liabilities = round2(loans + creditCards);
  return {
    cash: round2(cash), investments: round2(investments),
    loans: round2(loans), creditCards: round2(creditCards),
    assets, liabilities, total: round2(assets + liabilities),
  };
}

/** `asOf` shifted back `n` whole calendar months, as an ISO date string. */
function monthsBeforeISO(asOf, n) {
  const d = new Date(`${asOf}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 10);
}

/**
 * The trailing window `monthlySavingsRate` averages over by default: the last
 * 12 months, clamped to the ledger's own extent so a household with less than
 * a year of history doesn't manufacture months with no rows in them.
 */
export function defaultSavingsWindow(transactions = [], asOf) {
  const today = asOf || new Date().toISOString().slice(0, 10);
  const dates = live(transactions).map((t) => t.txn_date).filter(Boolean).sort();
  const earliest = dates[0] || today;
  const back = monthsBeforeISO(today, 12);
  return { from: back > earliest ? back : earliest, to: today };
}

/**
 * Average $/mo moved into savings + investments over a window — the same two
 * `summary()` fields the dashboard tiles and the Spending Plan already show,
 * not a second definition of "saving."
 */
export function monthlySavingsRate(transactions = [], window = {}) {
  const months = monthsInWindow(window);
  const s = summary(transactions, window);
  return round2((s.saved + s.invested) / months);
}

/**
 * Compound today's net worth forward, month by month, at a user-entered
 * annual growth rate, adding the monthly savings rate each month; reported
 * once per year. `expenseInflationPct` shrinks next year's monthly savings
 * rate by that percentage — see the file header for why that's the stand-in
 * for a real expense model.
 *
 * @param {object} p
 * @param {number} p.startNetWorth
 * @param {number} p.monthlySavings
 * @param {number} p.growthRatePct        annual, e.g. 7 for 7%
 * @param {number} p.horizonYears
 * @param {number} [p.expenseInflationPct=0]  annual, shrinks monthlySavings each year
 * @returns {{ years: Array<{year:number, netWorth:number, monthlySavings:number}>, final: object }}
 */
export function projectNetWorth({
  startNetWorth = 0, monthlySavings = 0, growthRatePct = 0,
  horizonYears = 10, expenseInflationPct = 0,
} = {}) {
  const monthlyGrowth = Math.pow(1 + growthRatePct / 100, 1 / 12) - 1;
  let netWorth = startNetWorth;
  let savings = monthlySavings;
  const years = [{ year: 0, netWorth: round2(netWorth), monthlySavings: round2(savings) }];
  const horizon = Math.max(0, Math.round(horizonYears) || 0);
  for (let y = 1; y <= horizon; y++) {
    for (let m = 0; m < 12; m++) netWorth = netWorth * (1 + monthlyGrowth) + savings;
    savings = savings * (1 - expenseInflationPct / 100);
    years.push({ year: y, netWorth: round2(netWorth), monthlySavings: round2(savings) });
  }
  return { years, final: years[years.length - 1] };
}
