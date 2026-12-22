/**
 * Regression tests for record-scope consistency across primary client contacts,
 * document-number email lookups, secondary references in actions/writes,
 * recurring expenses, whitespace-padded IDs, timer client scoping, alias keys,
 * and wrapped resource payloads.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { configureEmailBinding } from "../services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner: string;
const cookies = {
  admin: "",
  adminExclude: "",
  manager: "",
  employee: "",
};
const teamIds: Record<string, string> = {};

let acme: string;
let globex: string;
let initech: string;
let acmeInvoice: string;
let acmeInvoiceNumber: string;
let globexInvoice: string;
let globexInvoiceNumber: string;
let globexEstimate: string;
let globexEstimateNumber: string;
let acmeProject: string;
let globexProject: string;
let acmeExpense: string;
let globexExpense: string;
let globexPayment: string;
let acmePayment: string;
let ownerUserId: string;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function as(who: "owner" | keyof typeof cookies) {
  t.setCookie(who === "owner" ? owner : cookies[who]);
  return t;
}

async function invite(role: string, email: string) {
  t.setCookie(owner);
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  teamIds[role] = res.json.data.sourceId;
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  return t.getCookie();
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  ownerUserId = (await t.request("GET", "/api/auth/session")).json.user.sourceId as string;

  const createClient = async (organization: string, firstName: string, email: string) =>
    (
      await t.request("POST", "/api/resources/clients", {
        organization,
        firstName,
        email,
      })
    ).json.data.sourceId as string;

  acme = await createClient("Acme Inc.", "Alice", "alice@example.com");
  globex = await createClient("Globex Ltd.", "Bob", "bob@example.com");
  initech = await createClient("Initech Corp.", "Carol", "carol@example.com");

  const makeSentInvoice = async (clientSourceId: string, unitCost: number) => {
    const res = await t.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: [{ name: "Consulting", qty: 1, unitCost }],
    });
    expect(res.status).toBe(201);
    const id = res.json.data.sourceId as string;
    const num = res.json.data.invoiceNumber as string;
    expect(
      (await t.request("POST", `/api/resources/invoices/${id}/actions/mark_sent`, {})).status,
    ).toBe(200);
    return { id, num };
  };

  ({ id: acmeInvoice, num: acmeInvoiceNumber } = await makeSentInvoice(acme, 200));
  ({ id: globexInvoice, num: globexInvoiceNumber } = await makeSentInvoice(globex, 900));

  const estRes = await t.request("POST", "/api/resources/estimates", {
    clientSourceId: globex,
    lines: [{ name: "Proposal", qty: 1, unitCost: 300 }],
  });
  expect(estRes.status).toBe(201);
  globexEstimate = estRes.json.data.sourceId;
  globexEstimateNumber = estRes.json.data.estimateNumber;

  acmeProject = (
    await t.request("POST", "/api/resources/projects", {
      title: "Acme Portal",
      clientSourceId: acme,
    })
  ).json.data.sourceId;
  globexProject = (
    await t.request("POST", "/api/resources/projects", {
      title: "Globex Platform",
      clientSourceId: globex,
    })
  ).json.data.sourceId;

  acmeExpense = (
    await t.request("POST", "/api/resources/expenses", {
      vendor: "Acme Supplies",
      amount: 30,
      clientSourceId: acme,
      billable: true,
    })
  ).json.data.sourceId;
  globexExpense = (
    await t.request("POST", "/api/resources/expenses", {
      vendor: "Globex Travel",
      amount: 45,
      clientSourceId: globex,
      billable: true,
    })
  ).json.data.sourceId;

  acmePayment = (
    await t.request("POST", "/api/resources/payments", {
      invoiceSourceId: acmeInvoice,
      amount: 50,
    })
  ).json.data.sourceId;
  globexPayment = (
    await t.request("POST", "/api/resources/payments", {
      invoiceSourceId: globexInvoice,
      amount: 125,
    })
  ).json.data.sourceId;

  cookies.admin = await invite("admin", "admin-scope@example.com");
  cookies.adminExclude = await invite("admin", "admin-exclude@example.com");
  t.setCookie(owner);
  const members = (await t.request("GET", "/api/team-members")).json.data as Array<{
    sourceId: string;
    email: string;
  }>;
  teamIds.admin = members.find((m) => m.email === "admin-scope@example.com")!.sourceId;
  teamIds.adminExclude = members.find((m) => m.email === "admin-exclude@example.com")!.sourceId;
  cookies.manager = await invite("manager", "manager-scope@example.com");
  cookies.employee = await invite("employee", "employee-scope@example.com");

  // admin sees only Acme; adminExclude & manager see all except Globex; employee has Initech picked.
  t.setCookie(owner);
  for (const [role, clientAccess] of [
    ["admin", { mode: "specific", clientIds: [acme] }],
    ["adminExclude", { mode: "all", clientIds: [globex] }],
    ["manager", { mode: "all", clientIds: [globex] }],
    ["employee", { mode: "specific", clientIds: [initech] }],
  ] as const) {
    expect(
      (await t.request("PUT", `/api/team-members/${teamIds[role]}`, { clientAccess })).status,
    ).toBe(200);
  }
});

afterAll(() => {
  configureEmailBinding(null);
  t?.close();
});

describe("clientContacts primary contact scoping", () => {
  const primaryRow = (clientId: string) =>
    t.sqlite
      .prepare(
        "SELECT first_name, email FROM client_contacts WHERE client_source_id = ? AND source_id = 'primary'",
      )
      .get(clientId) as { first_name: string | null; email: string | null } | undefined;

  it("refuses ambiguous primary contact requests without clientSourceId and scopes writes to one row", async () => {
    expect(primaryRow(acme)?.email).toBe("alice@example.com");
    expect(primaryRow(globex)?.email).toBe("bob@example.com");

    // Unscoped /primary requests are rejected so no cross-client read, update, or delete occurs.
    for (const who of ["owner", "admin", "adminExclude"] as const) {
      expect((await as(who).request("GET", "/api/resources/clientContacts/primary")).status).toBe(
        404,
      );
      expect(
        (
          await as(who).request("PUT", "/api/resources/clientContacts/primary", {
            email: "changed-all@example.com",
          })
        ).status,
      ).toBe(404);
      expect(
        (await as(who).request("DELETE", "/api/resources/clientContacts/primary")).status,
      ).toBe(404);
    }
    expect(primaryRow(acme)?.email).toBe("alice@example.com");
    expect(primaryRow(globex)?.email).toBe("bob@example.com");

    // Hidden client primary contact is refused for both specific and exclude-list members.
    for (const who of ["admin", "adminExclude"] as const) {
      expect(
        (
          await as(who).request(
            "GET",
            `/api/resources/clientContacts/primary?clientSourceId=${encodeURIComponent(globex)}`,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await as(who).request("PUT", "/api/resources/clientContacts/primary", {
            clientSourceId: globex,
            email: "other@example.com",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await as(who).request(
            "DELETE",
            `/api/resources/clientContacts/primary?clientSourceId=${encodeURIComponent(globex)}`,
          )
        ).status,
      ).toBe(404);
    }
    expect(primaryRow(globex)?.email).toBe("bob@example.com");

    // Updating a visible client's primary contact updates ONLY that client's row.
    const updated = await as("admin").request("PUT", "/api/resources/clientContacts/primary", {
      clientSourceId: acme,
      email: "alice-updated@example.com",
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data).toMatchObject({
      clientSourceId: acme,
      sourceId: "primary",
      email: "alice-updated@example.com",
    });
    expect(primaryRow(acme)?.email).toBe("alice-updated@example.com");
    expect(primaryRow(globex)?.email).toBe("bob@example.com");

    // Deleting a visible client's primary contact removes ONLY that single row.
    const removed = await as("adminExclude").request(
      "DELETE",
      `/api/resources/clientContacts/primary?clientSourceId=${encodeURIComponent(acme)}`,
    );
    expect(removed.status).toBe(200);
    expect(primaryRow(acme)).toBeUndefined();
    expect(primaryRow(globex)?.email).toBe("bob@example.com");
  });
});

describe("POST /api/emails/send document number resolution", () => {
  it("resolves invoice and estimate numbers before scope checks and uses canonical sourceIds", async () => {
    const delivered: Array<{ to: string[]; subject: string; attachments?: unknown[] }> = [];
    configureEmailBinding({
      async send(message) {
        delivered.push({
          to: message.to,
          subject: message.subject,
          attachments: message.attachments,
        });
        return { messageId: `msg-${delivered.length}` };
      },
    });
    expect(
      (
        await as("owner").request("PUT", "/api/settings/emails", {
          provider: "cloudflare",
          smtpFrom: "billing@example.com",
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(200);

    // Hidden invoice and estimate passed by document number must answer 404 without sending.
    for (const who of ["admin", "manager"] as const) {
      const invRes = await as(who).request("POST", "/api/emails/send", {
        toEmail: "recipient@example.com",
        entityType: "invoice",
        entitySourceId: globexInvoiceNumber,
        attachPdf: true,
      });
      expect(invRes.status, `${who} invoice by number`).toBe(404);

      const estRes = await as(who).request("POST", "/api/emails/send", {
        toEmail: "recipient@example.com",
        entityType: "estimate",
        entitySourceId: globexEstimateNumber,
        attachPdf: true,
      });
      expect(estRes.status, `${who} estimate by number`).toBe(404);
    }
    expect(delivered).toHaveLength(0);

    // Visible invoice sent by number succeeds and records the canonical invoice sourceId.
    const visibleRes = await as("admin").request("POST", "/api/emails/send", {
      toEmail: "alice@example.com",
      entityType: "invoice",
      entitySourceId: acmeInvoiceNumber,
      attachPdf: true,
    });
    expect(visibleRes.status, JSON.stringify(visibleRes.json)).toBe(200);
    expect(visibleRes.json.data.entitySourceId).toBe(acmeInvoice);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].attachments).toHaveLength(1);
  });
});

describe("secondary records named in request bodies", () => {
  it("enforces scope and same-client matching on apply_credit for both invoices and creditNotes", async () => {
    const acmeCredit = (
      await as("owner").request("POST", "/api/resources/creditNotes", {
        clientSourceId: acme,
        amount: 40,
      })
    ).json.data.sourceId as string;
    const globexCredit = (
      await as("owner").request("POST", "/api/resources/creditNotes", {
        clientSourceId: globex,
        amount: 40,
      })
    ).json.data.sourceId as string;
    const unattachedCredit = (
      await as("owner").request("POST", "/api/resources/creditNotes", {
        amount: 25,
      })
    ).json.data.sourceId as string;
    const unattachedInvoice = (
      await as("owner").request("POST", "/api/resources/invoices", {
        lines: [{ name: "General", qty: 1, unitCost: 80 }],
      })
    ).json.data.sourceId as string;
    expect(
      (
        await as("owner").request(
          "POST",
          `/api/resources/invoices/${unattachedInvoice}/actions/mark_sent`,
          {},
        )
      ).status,
    ).toBe(200);

    // 3.1 creditNotes/:id/actions/apply_credit targeting a hidden invoice
    for (const who of ["admin", "manager"] as const) {
      expect(
        (
          await as(who).request(
            "POST",
            `/api/resources/creditNotes/${acmeCredit}/actions/apply_credit`,
            {
              invoiceSourceId: globexInvoice,
            },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await as(who).request(
            "POST",
            `/api/resources/creditNotes/${unattachedCredit}/actions/apply_credit`,
            { invoiceSourceId: globexInvoice },
          )
        ).status,
      ).toBe(404);
    }

    // 3.2 invoices/:id/actions/apply_credit targeting a hidden credit note
    for (const who of ["admin", "manager"] as const) {
      expect(
        (
          await as(who).request(
            "POST",
            `/api/resources/invoices/${acmeInvoice}/actions/apply_credit`,
            {
              creditNoteSourceId: globexCredit,
            },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await as(who).request(
            "POST",
            `/api/resources/invoices/${unattachedInvoice}/actions/apply_credit`,
            { creditNoteSourceId: globexCredit },
          )
        ).status,
      ).toBe(404);
    }

    // Cross-client application is refused even for owner when either record has no client.
    expect(
      (
        await as("owner").request(
          "POST",
          `/api/resources/creditNotes/${unattachedCredit}/actions/apply_credit`,
          { invoiceSourceId: acmeInvoice },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await as("owner").request(
          "POST",
          `/api/resources/creditNotes/${acmeCredit}/actions/apply_credit`,
          { invoiceSourceId: unattachedInvoice },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await as("owner").request(
          "POST",
          `/api/resources/invoices/${unattachedInvoice}/actions/apply_credit`,
          { creditNoteSourceId: acmeCredit },
        )
      ).status,
    ).toBe(409);

    // Same-client credit application still works cleanly.
    const ok = await as("admin").request(
      "POST",
      `/api/resources/creditNotes/${acmeCredit}/actions/apply_credit`,
      { invoiceSourceId: acmeInvoice, amount: 10 },
    );
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
  });

  it("scopes projectSourceIds and unfiltered generate_invoice queries on timeEntries/all", async () => {
    const globexTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: globex,
        projectSourceId: globexProject,
        duration: 3600,
        billable: true,
      })
    ).json.data.sourceId as string;

    // 3.3a: projectSourceIds naming a hidden project must be rejected with 404.
    for (const who of ["admin", "manager"] as const) {
      expect(
        (
          await as(who).request("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
            projectSourceIds: [globexProject],
            rate: 100,
            preview: true,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await as(who).request("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
            projectSourceIds: [` ${globexProject} `],
            rate: 100,
          })
        ).status,
      ).toBe(404);
    }

    // 3.3b: unfiltered generate_invoice (preview and create) never includes hidden clients' time.
    for (const who of ["admin", "manager"] as const) {
      const preview = await as(who).request(
        "POST",
        "/api/resources/timeEntries/all/actions/generate_invoice",
        { rate: 100, preview: true },
      );
      expect(JSON.stringify(preview.json)).not.toContain(globexTe);
      expect(JSON.stringify(preview.json)).not.toContain(globex);
    }

    // With visible Acme time present alongside hidden Globex time, admin sees/bills only Acme.
    const acmeTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: acme,
        projectSourceId: acmeProject,
        duration: 3600,
        billable: true,
      })
    ).json.data.sourceId as string;

    const acmePreview = await as("admin").request(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { rate: 100, preview: true },
    );
    expect(acmePreview.status).toBe(200);
    expect(acmePreview.json.preview.clientSourceId).toBe(acme);
    const previewEntryIds = (
      acmePreview.json.preview.lines as Array<{ modernTimeEntries: string[] }>
    ).flatMap((l) => l.modernTimeEntries);
    expect(previewEntryIds).toEqual([acmeTe]);
    expect(previewEntryIds).not.toContain(globexTe);

    // Clean up unbilled time entries so later tests stay isolated.
    expect(
      (await as("owner").request("DELETE", `/api/resources/timeEntries/${acmeTe}`)).status,
    ).toBe(200);
    expect(
      (await as("owner").request("DELETE", `/api/resources/timeEntries/${globexTe}`)).status,
    ).toBe(200);
  });

  it("checks modernTimeEntries and expenseSourceId on invoice create and update lines", async () => {
    const globexTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: globex,
        projectSourceId: globexProject,
        duration: 1800,
        billable: true,
      })
    ).json.data.sourceId as string;
    const acmeTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: acme,
        projectSourceId: acmeProject,
        duration: 1800,
        billable: true,
      })
    ).json.data.sourceId as string;

    // 3.4: Hidden time entries in modernTimeEntries / modern_time_entries / modernTimeEntriesJson
    for (const who of ["admin", "manager"] as const) {
      for (const line of [
        { name: "Work", qty: 1, unitCost: 50, modernTimeEntries: [globexTe] },
        { name: "Work", qty: 1, unitCost: 50, modern_time_entries: [globexTe] },
        { name: "Work", qty: 1, unitCost: 50, modernTimeEntriesJson: [{ id: globexTe }] },
      ]) {
        const created = await as(who).request("POST", "/api/resources/invoices", {
          clientSourceId: acme,
          lines: [line],
        });
        expect(created.status).toBe(404);
      }
      const updated = await as(who).request("PUT", `/api/resources/invoices/${acmeInvoice}`, {
        lines: [{ name: "Work", qty: 1, unitCost: 50, modernTimeEntries: [globexTe] }],
      });
      expect(updated.status).toBe(404);
    }

    // Missing time entry id returns 404 for scoped members as well.
    expect(
      (
        await as("admin").request("POST", "/api/resources/invoices", {
          clientSourceId: acme,
          lines: [{ name: "Work", qty: 1, unitCost: 50, modernTimeEntries: ["no-such-te"] }],
        })
      ).status,
    ).toBe(404);

    // Globex time entry was never billed.
    expect(
      (await as("owner").request("GET", `/api/resources/timeEntries/${globexTe}`)).json.data.billed,
    ).toBe(false);

    // Visible time entry can still be billed via modernTimeEntries.
    const billedVisible = await as("admin").request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Acme work", qty: 1, unitCost: 50, modernTimeEntries: [acmeTe] }],
    });
    expect(billedVisible.status).toBe(201);
    expect(
      (await as("owner").request("GET", `/api/resources/timeEntries/${acmeTe}`)).json.data.billed,
    ).toBe(true);

    // 3.5: Hidden expense on invoice lines (with clientSourceId, without clientSourceId, and snake_case/expenseid)
    for (const who of ["admin", "manager"] as const) {
      for (const payload of [
        {
          clientSourceId: acme,
          lines: [{ name: "Rebill", qty: 1, unitCost: 45, expenseSourceId: globexExpense }],
        },
        {
          lines: [{ name: "Rebill", qty: 1, unitCost: 45, expenseSourceId: globexExpense }],
        },
        {
          lines: [{ name: "Rebill", qty: 1, unitCost: 45, expense_source_id: globexExpense }],
        },
        {
          lines: [{ name: "Rebill", qty: 1, unitCost: 45, expenseid: globexExpense }],
        },
      ]) {
        const res = await as(who).request("POST", "/api/resources/invoices", payload);
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.json)).not.toContain("Globex Travel");
      }
      const putRes = await as(who).request("PUT", `/api/resources/invoices/${acmeInvoice}`, {
        lines: [{ name: "Rebill", qty: 1, unitCost: 45, expenseSourceId: globexExpense }],
      });
      expect(putRes.status).toBe(404);
      expect(JSON.stringify(putRes.json)).not.toContain("Globex Travel");
    }

    // Hidden expense remains unbilled; visible expense can be billed.
    expect(
      (await as("owner").request("GET", `/api/resources/expenses/${globexExpense}`)).json.data
        .invoiceSourceId,
    ).toBeNull();
    const billedExp = await as("admin").request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Acme Supplies", qty: 1, unitCost: 30, expenseSourceId: acmeExpense }],
    });
    expect(billedExp.status).toBe(201);
  });

  it("checks resumeEntryId on PUT /api/timer and re-verifies it on stop_timer", async () => {
    const globexTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: globex,
        duration: 600,
        note: "Globex private note",
      })
    ).json.data.sourceId as string;
    const ownerTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        duration: 600,
        note: "Owner private note",
      })
    ).json.data.sourceId as string;

    // 3.6a: PUT /api/timer rejects hidden resumeEntryId for limited admin/manager and teammate's entry for employee.
    for (const who of ["admin", "manager"] as const) {
      expect(
        (
          await as(who).request("PUT", "/api/timer", {
            running: true,
            elapsedSec: 600,
            startedAtMs: Date.now() - 5000,
            resumeEntryId: globexTe,
          })
        ).status,
      ).toBe(404);
    }
    expect(
      (
        await as("employee").request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 600,
          startedAtMs: Date.now() - 5000,
          resumeEntryId: ownerTe,
        })
      ).status,
    ).toBe(404);

    // 3.6b: stop_timer re-verifies resumeEntryId when Client Access is narrowed after timer start.
    const initechTe = (
      await as("owner").request("POST", "/api/resources/timeEntries", {
        clientSourceId: initech,
        duration: 600,
        note: "Initech entry",
      })
    ).json.data.sourceId as string;

    expect(
      (
        await as("manager").request("PUT", "/api/timer", {
          running: false,
          elapsedSec: 900,
          startedAtMs: null,
          resumeEntryId: initechTe,
        })
      ).status,
    ).toBe(200);

    // Narrow manager's Client Access to exclude Initech too before stop_timer runs.
    expect(
      (
        await as("owner").request("PUT", `/api/team-members/${teamIds.manager}`, {
          clientAccess: { mode: "all", clientIds: [globex, initech] },
        })
      ).status,
    ).toBe(200);

    const stopped = await as("manager").request(
      "POST",
      "/api/resources/timeEntries/new/actions/stop_timer",
      { duration: 300 },
    );
    expect(stopped.status).toBe(404);
    expect(JSON.stringify(stopped.json)).not.toContain("Initech entry");
    expect(
      (await as("owner").request("GET", `/api/resources/timeEntries/${initechTe}`)).json.data
        .duration,
    ).toBe(600);

    // Restore manager's Client Access and clear their timer.
    expect((await as("manager").request("DELETE", "/api/timer")).status).toBe(200);
    expect(
      (
        await as("owner").request("PUT", `/api/team-members/${teamIds.manager}`, {
          clientAccess: { mode: "all", clientIds: [globex] },
        })
      ).status,
    ).toBe(200);
  });

  it("checks target record visibility in bank transaction matching and candidates", async () => {
    const conn = (
      await as("owner").request("POST", "/api/resources/bankConnections", {
        institutionName: "Example Bank",
        accountName: "Checking",
        currencyCode: "USD",
      })
    ).json.data.sourceId as string;
    const txInMismatch = (
      await as("owner").request("POST", "/api/resources/bankTransactions", {
        bankConnectionSourceId: conn,
        date: "2026-06-01",
        merchant: "Deposit",
        amount: -10,
      })
    ).json.data.sourceId as string;
    const txInMatch = (
      await as("owner").request("POST", "/api/resources/bankTransactions", {
        bankConnectionSourceId: conn,
        date: "2026-06-01",
        merchant: "Exact Deposit",
        amount: -125,
      })
    ).json.data.sourceId as string;
    const txInVisible = (
      await as("owner").request("POST", "/api/resources/bankTransactions", {
        bankConnectionSourceId: conn,
        date: "2026-06-01",
        merchant: "Acme Deposit",
        amount: -50,
      })
    ).json.data.sourceId as string;
    const txOut = (
      await as("owner").request("POST", "/api/resources/bankTransactions", {
        bankConnectionSourceId: conn,
        date: "2026-06-01",
        merchant: "Card Charge",
        amount: 45,
      })
    ).json.data.sourceId as string;

    const globexOtherIncome = (
      await as("owner").request("POST", "/api/resources/otherIncome", {
        clientSourceId: globex,
        sourceName: "Globex Royalties",
        amount: 125,
        date: "2026-06-01",
      })
    ).json.data.sourceId as string;

    const globexCredit = (
      await as("owner").request("POST", "/api/resources/creditNotes", {
        clientSourceId: globex,
        amount: 45,
        date: "2026-06-01",
      })
    ).json.data.sourceId as string;
    const refundRes = await as("owner").request(
      "POST",
      `/api/resources/creditNotes/${globexCredit}/actions/refund_credit`,
      { amount: 45, date: "2026-06-01" },
    );
    expect(refundRes.status, JSON.stringify(refundRes.json)).toBe(200);
    const refundId = `${globexCredit}:${refundRes.json.refund.id}`;

    // Hidden targets answer 404 before amount mismatch checks or match label formatting.
    for (const who of ["admin", "adminExclude"] as const) {
      for (const [txId, payload] of [
        [txInMismatch, { type: "payment", sourceId: globexPayment }],
        [txInMatch, { type: "payment", sourceId: globexPayment }],
        [txInMatch, { type: "other_income", sourceId: globexOtherIncome }],
        [txOut, { type: "expense", sourceId: globexExpense }],
        [txOut, { type: "credit_refund", sourceId: refundId }],
      ] as const) {
        const res = await as(who).request(
          "POST",
          `/api/banking/transactions/${txId}/match`,
          payload,
        );
        expect(res.status, `${who} ${payload.type}`).toBe(404);
        expect(JSON.stringify(res.json)).not.toContain("125");
        expect(JSON.stringify(res.json)).not.toContain("Globex");
      }

      const severalRes = await as(who).request(
        "POST",
        `/api/banking/transactions/${txInMatch}/match-several`,
        {
          records: [
            { type: "payment", sourceId: acmePayment },
            { type: "payment", sourceId: globexPayment },
          ],
        },
      );
      expect(severalRes.status).toBe(404);

      const candidates = await as(who).request(
        "GET",
        `/api/banking/transactions/${txInMatch}/match`,
      );
      expect(candidates.status).toBe(200);
      expect(JSON.stringify(candidates.json.candidates)).not.toContain(globexPayment);
      expect(JSON.stringify(candidates.json.candidates)).not.toContain("Globex");
    }

    // Matching a visible Acme payment still succeeds.
    const okMatch = await as("admin").request(
      "POST",
      `/api/banking/transactions/${txInVisible}/match`,
      { type: "payment", sourceId: acmePayment },
    );
    expect(okMatch.status).toBe(200);
  });
});

describe("recurring expenses Client Access", () => {
  it("filters list and restricts get, update, pause/resume, and delete by client and project", async () => {
    const createRecurring = async (template: Record<string, unknown>) => {
      const res = await as("owner").request("POST", "/api/expenses/recurring", {
        frequency: "m",
        nextDate: "2031-02-01",
        template: { vendor: "Recurring Vendor", amount: 25, ...template },
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };

    const acmeRec = await createRecurring({ vendor: "Acme Hosting", clientSourceId: acme });
    const globexRec = await createRecurring({ vendor: "Globex Hosting", clientSourceId: globex });
    const globexProjRec = await createRecurring({
      vendor: "Globex Project Hosting",
      projectSourceId: globexProject,
    });
    const generalRec = await createRecurring({ vendor: "General Hosting" });

    for (const who of ["admin", "adminExclude"] as const) {
      const list = (await as(who).request("GET", "/api/expenses/recurring")).json.data as Array<{
        sourceId: string;
      }>;
      const listIds = list.map((r) => r.sourceId);
      expect(listIds).toContain(acmeRec);
      expect(listIds).toContain(generalRec);
      expect(listIds).not.toContain(globexRec);
      expect(listIds).not.toContain(globexProjRec);

      for (const hiddenId of [globexRec, globexProjRec]) {
        expect((await as(who).request("GET", `/api/expenses/recurring/${hiddenId}`)).status).toBe(
          404,
        );
        expect(
          (
            await as(who).request("PUT", `/api/expenses/recurring/${hiddenId}`, {
              status: "paused",
            })
          ).status,
        ).toBe(404);
        expect(
          (await as(who).request("DELETE", `/api/expenses/recurring/${hiddenId}`)).status,
        ).toBe(404);
      }
    }

    // Visible recurring expense can still be read, paused, resumed, and deleted.
    expect((await as("admin").request("GET", `/api/expenses/recurring/${acmeRec}`)).status).toBe(
      200,
    );
    expect(
      (await as("admin").request("PUT", `/api/expenses/recurring/${acmeRec}`, { status: "paused" }))
        .status,
    ).toBe(200);
    expect(
      (await as("admin").request("PUT", `/api/expenses/recurring/${acmeRec}`, { status: "active" }))
        .status,
    ).toBe(200);
    expect((await as("admin").request("DELETE", `/api/expenses/recurring/${acmeRec}`)).status).toBe(
      200,
    );

    // Owner still sees both Globex templates intact.
    expect((await as("owner").request("GET", `/api/expenses/recurring/${globexRec}`)).status).toBe(
      200,
    );
    expect(
      (await as("owner").request("GET", `/api/expenses/recurring/${globexProjRec}`)).status,
    ).toBe(200);
  });
});

describe("IDs with leading and trailing whitespace", () => {
  it("trims receiptFileSourceId before file access checks and rejects missing files", async () => {
    const upload = (who: "owner" | "employee") =>
      opCaller(as(who))("POST", "/api/files/upload", "files.upload", {
        filename: "receipt.png",
        bytes: PNG,
        entityType: "expense",
        entitySourceId: null,
        relation: "attachment",
      });

    const ownerFile = (await upload("owner")).json.data.sourceId as string;
    const employeeFile = (await upload("employee")).json.data.sourceId as string;

    // Padded owner file id is refused on POST /api/resources/expenses.
    expect(
      (
        await as("employee").request("POST", "/api/resources/expenses", {
          vendor: "Lunch",
          amount: 12,
          receiptFileSourceId: ` ${ownerFile} `,
        })
      ).status,
    ).toBe(404);

    // Nonexistent padded file id is also refused with 404.
    expect(
      (
        await as("employee").request("POST", "/api/resources/expenses", {
          vendor: "Lunch",
          amount: 12,
          receiptFileSourceId: " missing-file-900 ",
        })
      ).status,
    ).toBe(404);

    // Employee's own padded file id works on create, and swapping to padded owner file fails on update.
    const ownExp = await as("employee").request("POST", "/api/resources/expenses", {
      vendor: "Lunch",
      amount: 12,
      receiptFileSourceId: ` ${employeeFile} `,
    });
    expect(ownExp.status).toBe(201);
    const ownExpId = ownExp.json.data.sourceId as string;
    expect(
      (
        await as("employee").request("PUT", `/api/resources/expenses/${ownExpId}`, {
          receiptFileSourceId: ` ${ownerFile} `,
        })
      ).status,
    ).toBe(404);
  });

  it("trims clientSourceId in canSeeClient and agreements for exclude-list and specific modes", async () => {
    const acmeAgreement = (
      await as("owner").request("POST", "/api/agreements", {
        title: "Acme Agreement",
        bodyHtml: "<p>Terms</p>",
        clientSourceId: acme,
      })
    ).json.data.sourceId as string;

    for (const who of ["admin", "manager"] as const) {
      const created = await as(who).request("POST", "/api/agreements", {
        title: "Padded Client Test",
        bodyHtml: "<p>{{client.name}} {{client.email}}</p>",
        clientSourceId: ` ${globex} `,
      });
      expect(created.status, `${who} create`).toBe(404);
      expect(JSON.stringify(created.json)).not.toContain("Globex");
      expect(JSON.stringify(created.json)).not.toContain("bob@example.com");

      const updated = await as(who).request("PUT", `/api/agreements/${acmeAgreement}`, {
        clientSourceId: ` ${globex} `,
      });
      expect(updated.status, `${who} update`).toBe(404);

      const signers = await as(who).request(
        "GET",
        `/api/agreements/signers?clientSourceId=${encodeURIComponent(` ${globex} `)}`,
      );
      expect(signers.status, `${who} signers`).toBe(404);
    }

    // Padded visible client still works.
    const visibleCreated = await as("manager").request("POST", "/api/agreements", {
      title: "Acme Padded",
      bodyHtml: "<p>{{client.name}}</p>",
      clientSourceId: ` ${acme} `,
    });
    expect(visibleCreated.status).toBe(201);
  });
});

describe("timer clientSourceId scoping", () => {
  it("prevents employees from saving timers on unrelated clients or widening related clients", async () => {
    expect((await as("employee").request("GET", `/api/resources/clients/${globex}`)).status).toBe(
      404,
    );
    expect((await as("employee").request("GET", `/api/resources/clients/${acme}`)).status).toBe(
      404,
    );

    for (const clientId of [globex, acme]) {
      expect(
        (
          await as("employee").request("PUT", "/api/timer", {
            running: true,
            elapsedSec: 5,
            startedAtMs: Date.now() - 1000,
            clientSourceId: clientId,
          })
        ).status,
      ).toBe(404);
      expect(
        (await as("employee").request("GET", `/api/resources/clients/${clientId}`)).status,
      ).toBe(404);
    }

    // Employee can save a timer for a client they can see (Initech).
    expect(
      (
        await as("employee").request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 5,
          startedAtMs: Date.now() - 1000,
          clientSourceId: initech,
        })
      ).status,
    ).toBe(200);
    expect((await as("employee").request("DELETE", "/api/timer")).status).toBe(200);
  });
});

describe("alias key null-shadowing checks", () => {
  it("checks fallback alias keys when primary keys are null", async () => {
    // Employee: projectSourceId: null must not mask project_id pointing to an unassigned project.
    expect(
      (
        await as("employee").request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: null,
          project_id: acmeProject,
        })
      ).status,
    ).toBe(403);

    // Employee: identitySourceId: null must not mask identity_id pointing to another member.
    expect(
      (
        await as("employee").request("POST", "/api/resources/timeEntries", {
          duration: 60,
          identitySourceId: null,
          identity_id: ownerUserId,
        })
      ).status,
    ).toBe(403);

    // Manager: clientSourceId: null must not mask client_id or clientid pointing to a hidden client.
    expect(
      (
        await as("manager").request("POST", "/api/resources/invoices", {
          clientSourceId: null,
          client_id: globex,
          lines: [{ name: "Work", qty: 1, unitCost: 10 }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("manager").request("POST", "/api/resources/expenses", {
          clientSourceId: null,
          clientid: globex,
          vendor: "Travel",
          amount: 10,
        })
      ).status,
    ).toBe(404);
  });
});

describe("wrapped resource payloads with inner object fields", () => {
  it("preserves bill.tax on wrapped and unwrapped bill writes while still unwrapping tax resources", async () => {
    const vendor = (
      await as("owner").request("POST", "/api/resources/billVendors", {
        name: "Paper Co.",
      })
    ).json.data.sourceId as string;

    const wrappedCreate = await as("owner").request("POST", "/api/resources/bills", {
      bill: {
        vendorSourceId: vendor,
        amount: 100,
        tax: { amount: "5" },
      },
    });
    expect(wrappedCreate.status, JSON.stringify(wrappedCreate.json)).toBe(201);
    expect(wrappedCreate.json.data.amount).toBe("100.00");
    expect(wrappedCreate.json.data.rawJson.lines[0]).toMatchObject({
      amount: { amount: "95.00" },
      tax_amount1: { amount: "5.00" },
    });

    const billId = wrappedCreate.json.data.sourceId as string;
    const wrappedUpdate = await as("owner").request("PUT", `/api/resources/bills/${billId}`, {
      bill: {
        amount: 120,
        tax: { amount: "10" },
      },
    });
    expect(wrappedUpdate.status, JSON.stringify(wrappedUpdate.json)).toBe(200);
    expect(wrappedUpdate.json.data.amount).toBe("120.00");
    expect(wrappedUpdate.json.data.rawJson.lines[0]).toMatchObject({
      amount: { amount: "110.00" },
      tax_amount1: { amount: "10.00" },
    });

    const unwrappedCreate = await as("owner").request("POST", "/api/resources/bills", {
      vendorSourceId: vendor,
      amount: 100,
      tax: { amount: "5" },
    });
    expect(unwrappedCreate.status, JSON.stringify(unwrappedCreate.json)).toBe(201);
    expect(unwrappedCreate.json.data.amount).toBe("100.00");
    expect(unwrappedCreate.json.data.rawJson.lines[0]).toMatchObject({
      amount: { amount: "95.00" },
      tax_amount1: { amount: "5.00" },
    });

    const wrappedTax = await as("owner").request("POST", "/api/resources/taxes", {
      tax: { name: "GST", amount: 5 },
    });
    expect(wrappedTax.status, JSON.stringify(wrappedTax.json)).toBe(201);
    expect(wrappedTax.json.data).toMatchObject({ name: "GST" });
  });
});
