/**
 * Automatic card billing (AutoPay) on recurring invoice templates requires Owner or Admin access,
 * matching direct card charges (/api/invoices/:id/charge and /autopay). Managers and other
 * non-admin roles with Create Invoices can still manage standard recurring templates, pause
 * templates, and edit non-billing notes. Fictional data only.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { storeSavedCard } from "../payments/saved-cards";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const nextIp = () => `10.71.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_recurring_role" });
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  writeSettingsSection(t.db, "payments", { stripe: true });

  const admin = createTeamMemberRecord(
    t.db,
    { email: "ada@example.com", firstName: "Ada", role: "admin" },
    { status: "Active" },
  );
  const manager = createTeamMemberRecord(
    t.db,
    { email: "morgan@example.com", firstName: "Morgan", role: "manager" },
    { status: "Active" },
  );

  const as = (cookie: string, method: string, path: string, body?: unknown) => {
    t.setCookie(cookie);
    return t.request(method, path, body);
  };

  const client1 = (
    await as(ownerCookie, "POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "billing@acme.example.com",
    })
  ).json.data;
  const client2 = (
    await as(ownerCookie, "POST", "/api/resources/clients", {
      organization: "Globex Corp.",
      email: "ap@globex.example.com",
    })
  ).json.data;

  storeSavedCard(t.db, client1.sourceId, {
    customerId: "cus_acme",
    paymentMethodId: "pm_acme",
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2032,
  });

  return {
    t,
    ownerCookie,
    adminCookie: t.sessionCookie(admin.userSourceId),
    managerCookie: t.sessionCookie(manager.userSourceId),
    client1,
    client2,
    as,
  };
}

describe("recurring template AutoPay role checks", () => {
  it("prevents a manager from creating an AutoPay template, while allowing standard templates and admins", async () => {
    const { as, managerCookie, adminCookie, client1 } = await setup();

    const baseBody = {
      clientSourceId: client1.sourceId,
      frequency: "m",
      nextDate: "2028-01-15",
      lines: [{ name: "Monthly hosting", qty: 1, unitCost: 250 }],
    };

    expect(
      (
        await as(managerCookie, "POST", "/api/resources/recurringProfiles", {
          ...baseBody,
          autoBill: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await as(managerCookie, "POST", "/api/resources/invoiceProfiles", {
          ...baseBody,
          autoBill: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await as(managerCookie, "POST", "/api/resources/recurringProfiles", {
          ...baseBody,
          auto_bill: true,
        })
      ).status,
    ).toBe(403);

    // A standard (non-AutoPay) template is still allowed for a manager.
    const standard = await as(managerCookie, "POST", "/api/resources/recurringProfiles", {
      ...baseBody,
      autoBill: false,
    });
    expect(standard.status).toBe(201);
    expect(standard.json.data.autoBill).toBe(false);

    // An admin can create an AutoPay template.
    const byAdmin = await as(adminCookie, "POST", "/api/resources/recurringProfiles", {
      ...baseBody,
      autoBill: true,
    });
    expect(byAdmin.status).toBe(201);
    expect(byAdmin.json.data.autoBill).toBe(true);
  });

  it("prevents a manager from enabling AutoPay or changing billing/schedule fields on an AutoPay template", async () => {
    const { as, ownerCookie, adminCookie, managerCookie, client1, client2 } = await setup();

    const plain = (
      await as(ownerCookie, "POST", "/api/resources/recurringProfiles", {
        clientSourceId: client1.sourceId,
        frequency: "m",
        nextDate: "2028-02-01",
        autoBill: false,
        lines: [{ name: "Support", qty: 1, unitCost: 100 }],
      })
    ).json.data;

    // Turning AutoPay on requires owner/admin.
    expect(
      (
        await as(managerCookie, "PUT", `/api/resources/recurringProfiles/${plain.sourceId}`, {
          autoBill: true,
        })
      ).status,
    ).toBe(403);

    const autoTpl = (
      await as(ownerCookie, "POST", "/api/resources/recurringProfiles", {
        clientSourceId: client1.sourceId,
        frequency: "m",
        nextDate: "2028-02-01",
        currencyCode: "USD",
        autoBill: true,
        lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
      })
    ).json.data;

    const path = `/api/resources/recurringProfiles/${autoTpl.sourceId}`;

    // All billing and schedule changes on an AutoPay template are refused for a manager,
    // including alternate unit-cost, tax, and discount field names read by document pricing.
    for (const patch of [
      { clientSourceId: client2.sourceId },
      { amount: 999 },
      { lines: [{ name: "Retainer", qty: 1, unitCost: 999 }] },
      { lines: [{ name: "Retainer", qty: 1, rate: 500, unitCostAmount: 9999 }] },
      { lines: [{ name: "Retainer", qty: 1, unitCost: 500, taxPercent1: 900 }] },
      { lines: [{ name: "Retainer", qty: 1, unitCost: 500, tax_rate_1: 900 }] },
      { lines: [{ name: "Retainer", qty: 1, unitCost: 500, taxPercent2: 50 }] },
      { lines: [{ name: "Retainer", qty: 1, unitCost: 500, tax_rate_2: 50 }] },
      { linesJson: [{ name: "Retainer", qty: 1, unitCost: 999 }] },
      { lines_json: JSON.stringify([{ name: "Retainer", qty: 1, unitCost: 999 }]) },
      { discountValue: 10 },
      { discount_value: 10 },
      { discountPercent: 10 },
      { discount_percent: 10 },
      { discount: 15 },
      { discount: { rate: 15 } },
      { discountTotal: 50 },
      { discount_total: 50 },
      {
        lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
        discountPercent: 10,
      },
      {
        lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
        discount_percent: 10,
      },
      {
        lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
        discount: { rate: 10 },
      },
      { currencyCode: "CAD" },
      { frequency: "w" },
      { nextDate: "2028-01-20" },
    ]) {
      const res = await as(managerCookie, "PUT", path, patch);
      expect(res.status, JSON.stringify(patch)).toBe(403);
    }

    // Verify the AutoPay template remained unchanged after every refused update.
    const storedAfter = (await as(ownerCookie, "GET", path)).json.data;
    expect(Number(storedAfter.amount)).toBe(500);
    expect(Number(storedAfter.discountValue ?? 0)).toBe(0);
    expect(storedAfter.clientSourceId).toBe(client1.sourceId);

    // Sending unchanged lines along with a non-billing note update is still allowed for a manager.
    expect(
      (
        await as(managerCookie, "PUT", path, {
          lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
          notes: "Updated internal note",
        })
      ).status,
    ).toBe(200);
    expect((await as(managerCookie, "PUT", path, { status: "Paused" })).status).toBe(200);

    // Resuming a paused AutoPay template requires owner/admin.
    expect((await as(managerCookie, "PUT", path, { status: "Active" })).status).toBe(403);

    // Duplicating an AutoPay template requires owner/admin.
    expect((await as(managerCookie, "POST", `${path}/actions/duplicate`, {})).status).toBe(403);

    // Admin can resume and update billing details on the AutoPay template.
    expect(
      (
        await as(adminCookie, "PUT", path, {
          status: "Active",
          lines: [{ name: "Retainer", qty: 1, unitCost: 600 }],
        })
      ).status,
    ).toBe(200);
  });

  it("reads a blank or padded status on an AutoPay template the way the scheduler does", async () => {
    const { as, ownerCookie, adminCookie, managerCookie, client1 } = await setup();

    const autoTpl = (
      await as(ownerCookie, "POST", "/api/resources/recurringProfiles", {
        clientSourceId: client1.sourceId,
        frequency: "m",
        nextDate: "2028-04-01",
        autoBill: true,
        onlinePaymentsEnabled: false,
        lines: [{ name: "Hosting", qty: 1, unitCost: 300 }],
      })
    ).json.data;
    const path = `/api/resources/recurringProfiles/${autoTpl.sourceId}`;
    const stored = async () => (await as(ownerCookie, "GET", path)).json.data;

    // A manager can still pause the template and edit its notes.
    expect((await as(managerCookie, "PUT", path, { status: "Paused" })).status).toBe(200);
    expect(
      (await as(managerCookie, "PUT", path, { notes: "Paused while the client is away" })).status,
    ).toBe(200);
    expect((await stored()).status).toBe("Paused");
    expect((await stored()).notes).toBe("Paused while the client is away");

    // Each of these reads as Active, so each is a resume only an owner or admin may make.
    for (const status of [null, "", "   ", " active ", "Active ", "ACTIVE"]) {
      const res = await as(managerCookie, "PUT", path, { status });
      expect(res.status, JSON.stringify(status)).toBe(403);
      expect((await stored()).status, JSON.stringify(status)).toBe("Paused");
    }
    expect((await as(managerCookie, "PUT", path, { profile: { status: " active " } })).status).toBe(
      403,
    );
    expect((await stored()).status).toBe("Paused");

    // Online payments that were turned off stay off unless an owner or admin turns them on.
    for (const onlinePaymentsEnabled of [true, null, "", 1, "true"]) {
      const res = await as(managerCookie, "PUT", path, { onlinePaymentsEnabled });
      expect(res.status, JSON.stringify(onlinePaymentsEnabled)).toBe(403);
    }
    expect((await stored()).rawJson.onlinePaymentsEnabled).toBe(false);
    expect((await as(managerCookie, "PUT", path, { onlinePaymentsEnabled: false })).status).toBe(
      200,
    );

    // An owner sending a blank status leaves the template paused rather than resuming it.
    expect((await as(ownerCookie, "PUT", path, { status: null })).status).toBe(200);
    expect((await stored()).status).toBe("Paused");
    expect((await as(ownerCookie, "PUT", path, { status: "" })).status).toBe(200);
    expect((await stored()).status).toBe("Paused");

    // Owners and admins can still resume it.
    expect((await as(adminCookie, "PUT", path, { status: " active " })).status).toBe(200);
    expect((await stored()).status).toBe("active");
    expect((await as(managerCookie, "PUT", path, { status: "paused" })).status).toBe(200);
    expect((await as(ownerCookie, "PUT", path, { status: "Active" })).status).toBe(200);
    expect((await stored()).status).toBe("Active");
  });

  it("prevents a manager from running generate_now on an AutoPay template, while allowing admins and non-AutoPay templates", async () => {
    const { as, ownerCookie, adminCookie, managerCookie, client1 } = await setup();

    const stripeCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        stripeCalls.push(String(url));
        return Response.json({
          id: "pi_test_1",
          status: "succeeded",
          amount: 50000,
          currency: "usd",
        });
      }),
    );

    const autoTpl = (
      await as(ownerCookie, "POST", "/api/resources/recurringProfiles", {
        clientSourceId: client1.sourceId,
        frequency: "m",
        nextDate: "2028-03-01",
        autoBill: true,
        sendEmail: false,
        lines: [{ name: "AutoPay Retainer", qty: 1, unitCost: 500 }],
      })
    ).json.data;

    const plainTpl = (
      await as(ownerCookie, "POST", "/api/resources/recurringProfiles", {
        clientSourceId: client1.sourceId,
        frequency: "m",
        nextDate: "2028-03-01",
        autoBill: false,
        sendEmail: false,
        lines: [{ name: "Manual Retainer", qty: 1, unitCost: 200 }],
      })
    ).json.data;

    // Manager cannot trigger generate_now on an AutoPay template.
    const denied = await as(
      managerCookie,
      "POST",
      `/api/resources/recurringProfiles/${autoTpl.sourceId}/actions/generate_now`,
      {},
    );
    expect(denied.status).toBe(403);
    expect(stripeCalls).toHaveLength(0);

    // Manager can still trigger generate_now on a non-AutoPay template.
    const plainRun = await as(
      managerCookie,
      "POST",
      `/api/resources/recurringProfiles/${plainTpl.sourceId}/actions/generate_now`,
      {},
    );
    expect(plainRun.status).toBe(200);
    expect(plainRun.json.invoiceSourceId).toBeTruthy();

    // Admin can run generate_now on an AutoPay template.
    const adminRun = await as(
      adminCookie,
      "POST",
      `/api/resources/recurringProfiles/${autoTpl.sourceId}/actions/generate_now`,
      {},
    );
    expect(adminRun.status).toBe(200);
    expect(adminRun.json.invoiceSourceId).toBeTruthy();
  });
});
