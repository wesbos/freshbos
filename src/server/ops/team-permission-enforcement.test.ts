/**
 * What Team Members shows for a member is what the server enforces: the Owner's module overrides
 * reach every owner/admin endpoint, View All Financial Reports decides the financial reports, the
 * dashboard aggregates carry only what the member's modules open, and the bell leaves out clients
 * outside a member's Client Access.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { createTeamMemberRecord, resolveMemberPermissions } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  vi.unstubAllGlobals();
});

const allowed = (perms: ReturnType<typeof resolveMemberPermissions>, m: string, p: string) =>
  checkApiEndpointPermission(m, p, perms).allowed;

describe("module overrides on owner/admin endpoints", () => {
  const admin = resolveMemberPermissions("admin");
  const restricted = resolveMemberPermissions("admin", {
    modules: { payments: false, invoices: false, clients: false, settings: false, expenses: false },
  });

  it.each([
    ["POST", "/api/payments/x/refund"],
    ["POST", "/api/clients/x/merge"],
    ["POST", "/api/clients/x/dismiss-duplicates"],
    ["POST", "/api/clients/x/portal-invite"],
    ["POST", "/api/clients/x/card-request"],
    ["DELETE", "/api/clients/x/portal-team/y"],
    ["POST", "/api/settings/stripe-saved-cards/preview"],
    ["POST", "/api/settings/stripe-saved-cards/apply"],
    ["POST", "/api/import/freshbooks/start"],
    ["GET", "/api/import/freshbooks"],
    ["GET", "/api/integrations/webhooks"],
    ["POST", "/api/integrations/webhooks"],
    ["POST", "/api/integrations/webhook-deliveries/d1/redeliver"],
    ["PUT", "/api/expenses/mileage/rates"],
    ["GET", "/api/resources/webhookCallbacks"],
  ])("%s %s: a default admin may, one whose Owner turned the module off may not", (m, p) => {
    expect(allowed(admin, m, p)).toBe(true);
    expect(allowed(restricted, m, p)).toBe(false);
  });

  it("leaves an endpoint no rule names to the owner alone", () => {
    expect(allowed(admin, "GET", "/api/some-future-endpoint")).toBe(false);
    expect(allowed(resolveMemberPermissions("owner"), "GET", "/api/some-future-endpoint")).toBe(
      true,
    );
  });
});

describe("View All Financial Reports", () => {
  const manager = resolveMemberPermissions("manager");
  const FINANCIAL = [
    "profit-loss",
    "balance-sheet",
    "general-ledger",
    "trial-balance",
    "cash-flow",
    "account-balances",
    "journal-entry",
    "tax-summary",
    "tax-payments",
    "bank-reconciliation",
    "audit-log",
    "profit-loss:cash",
  ];

  it.each(FINANCIAL)("keeps %s from a default manager", (type) => {
    expect(allowed(manager, "GET", `/api/reports/${type}`)).toBe(false);
    expect(checkApiEndpointPermission("GET", `/api/reports/${type}`, manager)).toMatchObject({
      requiredCapability: "canViewAllReports",
    });
  });

  it.each(FINANCIAL)("lets an accountant, an admin and a manager granted it run %s", (type) => {
    expect(allowed(resolveMemberPermissions("accountant"), "GET", `/api/reports/${type}`)).toBe(
      true,
    );
    expect(allowed(resolveMemberPermissions("admin"), "GET", `/api/reports/${type}`)).toBe(true);
    const granted = resolveMemberPermissions("manager", {
      capabilities: { canViewAllReports: true },
    });
    expect(allowed(granted, "GET", `/api/reports/${type}`)).toBe(true);
  });

  it("still gives a manager the operational reports their modules cover", () => {
    for (const type of [
      "accounts-aging",
      "accounts-payable-aging",
      "invoice-details",
      "revenue-by-client",
      "recurring-revenue",
      "payments-collected",
      "expense-report",
      "time-entry-details",
      "retainer-summary",
      "project-profitability",
      "team-utilization",
    ])
      expect(allowed(manager, "GET", `/api/reports/${type}`), type).toBe(true);
  });

  it("needs the report's own module when the member can't view all reports", () => {
    const noInvoices = resolveMemberPermissions("manager", { modules: { invoices: false } });
    expect(allowed(noInvoices, "GET", "/api/reports/accounts-aging")).toBe(false);
    expect(allowed(noInvoices, "GET", "/api/reports/invoice-details")).toBe(false);
    expect(allowed(noInvoices, "GET", "/api/reports/time-entry-details")).toBe(true);
    const noExpenses = resolveMemberPermissions("manager", { modules: { expenses: false } });
    expect(allowed(noExpenses, "GET", "/api/reports/expense-report")).toBe(false);
  });
});

async function setupApp() {
  const t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const member = (role: string, extra: Record<string, unknown> = {}) => {
    const m = createTeamMemberRecord(
      t.db,
      { email: `${role}-${apps.length}@example.com`, firstName: role, role, ...extra },
      { status: "Active" },
    );
    return { ...m, cookie: t.sessionCookie(m.userSourceId) };
  };
  const as = (cookie: string, method: string, path: string, body?: unknown) => {
    t.setCookie(cookie);
    return t.request(method, path, body);
  };
  return { t, ownerCookie, member, as };
}

/** An open $500 invoice, a $120 expense and a manual bank account, all in the current year. */
async function seedBooks(app: Awaited<ReturnType<typeof setupApp>>) {
  const { t, ownerCookie, as } = app;
  const client = (
    await as(ownerCookie, "POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  const today = new Date().toISOString().slice(0, 10);
  const inv = await as(ownerCookie, "POST", "/api/resources/invoices", {
    clientSourceId: client.sourceId,
    status: "sent",
    createDate: today,
    dueDate: "2999-01-01",
    lines: [{ name: "Work", qty: 1, unitCost: 500 }],
  });
  expect(inv.status).toBe(201);
  const exp = await as(ownerCookie, "POST", "/api/expenses", {
    vendor: "Paper Co",
    amount: 120,
    date: today,
  });
  expect(exp.status).toBeLessThan(300);
  t.db
    .insert(schema.bankConnections)
    .values({
      sourceId: "bank-1",
      institutionName: "Example Bank",
      accountName: "Operating",
      accountMask: "1234",
      balance: "98765.43",
      status: "manual",
      rawJson: {},
    } as typeof schema.bankConnections.$inferInsert)
    .run();
  return { client, year: Number(today.slice(0, 4)) };
}

describe("the dashboard carries only what the member's modules open", () => {
  it("gives the owner every figure", async () => {
    const app = await setupApp();
    await seedBooks(app);
    const res = await app.as(app.ownerCookie, "GET", "/api/dashboard");
    expect(res.status).toBe(200);
    expect(res.json.bankConnections).toHaveLength(1);
    expect(res.json.outstandingInvoices.totalOutstanding).toBe(500);
    expect(res.json.expenses.total).toBe(120);
  });

  it("leaves bank accounts out for a default manager (no Bank Connections)", async () => {
    const app = await setupApp();
    await seedBooks(app);
    const manager = app.member("manager");
    expect((await app.as(manager.cookie, "GET", "/api/resources/bankConnections")).status).toBe(
      403,
    );
    const res = await app.as(manager.cookie, "GET", "/api/dashboard");
    expect(res.status).toBe(200);
    expect(res.json.bankConnections).toEqual([]);
    // Their modules still open invoices and expenses.
    expect(res.json.outstandingInvoices.totalOutstanding).toBe(500);
    expect(res.json.expenses.total).toBe(120);
    // Profit and Loss is a financial report a default manager can't run.
    expect(res.json.profitAndLoss.months).toEqual([]);
  });

  it("leaves out invoices, payments, expenses and profit and loss when their modules are off", async () => {
    const app = await setupApp();
    const { year } = await seedBooks(app);
    const manager = app.member("manager", {
      customPermissions: {
        modules: { invoices: false, payments: false, expenses: false, reports: false },
      },
    });
    const res = await app.as(manager.cookie, "GET", `/api/dashboard?year=${year}`);
    expect(res.status).toBe(200);
    const d = res.json;
    expect(d.outstandingInvoices.totalOutstanding).toBe(0);
    expect(d.invoices).toEqual({ count: 0, total: 0 });
    expect(d.payments).toEqual({ count: 0, total: 0 });
    expect(d.expenses).toEqual({ count: 0, total: 0 });
    expect(d.spendingByCategory).toEqual([]);
    expect(d.profitAndLoss.months).toEqual([]);
    for (const totals of Object.values(d.byCurrency) as Array<Record<string, number>>)
      expect(Object.values(totals).every((v) => v === 0)).toBe(true);

    const widgets = (await app.as(manager.cookie, "GET", "/api/dashboard/widgets")).json.data;
    expect(widgets.outstanding.total).toBe(0);
    expect(widgets.outstanding.invoices).toEqual({});
    expect(widgets.spending.total).toBe(0);
    expect(widgets.spending.categories).toEqual([]);

    const revExp = (await app.as(manager.cookie, "GET", "/api/dashboard/revenue-expenses")).json
      .data;
    for (const month of revExp.months) {
      expect(month.received).toBe(0);
      expect(month.outstanding).toBe(0);
    }
  });
});

describe("the bell and Client Access", () => {
  it("leaves out statement emails and recurring errors of clients the member can't see", async () => {
    const app = await setupApp();
    const { t, ownerCookie, as } = app;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 })),
    );
    for (const [sourceId, organization] of [
      ["c1", "Example Customer"],
      ["c2", "Other Customer"],
    ])
      t.db
        .insert(schema.clients)
        .values({ sourceId, organization, email: `${sourceId}@example.com`, rawJson: {} })
        .run();
    t.db
      .insert(schema.recurringProfiles)
      .values([
        { sourceId: "rp-1", clientSourceId: "c1", rawJson: {} },
        { sourceId: "rp-2", clientSourceId: "c2", rawJson: {} },
      ] as Array<typeof schema.recurringProfiles.$inferInsert>)
      .run();
    const limited = { mode: "specific", clientIds: ["c1"] };
    const manager = app.member("manager", { clientAccess: limited });
    const employee = app.member("employee", { clientAccess: limited });

    for (const [client, name] of [
      ["c1", "Example Customer"],
      ["c2", "Other Customer"],
    ]) {
      const sent = await as(ownerCookie, "POST", "/api/emails/send", {
        entityType: "statement",
        clientSourceId: client,
        toEmail: "billing@example.org",
        subject: `Statement for ${name}`,
        body: "Your statement.",
        attachPdf: false,
      });
      expect(sent.status).toBe(200);
    }
    t.services.recordEvent("recurring.error", "recurring", {
      profileSourceId: "rp-1",
      label: "Example Customer",
      message: "The template has no lines.",
    });
    t.services.recordEvent("recurring.error", "recurring", {
      profileSourceId: "rp-2",
      label: "Other Customer",
      message: "The template has no lines.",
    });

    const bell = async (cookie: string) => {
      const res = await as(cookie, "GET", "/api/notifications");
      expect(res.status).toBe(200);
      return (res.json.data as Array<{ title: string; message: string }>)
        .map((i) => `${i.title} ${i.message}`)
        .join("\n");
    };
    const managerBell = await bell(manager.cookie);
    expect(managerBell).toContain("Statement for Example Customer");
    expect(managerBell).toContain("A recurring invoice for Example Customer");
    expect(managerBell).not.toContain("Other Customer");

    const employeeBell = await bell(employee.cookie);
    expect(employeeBell).toContain("Statement for Example Customer");
    expect(employeeBell).not.toContain("Other Customer");

    // The owner sees both.
    const ownerBell = await bell(app.member("admin").cookie);
    expect(ownerBell).toContain("Statement for Other Customer");
    expect(ownerBell).toContain("A recurring invoice for Other Customer");
  });
});
