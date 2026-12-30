import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { clients, estimates, invoices, recurringProfiles, recurringRuns } from "../db/schema";
import { runProfile } from "./recurring/recurring";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setupWithEmail() {
  t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<Record<string, any>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 });
    }),
  );
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: "Client Co",
      firstName: "Jane",
      email: "jane@example.com",
      rawJson: {},
    })
    .run();
  t.db
    .insert(invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "0042",
      clientSourceId: "c1",
      status: "draft",
      amount: "10.00",
      rawJson: {},
    })
    .run();
  return { t, sent };
}

describe("email templates", () => {
  it("serves the Settings templates to the send dialog and fills variables on send", async () => {
    const { t, sent } = await setupWithEmail();
    expect(
      (
        await t.request("PUT", "/api/settings/emails", {
          defaultSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
          defaultEstimateSubject: "Estimate {{estimate_number}}",
          emailSignature: "— Acme",
          attachPdf: false,
        })
      ).status,
    ).toBe(200);
    const templates = await t.request("GET", "/api/emails/templates");
    expect(templates.json.data).toMatchObject({
      invoiceSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
      estimateSubject: "Estimate {{estimate_number}}",
      signature: "— Acme",
      attachPdf: false,
      ccSelf: false,
    });

    const res = await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      toEmail: "jane@example.com",
      subject: "Invoice {{invoice_number}} for {{client_first_name}}",
      body: "Hi {{client_first_name}}, see {{invoice_number}} from {{company_name}}.",
      attachPdf: false,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe("Invoice 0042 for Jane");
    // The client-portal link is added (Stripe isn't set up, so it's a "view" link, not "Pay now"),
    // and the footer links to the client account's sign-in page.
    expect(sent[0].text).toMatch(
      new RegExp(
        `^Hi Jane, see 0042 from ${TEST_BUSINESS.name}\\.\\n\\nView invoice 0042 online at\\nhttps://books\\.example\\.com/view/invoice/[A-Za-z0-9_-]{20,}\\n\\n--\\nSee all your invoices, estimates and payments from ${TEST_BUSINESS.name} in your client account:\\nhttps://books\\.example\\.com/portal$`,
      ),
    );
  });

  it("links to the portal, leaves unknown placeholders out, and uses the built-in text without a template", async () => {
    const { t, sent } = await setupWithEmail();
    // Fresh install: no saved template, so the email uses the built-in text in the client's language.
    expect((await t.request("GET", "/api/settings/emails")).json.defaultSubject).toBe("");
    expect(
      (
        await t.request("POST", "/api/emails/send", {
          entityType: "invoice",
          entitySourceId: "i1",
          attachPdf: false,
        })
      ).status,
    ).toBe(200);
    expect(sent[0].subject).toContain("0042");
    expect(sent[0].text).not.toMatch(/\{\{/);
    // The portal link is added to the built-in text too.
    expect(sent[0].text).toMatch(
      /View invoice 0042 online at\nhttps:\/\/books\.example\.com\/view\/invoice\//,
    );

    // A saved template with {{amount_due}} is filled in.
    await t.request("PUT", "/api/settings/emails", {
      defaultMessage: "Here's invoice {{invoice_number}} for {{amount_due}}.",
    });
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      attachPdf: false,
    });
    expect(sent[1].text).toContain("Here's invoice 0042 for $10.00.");

    // {{link}} puts the link where the message says (and it isn't added twice); unknown names vanish.
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      subject: "Invoice {{invoice_number}} {{unknown_var}}",
      body: "Pay here: {{link}} {{ Nope }}\n\n— Acme",
      attachPdf: false,
    });
    expect(sent[2].subject).toBe("Invoice 0042");
    expect(sent[2].text).not.toMatch(/\{\{|unknown_var|Nope/);
    expect(sent[2].text.match(/https:\/\/books\.example\.com\/view\/invoice\//g)).toHaveLength(1);
    // The same token as the share link, so the client lands on this invoice.
    const share = await t.request("GET", "/api/invoices/i1/share-link");
    expect(sent[2].text).toContain(share.json.url);

    // With Stripe ready, the line says "Pay now".
    await t.request("PUT", "/api/settings/payments", {
      password: TEST_OWNER.password,
      stripe: true,
      stripeSecretKey: "sk_test_abcdef123456",
      stripeWebhookSecret: "whsec_abcdef123456",
    });
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      body: "Hi",
      attachPdf: false,
    });
    expect(sent[3].text).toMatch(/^Hi\n\nPay now: view and pay invoice 0042 online at\nhttps:/);

    // Custom (non-document) emails lose stray placeholders too.
    await t.request("POST", "/api/emails/send", {
      entityType: "custom",
      toEmail: "jane@example.com",
      subject: "Hello {{x}}",
      body: "Hi {{client_first_name}}, thanks",
    });
    expect(sent[4].subject).toBe("Hello");
    expect(sent[4].text).toBe("Hi, thanks");

    // PayPal only: "Pay now" for a currency it takes, but not for KWD, which nothing can charge.
    await t.request("PUT", "/api/settings/payments", {
      password: TEST_OWNER.password,
      stripe: false,
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
    });
    const send = async () =>
      t.request("POST", "/api/emails/send", {
        entityType: "invoice",
        entitySourceId: "i1",
        body: "Hi",
        attachPdf: false,
      });
    await send();
    expect(sent.at(-1)!.text).toMatch(/^Hi\n\nPay now: view and pay invoice 0042 online at/);
    t.db.update(invoices).set({ currencyCode: "KWD" }).run();
    await send();
    expect(sent.at(-1)!.text).toMatch(/^Hi\n\nView invoice 0042 online at/);

    // Being charged by AutoPay (a recurring invoice): no "Pay now", the client is told (#842).
    t.db
      .update(invoices)
      .set({
        currencyCode: "USD",
        rawJson: { autobill: { status: "pending", card: "Visa ending 4242" } },
      })
      .run();
    await send();
    expect(sent.at(-1)!.text).toMatch(
      /^Hi\n\nYour saved card \(Visa ending 4242\) is being charged automatically, so there's nothing to pay\.\n\nView invoice 0042 online at/,
    );
  });

  it("puts the Amount Due line in the built-in invoice email, as a recurring invoice sends it (#842)", async () => {
    const { t, sent } = await setupWithEmail();
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      attachPdf: false,
    });
    expect(sent.at(-1)!.text).toContain("Amount Due: $10.00");
  });

  it("attaches the client statement for the chosen period, and refuses to send without a requested PDF", async () => {
    const { t, sent } = await setupWithEmail();
    const ok = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.clientSourceId).toBe("c1");
    expect(sent[0].attachments[0].filename).toBe("Statement-2026-06-30.pdf");

    const missing = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "nope",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
    });
    expect(missing.status).toBe(400);
    expect(sent).toHaveLength(1);
  });
});

