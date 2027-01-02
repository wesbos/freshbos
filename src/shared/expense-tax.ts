/**
 * Expense tax math, shared by the New/Edit Expense form and the expense quick-edit drawer so both
 * give the same numbers. An expense keeps up to two taxes. A tax with a rate is calculated from
 * the pre-tax subtotal, or taken out of a total that includes it (taxesInsideTotalMinor); a tax
 * without a rate is a fixed amount (as typed from the receipt). A
 * compound tax beside a primary tax is charged on the subtotal plus the primary tax
 * (taxesOnAmountMinor in document-math).
 *
 * All sums are done in integer minor units of the currency (cents; fils for KWD and the other
 * three-decimal currencies, #481) so the subtotal plus the taxes always equals the total. A tax
 * worked out from its rate is whole units in JPY and the like. Without a currency the amounts are in
 * cents, as before.
 */
import { fromMinor, toMinor } from "./business";
import { formatMinor, inclusiveTaxMinor, moneyScale } from "./money";
import { lineCompounding, taxesOnAmountMinor } from "./document-math";

export type ExpenseTaxLine = {
  name?: string | null;
  /** The rate in percent ("8.5"); empty, null or 0 means a fixed amount. */
  percent?: string | number | null;
  /** The tax amount ("8.50"). */
  amount?: string | number | null;
};

/** The line with its tax amount as a 2-decimal string. */
export type ExpenseTaxResult<T extends ExpenseTaxLine> = T & { amount: string };

type IsCompound = (taxName: string) => boolean;
const noCompound: IsCompound = () => false;

