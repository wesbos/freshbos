import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { appEvents, expenseCategories, expenses, onlinePaymentOrders } from "../../db/schema";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { FEE_EXPENSE_BATCH, recordFeeExpenses, runFeeExpensesStep } from "./fee-expenses";
import { applyStripeBalanceTransaction } from "./stripe-fees";

let t: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});
afterEach(() => {
  t.close();
  vi.restoreAllMocks();
});

const save = async (section: string, body: unknown) => {
  const r = await t.request("PUT", `/api/settings/${section}`, body);
  expect(r.status).toBe(200);
};
const switchOn = (from: string) => save("payment-options", { feeExpensesFrom: from });

function order(
  sourceId: string,
  date: string,
  fee: string | null,
  over: { gateway?: string } = {},
) {
  t.db
    .insert(onlinePaymentOrders)
    .values({
      sourceId,
      paymentSourceId: `pay-${sourceId}`,
      gateway: over.gateway ?? "Stripe",
      chargeId: `pi_${sourceId}`,
      transactionDate: date,
      status: "paid",
      amount: "100.00",
      feeAmount: fee,
      currencyCode: TEST_BUSINESS.currency,
      rawJson: { payment_intent: `pi_${sourceId}` },
    })
    .run();
}
const fees = () =>
  t.db
    .select()
    .from(expenses)
    .orderBy(expenses.id)
    .all()
    .map((e) => [e.vendor, e.date?.slice(0, 10), e.amount]);

describe("processing fees as expenses", () => {
  it("is off until it is switched on, then records fees from that date once", async () => {
    order("stripe-1", "2026-03-01", "3.20");
    order("stripe-2", "2026-04-01", "2.10");
    order("paypal-3", "2026-04-02", "3.98", { gateway: "PayPal" });
    order("stripe-4", "2026-04-03", "0.00");
    order("stripe-5", "2026-04-04", null);
    order("12345", "2026-04-05", "9.99"); // imported from FreshBooks
    expect(recordFeeExpenses(t.db)).toBe(0);

    await switchOn("2026-04-01");
    const expected = [
      ["Stripe", "2026-04-01", "2.10"],
      ["PayPal", "2026-04-02", "3.98"],
    ];
    expect(fees()).toEqual(expected);
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(fees()).toEqual(expected);
    const pl = runReport(t.db, "profit-loss", {
      currency: TEST_BUSINESS.currency,
      start: "2026-01-01",
      end: "2026-12-31",
      asOf: "2026-12-31",
      method: "accrual",
    });
    expect(pl.rows.find((r) => r.label.startsWith("Bank Fees"))?.cells).toContain(6.08);
  });

  it("records the fee when Stripe reports it later", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-04", null);
    expect(recordFeeExpenses(t.db)).toBe(0);
    applyStripeBalanceTransaction(t.db, "pi_stripe-1", {
      id: "txn_1",
      currency: TEST_BUSINESS.currency,
      amount: 10000,
      fee: 320,
      net: 9680,
      exchangeRate: null,
    });
    expect(recordFeeExpenses(t.db, t.services.recordEvent)).toBe(1);
    expect(fees()).toEqual([["Stripe", "2026-04-04", "3.20"]]);
    // In the audit log, like other automatic changes.
    expect(
      t.db
        .select()
        .from(appEvents)
        .all()
        .some((e) => e.type.endsWith("expenses.create")),
    ).toBe(true);
  });

  it("doesn't bring back an expense that was deleted", async () => {
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    expect((await t.request("DELETE", `/api/expenses/${fee!.sourceId}`)).status).toBe(200);
    expect(recordFeeExpenses(t.db)).toBe(0);
  });

  it("uses the business's own category for fees", async () => {
    const r = await t.request("POST", "/api/resources/expenseCategories", {
      category: "Merchant Account Fees",
    });
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    expect(fee!.categorySourceId).toBe(r.json.data.sourceId);
  });

  it("adds Bank Fees when the business has no category for them", async () => {
    t.db.delete(expenseCategories).where(eq(expenseCategories.category, "Bank Fees")).run();
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    const [category] = t.db
      .select()
      .from(expenseCategories)
      .where(eq(expenseCategories.sourceId, fee!.categorySourceId!))
      .all();
    expect(category!.category).toBe("Bank Fees");
  });

  it("uses a hidden Bank Fees category rather than failing on its name", async () => {
    t.db
      .update(expenseCategories)
      .set({ visibilityState: 2 })
      .where(eq(expenseCategories.category, "Bank Fees"))
      .run();
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-04-01", "3.20"]]);
  });

  it("records a long history in batches, the rest in the alarm", async () => {
    for (let i = 0; i < FEE_EXPENSE_BATCH + 5; i++) order(`stripe-${i}`, "2026-04-01", "1.00");
    const alarms: number[] = [];
    t.services.scheduleAlarm = async (at: number) => void alarms.push(at);
    await switchOn("2026-04-01");
    expect(fees()).toHaveLength(FEE_EXPENSE_BATCH);
    expect(alarms.length).toBeGreaterThan(0);
    expect(runFeeExpensesStep(t.db)).toBeNull();
    expect(fees()).toHaveLength(FEE_EXPENSE_BATCH + 5);
  });

  it("stops when it is switched off, and keeps what it recorded", async () => {
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    await switchOn("");
    order("stripe-2", "2026-04-02", "2.10");
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(fees()).toHaveLength(1);
  });

  it("leaves the payment alone and tries again when an expense can't be recorded", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-01", "3.20");
    t.sqlite.exec("ALTER TABLE expenses RENAME TO expenses_away");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(error).toHaveBeenCalled();
    t.sqlite.exec("ALTER TABLE expenses_away RENAME TO expenses");
    expect(recordFeeExpenses(t.db)).toBe(1);
  });

  it("records the others when one fee can't be recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    order("stripe-1", "2026-04-01", "0.001");
    order("stripe-2", "2026-04-02", "2.10");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-04-02", "2.10"]]);
  });

  it("splits the fee of one charge for two invoices, in the payment's currency", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-04", null);
    order("stripe-2", "2026-04-04", null);
    t.db.update(onlinePaymentOrders).set({ chargeId: "pi_both", currencyCode: "EUR" }).run();
    // Settled in USD: $6.60 of fees at 1.1 is 6.00 EUR.
    applyStripeBalanceTransaction(t.db, "pi_both", {
      id: "txn_1",
      currency: "USD",
      amount: 22000,
      fee: 660,
      net: 21340,
      exchangeRate: 1.1,
    });
    expect(recordFeeExpenses(t.db)).toBe(2);
    expect(
      t.db
        .select()
        .from(expenses)
        .all()
        .map((e) => [e.amount, e.currencyCode]),
    ).toEqual([
      ["3.00", "EUR"],
      ["3.00", "EUR"],
    ]);
  });

  it("waits while the books are locked past today", async () => {
    await save("accounting", { financialLockDate: "2099-12-31" });
    order("stripe-1", "2026-04-29", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([]);
    await save("accounting", { financialLockDate: "" });
    expect(fees()).toEqual([["Stripe", "2026-04-29", "3.20"]]);
  });

  it("records a fee that arrives after its period was locked on the first open day", async () => {
    await save("accounting", { financialLockDate: "2026-04-30" });
    order("stripe-1", "2026-04-29", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-05-01", "3.20"]]);
  });

  it("refuses a date that doesn't exist", async () => {
    const r = await t.request("PUT", "/api/settings/payment-options", {
      feeExpensesFrom: "2026-02-30",
    });
    expect(r.status).toBe(400);
  });
});