describe("a draft from a recurring template, sent by hand", () => {
  const OWN = {
    to: "billing@example.com, sam@example.com",
    cc: "accounts@example.com",
    subject: "Hosting for ::month-1 year::",
    message: "Hi {{client_first_name}}, for ::month::.",
  };

  /** The draft a template with this email made on Jan 10, 2027. */
  async function draftFrom(email: Record<string, string>) {
    const { t, sent } = await setupWithEmail();
    await t.request("PUT", "/api/settings/emails", {
      defaultSubject: "General subject",
      defaultMessage: "General message",
    });
    const template = await t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: "c1",
      frequency: "m",
      nextDate: "2099-01-31",
      sendEmail: false,
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
      email,
    });
    expect(template.status, JSON.stringify(template.json)).toBe(201);
    const templateId: string = template.json.data.sourceId;
    const made = await t.request(
      "POST",
      `/api/resources/recurringProfiles/${templateId}/actions/generate_now`,
      {},
    );
    const id: string = made.json.invoiceSourceId;
    expect(sent).toHaveLength(0);
    t.db.update(recurringRuns).set({ issueDate: "2027-01-10" }).run();
    t.db.update(invoices).set({ createDate: "2027-01-10" }).where(eq(invoices.sourceId, id)).run();
    const saved = async (invoiceId = id) =>
      (await t.request("GET", `/api/emails/templates?invoiceSourceId=${invoiceId}`)).json.data;
    const send = (body: Record<string, unknown> = {}, invoiceId = id) =>
      t.request("POST", `/api/resources/invoices/${invoiceId}/actions/send_by_email`, {
        attachPdf: false,
        ...body,
      });
    return { t, sent, id, templateId, saved, send };
  }

  it("gives the send dialog the template's own To, Cc, subject and message", async () => {
    const { saved } = await draftFrom(OWN);
    expect(await saved()).toMatchObject({
      invoiceSubject: "General subject",
      recurring: {
        toEmail: OWN.to,
        ccEmail: OWN.cc,
        // Filled in for the issue date: the dialog shows what the client will read.
        subject: "Hosting for December 2026",
        body: "Hi {{client_first_name}}, for January.",
      },
    });
  });

  it("sends them when the call names no recipient or text (Bulk Actions, the API)", async () => {
    const { send, sent } = await draftFrom(OWN);
    const res = await send();
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].to).toEqual(["billing@example.com", "sam@example.com"]);
    expect(sent[0].cc).toEqual(["accounts@example.com"]);
    expect(sent[0].subject).toBe("Hosting for December 2026");
    expect(sent[0].text).toMatch(/^Hi Jane, for January\./);
  });

  it("lets what the user typed win, and never adds the template's Cc to a To they chose", async () => {
    const { send, sent } = await draftFrom(OWN);
    await send({ to: "jane@example.com", cc: "", subject: "Typed", message: "Typed too" });
    expect(sent[0].to).toEqual(["jane@example.com"]);
    expect(sent[0].cc ?? []).toEqual([]);
    expect(sent[0].subject).toBe("Typed");
    expect(sent[0].text).toMatch(/^Typed too\n/);
    await send({ to: ["jane@example.com", "kim@example.com"] });
    expect(sent[1].to).toEqual(["jane@example.com", "kim@example.com"]);
    expect(sent[1].cc ?? []).toEqual([]);
  });

  it("copies nobody when the call says so with an empty Cc", async () => {
    const { send, sent } = await draftFrom(OWN);
    await send({ cc: "" });
    expect(sent[0].to).toEqual(["billing@example.com", "sam@example.com"]);
    expect(sent[0].cc ?? []).toEqual([]);
  });

  it("isn't used for a reminder: one for a draft that was marked as sent goes to the client", async () => {
    const { t, id, sent } = await draftFrom(OWN);
    await t.request("POST", `/api/resources/invoices/${id}/actions/mark_sent`, {});
    const res = await t.request("POST", `/api/resources/invoices/${id}/actions/send_reminder`, {});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].to).toEqual(["jane@example.com"]);
    expect(sent[0].cc ?? []).toEqual([]);
  });

  it("names the month the invoice's lines name, also after the invoice's date is changed", async () => {
    const { t, id, send, sent } = await draftFrom(OWN);
    const moved = { createDate: "2027-02-02", dueDate: "2027-03-04" };
    const res = await t.request("PUT", `/api/resources/invoices/${id}`, moved);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await send();
    expect(sent[0].subject).toBe("Hosting for December 2026");
  });

  it("falls back part by part: a template with only a subject keeps the client and the general message", async () => {
    const { saved, send, sent } = await draftFrom({ subject: OWN.subject });
    expect((await saved()).recurring).toEqual({ subject: "Hosting for December 2026" });
    await send();
    expect(sent[0].to).toEqual(["jane@example.com"]);
    expect(sent[0].cc ?? []).toEqual([]);
    expect(sent[0].subject).toBe("Hosting for December 2026");
    expect(sent[0].text).toMatch(/^General message\n/);
  });

  it("falls back to the general email without a template email, or when the template was deleted", async () => {
    const bare = await draftFrom({});
    expect((await bare.saved()).recurring).toBeNull();
    bare.t.close();

    const { t, templateId, saved, send, sent } = await draftFrom(OWN);
    await t.request("DELETE", `/api/resources/recurringProfiles/${templateId}`);
    expect((await saved()).recurring).toBeNull();
    await send();
    expect(sent[0].to).toEqual(["jane@example.com"]);
    expect(sent[0].subject).toBe("General subject");
    // Gone from the database altogether, as after a re-import.
    t.db.delete(recurringProfiles).run();
    expect((await saved()).recurring).toBeNull();
  });

  it("leaves an invoice that isn't from a template alone, a copy of the draft included", async () => {
    const { t, id, saved, send, sent } = await draftFrom(OWN);
    expect((await saved("i1")).recurring).toBeNull();
    expect((await saved("no-such-invoice")).recurring).toBeNull();
    const copy = await t.request("POST", `/api/resources/invoices/${id}/actions/duplicate`, {});
    const copyId: string = copy.json.sourceId ?? copy.json.data.sourceId;
    expect((await saved(copyId)).recurring).toBeNull();
    await send({}, copyId);
    expect(sent[0].to).toEqual(["jane@example.com"]);
    expect(sent[0].subject).toBe("General subject");
  });

  it("never sends another client's invoice to the template's recipients", async () => {
    const { t, id, saved, send, sent } = await draftFrom(OWN);
    t.db
      .insert(clients)
      .values({ sourceId: "c2", organization: "Globex", email: "globex@example.com", rawJson: {} })
      .run();
    t.db.update(invoices).set({ clientSourceId: "c2" }).where(eq(invoices.sourceId, id)).run();
    expect((await saved()).recurring).toBeNull();
    await send();
    expect(sent[0].to).toEqual(["globex@example.com"]);
    expect(sent[0].subject).toBe("General subject");
  });

  it("keeps a client's name that looks like a placeholder as it is", async () => {
    const { t, send, sent } = await draftFrom(OWN);
    t.db.update(clients).set({ firstName: "::year::" }).run();
    await send();
    expect(sent[0].text).toMatch(/^Hi ::year::, for January\./);
  });

  it("reads the same as when the template sends by itself, in the client's language", async () => {
    const { t, templateId, send, sent } = await draftFrom(OWN);
    t.db.update(clients).set({ language: "fr" }).run();
    await send();
    expect(sent[0].subject).toBe("Hosting for décembre 2026");
    t.db.delete(recurringRuns).run();
    // The same template, now emailing its invoices, for the same date.
    await t.request("PUT", `/api/resources/recurringProfiles/${templateId}`, { sendEmail: true });
    const profile = t.db.select().from(recurringProfiles).all()[0]!;
    await runProfile(
      { db: t.db, sqlite: t.sqlite },
      { ...profile, nextDate: "2027-01-10" },
      { today: "2027-01-10" },
    );
    expect(sent).toHaveLength(2);
    for (const part of ["to", "cc", "subject"]) expect(sent[0][part]).toEqual(sent[1][part]);
    const words = (email: Record<string, any>) => String(email.text).split("\n")[0];
    expect(words(sent[0])).toBe(words(sent[1]));
  });

  it("is used by POST /api/emails/send too, and not when the email is for another client", async () => {
    const { t, id, sent } = await draftFrom(OWN);
    t.db
      .insert(clients)
      .values({ sourceId: "c2", organization: "Globex", email: "globex@example.com", rawJson: {} })
      .run();
    const send = (body: Record<string, unknown>) =>
      t.request("POST", "/api/emails/send", {
        entityType: "invoice",
        entitySourceId: id,
        attachPdf: false,
        ...body,
      });
    expect((await send({})).status).toBe(200);
    expect(sent[0].to).toEqual(["billing@example.com", "sam@example.com"]);
    expect(sent[0].cc).toEqual(["accounts@example.com"]);
    expect(sent[0].subject).toBe("Hosting for December 2026");
    await send({ clientSourceId: "c2" });
    expect(sent[1].to).toEqual(["globex@example.com"]);
    expect(sent[1].cc ?? []).toEqual([]);
    await send({ cc: [] });
    expect(sent[2].cc ?? []).toEqual([]);
  });
});

