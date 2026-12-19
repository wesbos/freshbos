/**
 * The notification bell (#353): it keeps the caller's notifications whatever else happens in the
 * account, for five months; client comments and files read as FreshBooks words them; payments say
 * partial or paid in full; a recurring invoice that can't be created reaches the owner by email.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, getOrCreatePublicToken, SESSION_COOKIE_NAME } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { readNotificationSettings } from "../notifications/notification-emails";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Item = {
  type: string;
  title: string;
  message: string;
  linkUrl: string;
  entityType: string | null;
  clientSourceId: string | null;
  read: boolean;
};

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const signInAs = (role: string) => {
    const member = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    return t.sessionCookie(member.userSourceId);
  };
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Acme Inc.",
      email: "ap@example.com",
      currencyCode: "USD",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "0042",
      clientSourceId: "c-acme",
      organization: "Acme Inc.",
      status: "sent",
      currencyCode: "USD",
      amount: "500.00",
      outstanding: "200.00",
      paidAmount: "300.00",
      rawJson: {},
    })
    .run();
  const bell = async (cookie: string) => {
    t.setCookie(cookie);
    const res = await t.request("GET", "/api/notifications");
    expect(res.status).toBe(200);
    return res.json as { data: Item[]; unreadCount: number };
  };
  return { t, ownerCookie, signInAs, bell };
}

describe("notification bell", () => {
  it("keeps a payment after a run of other work", async () => {
    const { t, ownerCookie, signInAs, bell } = await setup();
    const manager = signInAs("manager");
    t.services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      organization: "Acme Inc.",
      amount: "300.00",
      currencyCode: "USD",
    });
    t.setCookie(ownerCookie);
    for (let i = 0; i < 41; i++)
      await t.request("POST", "/api/resources/clients", { organization: `Client ${i}` });

    for (const cookie of [ownerCookie, manager]) {
      const { data, unreadCount } = await bell(cookie);
      const paid = data.find((i) => i.type === "invoice.paid");
      expect(paid).toBeDefined();
      expect(unreadCount).toBeGreaterThan(0);
    }
    // The owner's own 41 clients aren't news to them.
    expect((await bell(ownerCookie)).data.some((i) => i.type === "clients.create")).toBe(false);
  });

  it("says partial or paid in full, as of the payment", async () => {
    const { t, ownerCookie, bell } = await setup();
    t.services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      amount: "300.00",
      currencyCode: "USD",
    });
    t.db.update(schema.invoices).set({ outstanding: "0", paidAmount: "500.00" }).run();
    t.services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      amount: "200.00",
      currencyCode: "USD",
    });
    const titles = (await bell(ownerCookie)).data
      .filter((i) => i.type === "invoice.paid")
      .map((i) => i.title);
    expect(titles).toEqual([
      "Invoice 0042 paid in full",
      "Partial payment received for invoice 0042",
    ]);
  });

  it("leaves out notifications older than five months", async () => {
    const { t, ownerCookie, bell } = await setup();
    const old = new Date();
    old.setUTCMonth(old.getUTCMonth() - 6);
    t.db
      .insert(schema.appEvents)
      .values({
        type: "invoice.viewed",
        source: "public",
        payloadJson: { invoiceSourceId: "inv-1", invoiceNumber: "0042" },
        receivedAt: old.toISOString(),
      })
      .run();
    expect((await bell(ownerCookie)).data.some((i) => i.type === "invoice.viewed")).toBe(false);
  });

  it("names the client and the invoice of a comment, links to it, and skips your own reply", async () => {
    const { t, ownerCookie, signInAs, bell } = await setup();
    const manager = signInAs("manager");
    const token = getOrCreatePublicToken(t.sqlite, "invoice", "inv-1");
    t.setCookie("");
    expect(
      (
        await t.request("POST", `/api/public/invoices/${token}/comments`, {
          body: "Can we pay the rest next month?",
        })
      ).status,
    ).toBeLessThan(300);
    t.setCookie(ownerCookie);
    expect(
      (await t.request("POST", "/api/invoices/inv-1/comments", { body: "Yes, that works." }))
        .status,
    ).toBeLessThan(300);

    for (const cookie of [ownerCookie, manager]) {
      const comments = (await bell(cookie)).data.filter((i) => i.type === "document.comment_added");
      const fromClient = comments.find((i) => i.title.startsWith("Acme Inc."));
      expect(fromClient).toMatchObject({
        title: "Acme Inc. commented on invoice 0042 ($500.00)",
        message: "Can we pay the rest next month?",
        linkUrl: "/invoices/inv-1",
        entityType: "invoice",
        clientSourceId: "c-acme",
      });
      // The owner's reply: news to the manager, not to the owner.
      expect(comments).toHaveLength(cookie === ownerCookie ? 1 : 2);
    }
  });

  it("shows a client's project file to the team, with the project", async () => {
    const { t, ownerCookie, signInAs, bell } = await setup();
    const manager = signInAs("manager");
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-1", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    t.services.recordEvent("project.client_file_added", "client-portal", {
      projectSourceId: "p-1",
      clientSourceId: "c-acme",
      filename: "brief.pdf",
    });
    for (const cookie of [ownerCookie, manager]) {
      const item = (await bell(cookie)).data.find((i) => i.type === "project.client_file_added");
      expect(item).toMatchObject({
        title: "Acme Inc. added a file to Website",
        message: "brief.pdf",
        linkUrl: "/projects/p-1",
      });
    }
  });

  it("links every item to its record and leaves audit-only events out (#696)", async () => {
    const { t, ownerCookie, signInAs, bell } = await setup();
    const manager = signInAs("manager");
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-1", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const quiet = [
      ["invoice.card_charge_started", { invoiceSourceId: "inv-1", amount: "10.00" }],
      ["invoice.card_charge_canceled", { invoiceSourceId: "inv-1" }],
      ["client_portal.saved_method_paid", { clientSourceId: "c-acme", invoiceCount: 2 }],
      ["client_portal.saved_method_charge_started", { clientSourceId: "c-acme" }],
      ["client_portal.checkout_started", { clientSourceId: "c-acme" }],
      ["client_portal.link_requested", { clientSourceId: "c-acme" }],
      ["auth.profile.update", { userSourceId: "someone-else", fields: [] }],
    ] as const;
    for (const [type, payload] of quiet) t.services.recordEvent(type, "test", { ...payload });
    t.services.recordEvent("projects.update", "local-api", {
      userSourceId: "someone-else",
      resource: "projects",
      sourceId: "p-1",
      fields: ["title"],
    });
    t.services.recordEvent("recurringProfiles.generate_now", "local-action", {
      sourceId: "rp-1",
      invoiceSourceId: "inv-1",
    });
    const items = (await bell(ownerCookie)).data;
    for (const [type] of quiet) expect(items.some((i) => i.type === type)).toBe(false);
    expect(items.find((i) => i.type === "projects.update")).toMatchObject({
      title: "Project updated",
      message: "Website",
      linkUrl: "/projects/p-1",
    });
    expect(items.find((i) => i.type === "recurringProfiles.generate_now")).toMatchObject({
      title: "Invoice 0042 created from a recurring template",
      linkUrl: "/invoices/inv-1",
    });
    expect(items.filter((i) => i.linkUrl === "/")).toEqual([]);
    // Payment-method events need Payments: an Employee doesn't see the card (#696).
    t.services.recordEvent("clients.card_saved", "stripe-webhook", {
      clientSourceId: "c-acme",
      card: "Visa ending 4242",
    });
    expect((await bell(manager)).data.some((i) => i.type === "clients.card_saved")).toBe(true);
    const employee = signInAs("employee");
    expect((await bell(employee)).data.some((i) => i.type === "clients.card_saved")).toBe(false);
  });

  it("says what a declined portal charge was for (#696)", async () => {
    const { t, ownerCookie, bell } = await setup();
    t.services.recordEvent("client_portal.saved_method_charge_failed", "client-portal", {
      clientSourceId: "c-acme",
      invoiceSourceId: "inv-1",
      invoiceSourceIds: ["inv-1", "inv-2"],
      invoiceNumber: "0042, 0043",
      amount: "33.33",
      currencyCode: "USD",
      card: "Visa ending 0341",
      method: "card",
      message: "Your card was declined.",
    });
    expect(
      (await bell(ownerCookie)).data.find(
        (i) => i.type === "client_portal.saved_method_charge_failed",
      ),
    ).toMatchObject({
      title: "Acme Inc.'s payment in the client portal didn't go through",
      message:
        "The $33.33 charge from Visa ending 0341 for invoices 0042, 0043 didn't go through. Your card was declined.",
      linkUrl: "/clients/c-acme",
    });
  });

  it("marks every shown notification read with Mark all as read", async () => {
    const { t, signInAs, bell } = await setup();
    const manager = signInAs("manager");
    t.services.recordEvent("invoice.viewed", "public", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
    });
    // 250 newer events that aren't notifications (sign-ins).
    for (let i = 0; i < 250; i++)
      t.services.recordEvent("auth.login", "auth", { userSourceId: `user-${i}` });
    expect((await bell(manager)).data.find((i) => i.type === "invoice.viewed")?.read).toBe(false);
    t.setCookie(manager);
    const res = await t.request("POST", "/api/notifications/mark-read", { all: true });
    expect(res.json.unreadCount).toBe(0);
    expect((await bell(manager)).unreadCount).toBe(0);
  });
});

describe("a recurring invoice that can't be created", () => {
  it("emails the owner once per issue date", async () => {
    const { t } = await setup();
    configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m@example.com>" })) });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    t.db
      .insert(schema.recurringProfiles)
      .values({
        sourceId: "rp-1",
        clientSourceId: "c-acme",
        nextDate: "2027-02-01",
        rawJson: {},
      })
      .run();
    const fail = () =>
      t.services.recordEvent("recurring.error", "recurring", {
        profileSourceId: "rp-1",
        label: "Acme Inc.",
        message: "The client was deleted.",
      });
    fail();
    fail();
    const owner = t.db
      .select()
      .from(schema.notificationEmails)
      .all()
      .filter((m) => m.kind === "recurring_error");
    expect(owner).toHaveLength(1);
    expect(owner[0].subject).toBe("A recurring invoice for Acme Inc. couldn't be created");
    expect(owner[0].body).toContain("The client was deleted.");
    expect(owner[0].body).toContain("An invoice couldn't be delivered");
  });
});

describe("comment switches", () => {
  it("estimate and project comments follow the old single switch until set", async () => {
    const { t } = await setup();
    writeSettingsSection(t.db, "notifications", { clientComment: false });
    expect(readNotificationSettings(t.db)).toMatchObject({
      clientComment: false,
      estimateComment: false,
      projectComment: false,
    });
    writeSettingsSection(t.db, "notifications", { estimateComment: true });
    expect(readNotificationSettings(t.db)).toMatchObject({
      clientComment: false,
      estimateComment: true,
      projectComment: false,
    });
  });
});