function rateOf(t: Pick<ExpenseTaxLine, "percent">): number {
  const n = Number(t.percent ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

type Currency = string | null | undefined;

function cents(v: string | number | null | undefined, currency?: Currency): number {
  return toMinor(v ?? 0, moneyScale(currency));
}

function fixed(minor: number, currency?: Currency): string {
  const scale = moneyScale(currency);
  return formatMinor(minor, scale);
}

/** Each tax's amount on `subtotalMinor`: from its rate, or its own amount when it has none. */
function amountsOn(
  subtotalMinor: number,
  taxes: readonly ExpenseTaxLine[],
  isCompound: IsCompound,
  currency?: Currency,
): number[] {
  // The rate calculation adds a rated primary itself. Include a fixed primary in its base.
  const { compounded, swap } = lineCompounding(
    { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
    isCompound,
  );
  const primary = taxes[swap ? 1 : 0];
  const fixedBase = compounded && !rateOf(primary) ? cents(primary.amount, currency) : 0;
  const byRate = taxesOnAmountMinor(
    subtotalMinor + fixedBase,
    taxes.map((t) => ({ name: t.name, percent: rateOf(t) })),
    isCompound,
    currency,
  );
  return taxes.map((t, i) => (rateOf(t) > 0 ? byRate[i] : cents(t.amount, currency)));
}

/**
 * The taxes on a pre-tax subtotal (the full form, where the amount typed is the subtotal): each tax
 * with a rate is recalculated from the subtotal; a tax without a rate keeps its amount as given
 * (a typed string is left alone, so a half-typed "1," isn't rewritten).
 */
export function expenseTaxesOnSubtotal<T extends ExpenseTaxLine>(
  subtotal: string | number | null | undefined,
  taxes: readonly T[],
  isCompound: IsCompound = noCompound,
  currency?: Currency,
): Array<ExpenseTaxResult<T>> {
  const minor = amountsOn(cents(subtotal, currency), taxes, isCompound, currency);
  return taxes.map((t, i) => ({
    ...t,
    amount:
      rateOf(t) > 0
        ? fixed(minor[i], currency)
        : typeof t.amount === "string"
          ? t.amount
          : fixed(cents(t.amount, currency), currency),
  }));
}

/** The tax and the total of a subtotal plus taxes whose amounts are already known. */
export function expenseTotals(
  subtotal: string | number | null | undefined,
  taxes: readonly ExpenseTaxLine[],
  currency?: Currency,
): { subtotal: string; tax: string; total: string } {
  const taxMinor = taxes.reduce((sum, t) => sum + cents(t.amount, currency), 0);
  const subMinor = cents(subtotal, currency);
  return {
    subtotal: fixed(subMinor, currency),
    tax: fixed(taxMinor, currency),
    total: fixed(subMinor + taxMinor, currency),
  };
}

/**
 * The taxes inside a total, in minor units: the one rule for the form, the drawer, other income, bank
 * lines and the API. Each tax with a rate is taken from the total and rounded once; the subtotal is
 * whatever the taxes leave, so the parts always add up. A tax with a `fixedMinor` amount keeps it.
 *
 *  - Taxes side by side: any fixed amount comes off first, then each is total × rate / (100 + both rates).
 *  - A compound tax beside a primary tax (lineCompounding) is the outer layer, total × rate / (100 +
 *    rate), and the primary tax is taken the same way from what is left (#315).
 */
export function taxesInsideTotalMinor(
  totalMinor: number,
  taxes: ReadonlyArray<{
    name?: string | null;
    percent?: string | number | null;
    fixedMinor: number | null;
  }>,
  isCompound: IsCompound = noCompound,
  currency?: Currency,
): number[] {
  const out = taxes.map((t) => t.fixedMinor ?? 0);
  const { compounded, swap } = lineCompounding(
    { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
    isCompound,
  );
  if (compounded) {
    const [primary, compound] = swap ? [1, 0] : [0, 1];
    let left = totalMinor;
    for (const i of [compound, primary]) {
      if (taxes[i].fixedMinor === null)
        out[i] = inclusiveTaxMinor(left, rateOf(taxes[i]), currency);
      left -= out[i];
    }
    return out;
  }
  const base = totalMinor - out.reduce((a, b) => a + b, 0);
  const rates = taxes.reduce((sum, t) => sum + (t.fixedMinor === null ? rateOf(t) : 0), 0);
  return taxes.map((t, i) =>
    t.fixedMinor === null ? inclusiveTaxMinor(base, rateOf(t), currency, rates) : out[i],
  );
}

/**
 * Splits a total that includes tax (the drawer, where the amount typed is the total paid) into its
 * subtotal and taxes, so 217.00 at 8.5% gives a subtotal of 200.00 and tax of 17.00. A tax without a
 * rate keeps its amount. The subtotal is negative when fixed taxes are more than the total: the
 * caller should refuse that.
 */
export function splitExpenseTotal<T extends ExpenseTaxLine>(
  total: string | number | null | undefined,
  taxes: readonly T[],
  isCompound: IsCompound = noCompound,
  currency?: Currency,
): { subtotal: string; tax: string; total: string; taxes: Array<ExpenseTaxResult<T>> } {
  const totalMinor = cents(total, currency);
  const minor = taxesInsideTotalMinor(
    totalMinor,
    taxes.map((t) => ({
      name: t.name,
      percent: t.percent,
      fixedMinor: rateOf(t) > 0 ? null : cents(t.amount, currency),
    })),
    isCompound,
    currency,
  );
  const taxMinor = minor.reduce((a, b) => a + b, 0);
  return {
    subtotal: fixed(totalMinor - taxMinor, currency),
    tax: fixed(taxMinor, currency),
    total: fixed(totalMinor, currency),
    taxes: taxes.map((t, i) => ({ ...t, amount: fixed(minor[i], currency) })),
  };
}

/** An amount was typed in: a number of 0 or more (0 records a full refund). */
function hasEntry(entered: string | number | null | undefined): boolean {
  if (entered === null || entered === undefined) return false;
  if (typeof entered === "string" && !entered.trim()) return false;
  const n = Number(entered);
  return Number.isFinite(n) && n >= 0;
}

/**
 * The expense form's taxes for the amount typed in: with `includesTax` the amount is the total
 * from the receipt and the taxes are backed out of it (FreshBooks' "amount includes tax");
 * otherwise it's the pre-tax subtotal and the taxes go on top.
 */
export function expenseTaxesForEntry<T extends ExpenseTaxLine>(
  entered: string | number | null | undefined,
  taxes: readonly T[],
  includesTax: boolean,
  isCompound: IsCompound = noCompound,
  currency?: Currency,
): Array<ExpenseTaxResult<T>> {
  // Nothing typed yet (or not a number, or below zero, which the form refuses): leave the taxes
  // alone. 0 is a real amount, a full refund (#1597): a tax with a rate on it is 0 too.
  if (!hasEntry(entered)) return taxes.map((t) => ({ ...t, amount: String(t.amount ?? "") }));
  return includesTax
    ? splitExpenseTotal(entered, taxes, isCompound, currency).taxes
    : expenseTaxesOnSubtotal(entered, taxes, isCompound, currency);
}

/**
 * Subtotal, tax and total for the amount typed in and taxes whose amounts are known: the amount is
 * the total when `includesTax` (the subtotal is what's left after tax), else the subtotal.
 */
export function expenseEntryTotals(
  entered: string | number | null | undefined,
  taxes: readonly ExpenseTaxLine[],
  includesTax: boolean,
  currency?: Currency,
): { subtotal: string; tax: string; total: string } {
  if (!includesTax) return expenseTotals(entered, taxes, currency);
  const taxMinor = taxes.reduce((sum, t) => sum + cents(t.amount, currency), 0);
  const totalMinor = cents(entered, currency);
  return {
    subtotal: fixed(totalMinor - taxMinor, currency),
    tax: fixed(taxMinor, currency),
    total: fixed(totalMinor, currency),
  };
}