describe("client account link in document emails", () => {
  it("ends invoice and estimate emails with the client account sign-in page, in the client's language", async () => {
    const { t, sent } = await setupWithEmail();
    t.db.update(clients).set({ language: "de" }).run();
    t.db
      .insert(estimates)
      .values({ sourceId: "e1", estimateNumber: "E-7", clientSourceId: "c1", rawJson: {} })
      .run();
    for (const [entityType, entitySourceId] of [
      ["invoice", "i1"],
      ["estimate", "e1"],
    ]) {
      const res = await t.request("POST", "/api/emails/send", {
        entityType,
        entitySourceId,
        toEmail: "jane@example.com",
        attachPdf: false,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
    for (const mail of sent) {
      expect(mail.text).toMatch(
        new RegExp(
          `\\n\\n--\\nAlle Ihre Rechnungen, Angebote und Zahlungen von ${TEST_BUSINESS.name} finden Sie in Ihrem Kundenkonto:\\nhttps://books\\.example\\.com/portal$`,
        ),
      );
      // The sign-in page, never a sign-in link: the email is kept in the sent-email log.
      expect(mail.text).not.toContain("#token=");
    }
    expect(sent).toHaveLength(2);
  });
});

describe("templates for every email type", () => {
  it("sends the old English default text in the client's language: it counts as the built-in text", async () => {
    const { t, sent } = await setupWithEmail();
    t.db.update(clients).set({ language: "fr" }).run();
    // What the settings page used to save when it was opened and saved unchanged.
    await t.request("PUT", "/api/settings/emails", {
      defaultSubject: "New invoice {{invoice_number}} from {{company_name}}",
    });
    expect((await t.request("GET", "/api/emails/templates")).json.data.invoiceSubject).toBe("");
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      attachPdf: false,
    });
    expect(sent[0].subject).toBe(`Facture 0042 – ${TEST_BUSINESS.name}`);
  });

  it("uses each type's reply-to, else the one in Settings → Email", async () => {
    const { t, sent } = await setupWithEmail();
    await t.request("PUT", "/api/settings/emails", {
      replyToEmail: "hello@example.com",
      templates: { invoice: { replyTo: "invoices@example.com" } },
    });
    const send = (body: Record<string, unknown>) =>
      t.request("POST", "/api/emails/send", { attachPdf: false, ...body });
    await send({ entityType: "invoice", entitySourceId: "i1" });
    await send({ entityType: "custom", toEmail: "jane@example.com", subject: "Hi", body: "Hi" });
    expect(sent[0].reply_to).toBe("invoices@example.com");
    expect(sent[1].reply_to).toBe("hello@example.com");
  });

  it("fills in the statement template's merge fields, in the client's date format", async () => {
    const { t, sent } = await setupWithEmail();
    await t.request("PUT", "/api/settings/emails", {
      templates: { statement: { subject: "Statement for {{client_name}}" } },
    });
    expect((await t.request("GET", "/api/emails/templates")).json.data).toMatchObject({
      statementSubject: "Statement for {{client_name}}",
      statementMessage: "",
    });
    const res = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      subject: "Statement for {{client_name}}",
      body: "Hi {{client_first_name}}, here is {{start_date}} to {{end_date}}.",
      attachPdf: false,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe("Statement for Client Co");
    expect(sent[0].text).toBe("Hi Jane, here is 01/01/2026 to 06/30/2026.");
    // The business's chosen Date Format wins over the locale's (#586).
    await t.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" });
    await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      subject: "Statement for {{client_name}}",
      body: "Hi {{client_first_name}}, here is {{start_date}} to {{end_date}}.",
      attachPdf: false,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(sent.at(-1)!.text).toBe("Hi Jane, here is 01/01/2026 to 30/06/2026.");
  });
});
