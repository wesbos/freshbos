import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import type { FetchLike } from "./client";
import { COMMAND_REGISTRY } from "./commands";
import { runCli } from "./index";
import { ExitCode } from "./types";
import type { CommandDef, CommandGroup, IoStreams, OptionSpec } from "./types";

const ONLINE = ["--url", "https://books.example.com"];

let server: ReturnType<typeof createTestApp>;
let dir: string;
let requests: { method: string; url: URL }[];
let afterResponse: ((url: URL) => void | Promise<void>) | undefined;
let respond: ((url: URL) => Response) | undefined;

async function cli(...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push({ method: init?.method ?? "GET", url: new URL(url) });
    if (respond) return respond(new URL(url));
    const res = await server.app.request(url, init);
    await afterResponse?.(new URL(url));
    return res;
  };
  const io: IoStreams = {
    stdout: (chunk) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    stdinText: async () => `${TEST_OWNER.password}\n`,
    isStdoutTty: false,
  };
  const code = await runCli(argv, {
    configPath: path.join(dir, "config.json"),
    fetchImpl,
    io,
    env: {},
  });
  return { code, stdout, stderr };
}

async function ok(...argv: string[]) {
  const res = await cli(...argv);
  expect(res.code, `${argv.join(" ")}\n${res.stderr}`).toBe(ExitCode.OK);
  return res;
}

const json = async (...argv: string[]) => JSON.parse((await ok(...argv)).stdout);
const id = async (...argv: string[]) => (await ok(...argv, "-q")).stdout.trim();

async function refused(message: string | RegExp, ...argv: string[]) {
  requests = [];
  const res = await cli(...argv);
  expect(res.code, `${argv.join(" ")}\n${res.stdout}`).toBe(ExitCode.USAGE);
  expect(res.stderr).toMatch(message);
  expect(requests).toEqual([]);
}

function copyRow(
  table: string,
  sourceId: string,
  count: number,
  prefix = "copy",
  changes: Record<string, unknown> = {},
) {
  const row = server.sqlite
    .prepare(`SELECT * FROM ${table} WHERE source_id = ?`)
    .get(sourceId) as Record<string, unknown>;
  const { id: _id, ...rest } = { ...row, ...changes };
  const columns = Object.keys(rest);
  const insert = server.sqlite.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  );
  for (let i = 0; i < count; i++) {
    insert.run(...columns.map((c) => (c === "source_id" ? `${prefix}-${i}` : rest[c])));
  }
}

async function seedClient(organization: string) {
  return id("clients", "create", "--organization", organization, "--currency", "USD");
}

async function seedInvoice(client: string, amount: number) {
  const invoice = await id(
    "invoices",
    "create",
    "--client",
    client,
    "--currency",
    "USD",
    "--create-date",
    "2026-04-01",
    "--due-date",
    "2026-05-01",
    "--lines",
    JSON.stringify([{ name: "Work", qty: 1, unitCost: amount }]),
  );
  await ok("invoices", "mark-sent", invoice);
  return invoice;
}

async function seedPayment(invoice: string, amount: number) {
  return id(
    "payments",
    "create",
    "--invoice",
    invoice,
    "--amount",
    String(amount),
    "--date",
    "2026-04-15",
    "--type",
    "Cash",
    "--no-send-notification",
  );
}

async function seedExpense(vendor: string, ...more: string[]) {
  return id(
    "expenses",
    "create",
    "--vendor",
    vendor,
    "--amount",
    "12.5",
    "--date",
    "2026-04-10",
    "--currency",
    "USD",
    ...more,
  );
}

function allCommands(
  groups: readonly CommandGroup[],
  parents: readonly string[] = [],
): { words: string[]; def: CommandDef }[] {
  return groups.flatMap((group) => {
    const here = [...parents, group.name];
    return [
      ...group.commands.map((def) => ({ words: [...here, def.name], def })),
      ...allCommands(group.subgroups ?? [], here),
    ];
  });
}

beforeEach(async () => {
  server = createTestApp();
  dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-commands-"));
  requests = [];
  afterResponse = undefined;
  respond = undefined;
  await ok(
    ...ONLINE,
    "setup",
    "init",
    "-d",
    JSON.stringify({ business: TEST_BUSINESS, owner: TEST_OWNER }),
  );
  await ok(
    ...ONLINE,
    "auth",
    "login",
    "--identifier",
    TEST_OWNER.email,
    "--password-stdin",
    "--mint-token",
    "commands",
  );
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("list commands", () => {
  it("returns the same whole rows and total with --all as without it", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 100);
    await seedInvoice(client, 50);
    await seedPayment(invoice, 40);
    await ok(
      "estimates",
      "create",
      "--client",
      client,
      "--currency",
      "USD",
      "--lines",
      '[{"name":"Work","qty":1,"unitCost":5}]',
    );
    await ok("time", "create", "--client", client, "--duration", "3600");

    for (const group of ["invoices", "clients", "estimates", "payments", "time"]) {
      const page = await json(group, "list", "--limit", "500");
      const every = await json(group, "list", "--all");
      expect(page.data.total, group).toBeGreaterThan(0);
      expect(every, group).toEqual(page);
    }
    const { rows } = (await json("invoices", "list", "--all")).data;
    expect(rows.map((r: { paidAmount: string }) => r.paidAmount).sort()).toEqual(["0.00", "40.00"]);
  });

  it("returns the same rows in the same order with --all as page by page, in every view", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 100);
    const archivedInvoice = await seedInvoice(client, 50);
    const deletedInvoice = await seedInvoice(client, 25);
    const payment = await seedPayment(invoice, 40);
    const estimate = await id(
      "estimates",
      "create",
      "--client",
      client,
      "--currency",
      "USD",
      "--lines",
      '[{"name":"Work","qty":1,"unitCost":5}]',
    );
    const time = await id("time", "create", "--client", client, "--duration", "3600");
    const vendor = await id("bills", "vendors", "create", "--name", "Paper Shop");
    const bill = await id(
      "bills",
      "create",
      "--vendor",
      vendor,
      "--issue-date",
      "2026-04-01",
      "--due-date",
      "2026-05-01",
      "--currency",
      "USD",
      "--amount",
      "20",
    );
    await ok("invoices", "archive", archivedInvoice);
    await ok("invoices", "delete", deletedInvoice);
    for (const [table, record] of [
      ["clients", client],
      ["invoices", invoice],
      ["payments", payment],
      ["estimates", estimate],
      ["bills", bill],
    ] as const) {
      copyRow(table, record, 501);
      copyRow(table, record, 501, "archived", { visibility_state: 2 });
      copyRow(table, record, 501, "deleted", { visibility_state: 1 });
    }
    copyRow("time_entries", time, 300);
    for (const billedOn of [invoice, archivedInvoice, deletedInvoice]) {
      copyRow("time_entries", time, 100, `on-${billedOn}`, {
        invoice_source_id: billedOn,
        billed: 1,
      });
    }

    for (const [group, ...lists] of [
      ["invoices", [], ["--view", "archived"], ["--view", "deleted"], ["--client", client]],
      ["estimates", [], ["--view", "archived"], ["--view", "deleted"], ["--client", client]],
      ["clients", [], ["--view", "archived"], ["--view", "deleted"], ["--currency", "USD"]],
      ["payments", [], ["--view", "archived"], ["--view", "deleted"], ["--method", "Cash"]],
      ["bills", [], ["--view", "archived"], ["--view", "deleted"], ["--vendor", vendor]],
      ["time", [], ["--sort", "durationStatus"]],
    ] as [string, ...string[][]][]) {
      for (const filter of lists) {
        const list = [group, "list", ...filter, "--include-raw"];
        const first = await json(...list, "--limit", "500");
        const second = await json(...list, "--limit", "500", "--offset", "500");
        const every = await json(...list, "--all");
        expect(second.data.rows.length, list.join(" ")).toBeGreaterThan(0);
        expect(JSON.stringify(every.data.rows), list.join(" ")).toBe(
          JSON.stringify([...first.data.rows, ...second.data.rows]),
        );
      }
    }
  }, 60_000);

  it("reads a long list with --all in five requests at most", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 10);
    copyRow("invoices", invoice, 1600);
    copyRow("payments", await seedPayment(invoice, 10), 1600);
    copyRow("clients", client, 1600);
    for (const group of ["invoices", "payments", "clients"]) {
      requests = [];
      expect((await json(group, "list", "--all")).data.rows.length).toBeGreaterThan(1600);
      expect(requests.length, group).toBeLessThanOrEqual(5);
    }
  });

  it("reads again when a list changes between requests, and fails when it keeps changing", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 10);
    copyRow("invoices", invoice, 600);
    let added = 0;
    const addInvoice = (most: number) => (url: URL) => {
      if (url.pathname === "/api/resources/invoices" && added < most) {
        copyRow("invoices", invoice, 1, `late${added++}`);
      }
    };
    afterResponse = addInvoice(1);
    const { data } = await json("invoices", "list", "--all");
    expect(data.rows).toHaveLength(602);
    expect(data.total).toBe(602);

    afterResponse = addInvoice(Number.POSITIVE_INFINITY);
    const res = await cli("invoices", "list", "--all");
    expect(res.code).toBe(ExitCode.CONFLICT);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("The list changed while it was being read");
  });

  it("never mixes values from before and after an edit made while it reads", async () => {
    const client = await seedClient("Alpha Studio");
    const usd = ["--currency", "USD"];
    const lines = ["--lines", '[{"name":"Work","qty":1,"unitCost":5}]'];
    const invoice = [...usd, ...lines, "--due-date", "2099-01-01"];
    const sentInvoice = await id("invoices", "create", "--client", client, ...invoice);
    const draftInvoice = await id("invoices", "create", "--client", client, ...invoice);
    await ok("invoices", "mark-sent", sentInvoice);
    const sentEstimate = await id("estimates", "create", "--client", client, ...usd, ...lines);
    const draftEstimate = await id("estimates", "create", "--client", client, ...usd, ...lines);
    await ok("estimates", "mark-sent", sentEstimate);
    copyRow("invoices", sentInvoice, 600);
    const payment = await seedPayment(sentInvoice, 2);
    const time = await id("time", "create", "--client", client, "--duration", "3600");
    copyRow("estimates", sentEstimate, 600);
    copyRow("payments", payment, 600);
    copyRow("time_entries", time, 600);

    for (const [resource, list, change, stays] of [
      [
        "invoices",
        ["invoices", "list", "--status", "sent"],
        ["invoices", "mark-sent", draftInvoice],
        { status: "sent" },
      ],
      [
        "estimates",
        ["estimates", "list", "--status", "sent"],
        ["estimates", "mark-sent", draftEstimate],
        { status: "sent" },
      ],
      [
        "payments",
        ["payments", "list", "--sort", "amount", "--dir", "desc"],
        ["payments", "update", payment, "--amount", "3"],
        {},
      ],
      [
        "payments",
        ["payments", "list", "--client", client],
        ["payments", "update", payment, "--note", "Second try"],
        { clientSourceId: client },
      ],
      [
        "timeEntries",
        ["time", "list", "--status", "Unbilled"],
        ["time", "mark-billed", time],
        { billed: false },
      ],
    ] as const) {
      let changed = false;
      afterResponse = async (url) => {
        if (url.pathname !== `/api/resources/${resource}` || changed) return;
        changed = true;
        await ok(...change);
      };
      const read = await json(...list, "--all");
      expect(changed, list.join(" ")).toBe(true);
      expect(read, list.join(" ")).toEqual(await json(...list, "--all"));
      for (const row of read.data.rows) expect(row).toMatchObject(stays);
    }
  }, 30_000);

  it("notices a bill deleted and another added between pages", async () => {
    const vendor = await id("bills", "vendors", "create", "--name", "Paper Shop");
    const bill = await id(
      "bills",
      "create",
      "--vendor",
      vendor,
      "--issue-date",
      "2026-04-01",
      "--due-date",
      "2026-05-01",
      "--currency",
      "USD",
      "--amount",
      "20",
    );
    copyRow("bills", bill, 600);
    let swapped = false;
    afterResponse = (url) => {
      if (url.pathname !== "/api/bills/list" || swapped) return;
      swapped = true;
      const first = server.sqlite.prepare("SELECT source_id FROM bills ORDER BY id DESC").get() as {
        source_id: string;
      };
      copyRow("bills", bill, 1, "new");
      server.sqlite.prepare("DELETE FROM bills WHERE source_id = ?").run(first.source_id);
    };
    const { data } = await json("bills", "list", "--all");
    const stored = server.sqlite.prepare("SELECT source_id FROM bills").all() as {
      source_id: string;
    }[];
    expect(data.rows.map((r: { sourceId: string }) => r.sourceId).sort()).toEqual(
      stored.map((r) => r.source_id).sort(),
    );
  });

  it("returns more than 500 rows with --limit", async () => {
    copyRow("clients", await seedClient("Alpha Studio"), 600);
    const some = await ok("clients", "list", "--limit", "501");
    expect(JSON.parse(some.stdout).data.rows).toHaveLength(501);
    expect(some.stderr).toBe("Showing 501 of 601. Use --all for every row.\n");
  });

  it("reads only the pages that --limit needs, and notices a row that leaves between them", async () => {
    const invoice = await seedInvoice(await seedClient("Alpha Studio"), 10);
    copyRow("invoices", invoice, 1600);
    const every = (await json("invoices", "list", "--all")).data.rows;
    requests = [];
    const some = await ok("invoices", "list", "--limit", "1100", "--offset", "7");
    expect(JSON.parse(some.stdout).data.rows).toEqual(every.slice(7, 1107));
    expect(some.stderr).toBe("Showing rows 8-1107 of 1601. Use --all for every row.\n");
    expect(requests.map(({ url }) => url.pathname)).toEqual(Array(3).fill("/api/invoices/list"));
    expect(requests.some(({ url }) => url.searchParams.has("all"))).toBe(false);

    let swapped = false;
    afterResponse = () => {
      if (swapped) return;
      swapped = true;
      copyRow("invoices", invoice, 1, "oldest", { create_date: "2001-01-01" });
      server.sqlite.prepare("DELETE FROM invoices WHERE source_id = ?").run(every[0].sourceId);
    };
    const moved = (await json("invoices", "list", "--limit", "501")).data.rows;
    expect(moved).toEqual(every.slice(1, 502));
  });

  it("accepts any --limit on a list that has no total", async () => {
    copyRow("expenses", await seedExpense("Shop"), 34);
    for (const limit of ["999999", "1000000", "2000000"]) {
      for (const list of [
        ["expenses", "list"],
        ["resources", "list", "expenses"],
      ]) {
        const res = await ok(...list, "--limit", limit, "--offset", "1");
        expect(JSON.parse(res.stdout).data, limit).toHaveLength(34);
        expect(res.stderr).toBe("");
      }
    }
  });

  it("refuses paging flags that contradict each other", async () => {
    for (const list of [
      ["invoices", "list"],
      ["expenses", "list"],
      ["emails", "list"],
      ["resources", "list", "clients"],
    ]) {
      for (const flag of ["--page", "--offset", "--limit", "--page-size"]) {
        await refused(
          `--all returns every row, so it can't be used with ${flag}`,
          ...list,
          "--all",
          flag,
          "2",
        );
      }
    }
    await refused(
      "--page or --offset, not both",
      "invoices",
      "list",
      "--page",
      "2",
      "--offset",
      "5",
    );
    await refused(
      "--page-size or --limit, not both",
      "bills",
      "list",
      "--page-size",
      "2",
      "--limit",
      "5",
    );
  });

  it("shows 30 rows and says so on stderr when more match", async () => {
    copyRow("clients", await seedClient("Alpha Studio"), 34);
    copyRow("expenses", await seedExpense("Shop"), 34);

    const clients = await ok("clients", "list");
    expect(JSON.parse(clients.stdout).data.rows).toHaveLength(30);
    expect(clients.stderr).toBe("Showing 30 of 35. Use --all for every row.\n");

    const second = await ok("clients", "list", "--page", "2");
    expect(JSON.parse(second.stdout).data.rows).toHaveLength(5);
    expect(second.stderr).toBe("");

    for (const list of [
      ["expenses", "list"],
      ["resources", "list", "clients"],
    ]) {
      const some = await ok(...list);
      expect(JSON.parse(some.stdout).data).toHaveLength(30);
      expect(some.stderr).toBe("Showing 30 rows. More exist. Use --all for every row.\n");
      const every = await ok(...list, "--all");
      expect(JSON.parse(every.stdout).data).toHaveLength(35);
      expect(every.stderr).toBe("");
    }
  });

  it("pages the email log", async () => {
    const insert = server.sqlite.prepare(
      "INSERT INTO sent_emails (source_id, to_email, subject, body, status, sent_at, raw_json) VALUES (?, 'a@example.com', 's', 'b', 'sent', ?, '{}')",
    );
    for (let i = 0; i < 32; i++) {
      insert.run(`mail-${i}`, `2026-04-01T00:00:${String(i).padStart(2, "0")}Z`);
    }
    const first = await ok("emails", "list", "-q");
    expect(first.stdout.trim().split("\n")).toHaveLength(30);
    expect(first.stderr).toBe("Showing 30 rows. More exist. Use --all for every row.\n");
    const rest = await ok("emails", "list", "--offset", "30", "-q");
    expect(rest.stdout.trim().split("\n")).toEqual(["mail-1", "mail-0"]);
    const every = await json("emails", "list", "--all");
    expect(every.data).toHaveLength(32);
    const exact = await ok("emails", "list", "--limit", "32", "-q");
    expect(exact.stderr).toBe("");
  });

  it("reads the email log again when a row leaves between pages, and fails when rows keep leaving", async () => {
    const insert = server.sqlite.prepare(
      "INSERT INTO sent_emails (source_id, to_email, subject, body, status, sent_at, raw_json) VALUES (?, 'a@example.com', 's', 'b', 'sent', ?, '{}')",
    );
    for (let i = 0; i < 1200; i++) {
      insert.run(`mail-${i}`, new Date(Date.UTC(2026, 3, 1, 0, 0, i)).toISOString());
    }
    let next = 1199;
    const deleteNewest = (last: number) => (url: URL) => {
      if (url.pathname !== "/api/emails" || next < last) return;
      server.sqlite.prepare("DELETE FROM sent_emails WHERE source_id = ?").run(`mail-${next--}`);
    };
    afterResponse = deleteNewest(1199);
    const ids = (await ok("emails", "list", "--all", "-q")).stdout.trim().split("\n");
    expect(ids).toEqual(Array.from({ length: 1199 }, (_, i) => `mail-${1198 - i}`));

    afterResponse = deleteNewest(0);
    const res = await cli("emails", "list", "--all");
    expect(res.code).toBe(ExitCode.CONFLICT);
    expect(res.stdout).toBe("");
  });

  it("lists every file when the server hides some of them between pages", async () => {
    const stored = Array.from({ length: 10_500 }, (_, i) => ({ source_id: `file-${i}` }));
    const hidden = new Set([4999, 5000, 9998]);
    respond = (url) => {
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      const page = stored.slice(offset, offset + limit);
      return Response.json({
        data: page.filter((_, i) => !hidden.has(offset + i)),
        nextOffset: page.length === limit ? offset + limit : null,
      });
    };
    const shown = stored.filter((_, i) => !hidden.has(i)).map((file) => file.source_id);
    const every = await ok("files", "list", "--all", "-q");
    expect(every.stdout.trim().split("\n")).toEqual(shown);
    const some = await ok("files", "list", "--limit", "6000");
    const { data, nextOffset } = JSON.parse(some.stdout);
    expect(data.map((file: { sourceId: string }) => file.sourceId)).toEqual(shown.slice(0, 6000));
    expect(stored[nextOffset]!.source_id).toBe(shown[6000]);
  });

  it("matches --client and --invoice on payments exactly", async () => {
    const first = await seedClient("Alpha Studio");
    const invoices: string[] = [];
    for (let i = 0; i < 11; i++) invoices.push(await seedInvoice(first, 10));
    const second = await seedClient("Beta Studio");
    const other = await seedInvoice(second, 10);
    const paid = await seedPayment(invoices[0]!, 10);
    const paidLater = await seedPayment(invoices[10]!, 10);
    await seedPayment(other, 10);
    expect(invoices[10]).toContain(invoices[0]!);

    const byInvoice = await json("payments", "list", "--invoice", invoices[0]!);
    expect(byInvoice.data.total).toBe(1);
    expect(byInvoice.data.rows[0]).toMatchObject({ sourceId: paid, clientName: "Alpha Studio" });

    const byClient = (await ok("payments", "list", "--client", first, "-q")).stdout.trim();
    expect(byClient.split("\n").sort()).toEqual([paid, paidLater].sort());
    expect((await json("payments", "list", "--client", "Alpha")).data.rows).toEqual([]);
    expect((await json("payments", "list", "--client-or-invoice", "Alpha")).data.total).toBe(2);
  });

  it("lists the payments of a deleted client, and reads no list for an unknown one", async () => {
    const client = await seedClient("Alpha Studio");
    const paid = await seedPayment(await seedInvoice(client, 10), 10);
    const other = await seedPayment(await seedInvoice(await seedClient("Beta Studio"), 10), 10);
    copyRow("payments", other, 1100);
    const before = await json("payments", "list", "--client", client);
    server.sqlite
      .prepare("UPDATE clients SET visibility_state = 1 WHERE source_id = ?")
      .run(client);
    const after = await json("payments", "list", "--client", client);
    expect(after.data.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([paid]);
    expect(Object.keys(after.data.rows[0])).toEqual(Object.keys(before.data.rows[0]));

    for (const flag of ["--client", "--invoice"]) {
      requests = [];
      const none = await json("payments", "list", flag, "nope");
      expect(none.data).toMatchObject({ rows: [], total: 0 });
      expect(requests.filter((r) => r.url.searchParams.has("all"))).toEqual([]);
      expect(requests.length).toBeLessThanOrEqual(3);
    }
  });

  it("offers each list only the filters that work on its records", async () => {
    const client = await seedClient("Alpha Studio");
    const lines = '[{"name":"Work","qty":1,"unitCost":5}]';
    const usd = ["--currency", "USD"];
    const vendor = await id("bills", "vendors", "create", "--name", "Paper Shop");
    const bill = ["--vendor", vendor, "--issue-date", "2026-04-01", "--due-date", "2026-05-01"];
    const billId = await id("bills", "create", ...bill, ...usd, "--amount", "20");
    await ok("bills", "payments", "create", "--bill", billId, "--amount", "5", ...usd);
    await ok("banking", "connections", "create", "--institution", "Example Bank", ...usd);
    await ok("clients", "contacts", "create", "--client", client, "--first-name", "Sam");
    await ok("items", "create", "--name", "Work", ...usd, "--unit-cost", "5");
    await ok("taxes", "create", "--name", "VAT", "--rate", "20");
    await ok("projects", "create", "--title", "Website", "--client", client);
    await ok("projects", "services", "create", "--name", "Design");
    await ok("projects", "tasks", "create", "--set", "name=Draft");
    await ok("checkout-links", "create", "--set", "title=Deposit", "--set", "amount=5");
    await ok(
      "recurring",
      "create",
      "--client",
      client,
      "--frequency",
      "monthly",
      "--next-issue-date",
      "2099-01-01",
      ...usd,
      "--lines",
      lines,
    );
    await ok(
      "retainers",
      "create",
      "--client",
      client,
      "--title",
      "Support",
      "--amount",
      "9",
      ...usd,
      "--start-date",
      "2026-04-01",
    );
    const [cash, sales] = (await json("accounting", "accounts", "list", "--all")).data;
    await ok("accounting", "sub-accounts", "create", "--parent", cash.sourceId, "--name", "Petty");
    await ok(
      "accounting",
      "journal-entries",
      "create",
      "--name",
      "Opening",
      "--date",
      "2026-04-01",
      ...usd,
      "--details",
      JSON.stringify([
        { accountSourceId: cash.sourceId, debit: 5 },
        { accountSourceId: sales.sourceId, credit: 5 },
      ]),
    );

    const other: Record<string, string> = {
      status: "zz",
      client: "zz",
      invoice: "zz",
      currency: "ZZZ",
      from: "2999-01-01",
      to: "1999-01-01",
      "visibility-state": "deleted",
    };
    const column: Record<string, string> = {
      status: "status",
      client: "clientSourceId",
      currency: "currencyCode",
    };
    const match: Record<string, string> = {
      from: "1999-01-01",
      to: "2999-01-01",
      "visibility-state": "active",
    };
    const generic = allCommands(COMMAND_REGISTRY).filter(
      ({ words, def }) =>
        def.name === "list" &&
        words[0] !== "resources" &&
        def.endpoints?.[0]?.path.startsWith("/api/resources/"),
    );
    expect(generic).toHaveLength(17);
    for (const { words, def } of generic) {
      const rows = (await json(...words, "--all")).data;
      expect(rows.length, words.join(" ")).toBeGreaterThan(0);
      const filters = (def.options ?? []).filter((o) => o.name in other);
      for (const { name } of filters) {
        const label = `${words.join(" ")} --${name}`;
        const none = (await json(...words, "--all", `--${name}`, other[name]!)).data;
        expect(none, label).toEqual([]);
        if (name === "invoice" || (name === "client" && words[0] === "accounting")) continue;
        const value = match[name] ?? rows[0][column[name]!];
        const some = (await json(...words, "--all", `--${name}`, value)).data;
        expect(some, label).toContainEqual(rows[0]);
      }
    }
    await refused(
      "unknown option '--from'",
      "accounting",
      "accounts",
      "list",
      "--from",
      "2026-01-01",
    );
    await ok("resources", "list", "clients", "--entity", "1", "--project", "1");
  }, 30_000);

  it("takes a known status in any case and refuses an unknown one", async () => {
    await refused("Allowed choices are draft, sent", "estimates", "list", "--status", "draft,sent");
    await refused("Allowed choices are draft, sent", "agreements", "list", "--status", "zz");
    await ok("estimates", "create", "--client", await seedClient("Alpha Studio"));
    expect((await json("estimates", "list", "--status", "Draft")).data.total).toBe(1);
  });

  it("leaves Json columns out of lists unless they are asked for", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 10);
    expect((await ok("invoices", "list")).stdout).not.toMatch(/Json"/);
    expect((await ok("invoices", "list", "-f", "csv", "--fields", "contactsJson")).stdout).toMatch(
      /^contactsJson\n/,
    );
    expect((await json("invoices", "list", "--include-raw")).data.rows[0]).toHaveProperty(
      "contactsJson",
    );
    expect((await json("invoices", "get", invoice)).data).toHaveProperty("contactsJson");
    expect((await ok("--help")).stdout).toMatch(/--include-raw [^-]*name\s+ends\s+in\s+Json/);
  });

  it("prints expenses with camelCase keys and filled columns", async () => {
    const expense = await seedExpense("Shop");
    for (const command of ["list", "page"]) {
      const table = (await ok("expenses", command, "-f", "csv")).stdout.split("\n");
      expect(table[0]).toBe(
        "sourceId,date,vendor,categoryName,currencyCode,amount,billable,status",
      );
      expect(table[1]).toMatch(new RegExp(`^${expense},2026-04-10,Shop,[^,]*,USD,12.50,`));
      expect((await ok("expenses", command)).stdout).not.toMatch(/"[a-z]+_[a-z_]+":/);
    }
    const { data } = await json("expenses", "get", expense);
    expect(data.expense.sourceId).toBe(expense);
    expect(data.expense).toHaveProperty("accountingSystemId");
  });

  it("leaves out page extras unless --include-raw is given", async () => {
    await seedInvoice(await seedClient("Alpha Studio"), 10);
    for (const [group, command] of [
      ["invoices", "list"],
      ["estimates", "list"],
      ["clients", "list"],
      ["expenses", "page"],
    ] as const) {
      expect((await json(group, command)).data).not.toHaveProperty("recent");
      expect((await json(group, command, "--include-raw")).data).toHaveProperty("recent");
    }
    expect((await json("bills", "list")).data).not.toHaveProperty("review");
    expect((await json("bills", "list", "--include-raw")).data).toHaveProperty("review");
  });
});

describe("flag values", () => {
  it("refuses blank and impossible numbers", async () => {
    await refused("--amount", "payments", "create", "--invoice", "1", "--amount", "");
    await refused("--amount", "expenses", "update", "1", "--amount", " ");
    for (const [flag, value] of [
      ["--limit", "-5"],
      ["--limit", "1.5"],
      ["--limit", "0"],
      ["--page", "0"],
      ["--offset", "-1"],
    ] as const) {
      await refused(flag, "invoices", "list", `${flag}=${value}`);
    }
  });

  it("refuses a blank value for every flag that can't be cleared", async () => {
    const accepted: string[] = [];
    for (const { words, def } of allCommands(COMMAND_REGISTRY)) {
      const args = (def.args ?? []).map(() => "1");
      for (const option of def.options ?? []) {
        if (option.type !== "string") continue;
        const required = (def.options ?? []).flatMap((o) =>
          o.required && o !== option ? [`--${o.name}`, "1"] : [],
        );
        requests = [];
        const res = await cli(...words, ...args, ...required, `--${option.name}`, " ", "--dry-run");
        const name = `${words.join(" ")} --${option.name}`;
        if (res.code === ExitCode.USAGE && requests.length === 0) continue;
        expect(option.clearable, `${name}\n${res.stdout}${res.stderr}`).toBe(true);
        accepted.push(name);
      }
    }
    expect(accepted.length).toBeGreaterThan(50);
    expect(accepted.filter((name) => !/ (profile-)?update(-profile)? --/.test(name))).toEqual([]);
  }, 60_000);

  it("shows in the catalog which options accept a blank value", async () => {
    const shown = (await json("commands")).flatMap(
      (entry: { command: string; options: { name: string; clearable?: boolean }[] }) =>
        entry.options.flatMap((o) => (o.clearable ? [`${entry.command} --${o.name}`] : [])),
    );
    expect(shown).toContain("expenses update --project");
    expect(shown).toContain("agreements update --client");
    expect(shown.filter((name: string) => !/ (profile-)?update(-profile)? --/.test(name))).toEqual(
      [],
    );
  });

  it("refuses a date that doesn't exist, on every command", async () => {
    let checked = 0;
    for (const { words, def } of allCommands(COMMAND_REGISTRY)) {
      for (const option of def.options ?? []) {
        if (!option.description.includes("YYYY-MM-DD")) continue;
        const args = (def.args ?? []).map(() => "1");
        const required = (def.options ?? []).flatMap((o) =>
          o.required && o !== option ? [`--${o.name}`, "1"] : [],
        );
        for (const date of ["2026-02-30", "2027-02-29", "2026-13-01", "04/01/2026"]) {
          await refused("real date", ...words, ...args, ...required, `--${option.name}`, date);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
    await ok("invoices", "list", "--from", "2028-02-29");
  }, 30_000);

  it("clears a field on the server for every flag that takes a blank value", async () => {
    const client = await seedClient("Alpha Studio");
    await ok("clients", "update", client, "--email", "sam@example.com");
    const of = ["--client", client];
    const usd = ["--currency", "USD"];
    const april = ["--date", "2026-04-01"];
    const invoice = await seedInvoice(client, 10);
    const vendor = await id("bills", "vendors", "create", "--name", "Paper Shop");
    const project = await id("projects", "create", "--title", "Website", ...of);
    const category = await id("expenses", "categories", "create", "--name", "Site visits");
    const bank = await id("banking", "connections", "create", "--institution", "Example", ...usd);
    const [cash, sales] = (await json("accounting", "accounts", "list", "--all")).data;
    const details = JSON.stringify([
      { accountSourceId: cash.sourceId, debit: 5 },
      { accountSourceId: sales.sourceId, credit: 5 },
    ]);
    const lines = ["--lines", '[{"name":"Work","qty":1,"unitCost":5}]'];
    const values: Record<string, string> = {
      "projects update --client": client,
      "expenses update --client": client,
      "expenses update --project": project,
      "agreements update --client": client,
      "expenses update --category": category,
      "expenses categories update --parent-id": category,
      "time update --project": project,
      "time update --service": await id("projects", "services", "create", "--name", "Design"),
      "business update-profile --country": "ZA",
    };
    const made = async (
      group: string,
      create: string,
      ...flags: string[]
    ): Promise<[string, string, string[]]> => {
      const words = group.split(" ");
      return [`${group} update`, await id(...words, create, ...flags), [...words, "get"]];
    };
    const records: [string, string | undefined, string[]][] = [
      ["clients update", client, ["clients", "get"]],
      ["invoices update", invoice, ["invoices", "get"]],
      ["projects update", project, ["projects", "get"]],
      ["bills vendors update", vendor, ["bills", "vendors", "get"]],
      ["payments update", await seedPayment(invoice, 5), ["payments", "get"]],
      ["expenses update", await seedExpense("Shop"), ["expenses", "get"]],
      ["business update-profile", undefined, ["business", "profile"]],
      ["auth profile-update", undefined, ["auth", "session"]],
      await made("estimates", "create", ...of),
      await made("time", "create", ...of, "--duration", "60"),
      await made("items", "create", "--name", "Work"),
      await made("taxes", "create", "--name", "VAT", "--rate", "20"),
      await made("taxes payments", "create", "--tax", "VAT", "--amount", "5", ...april, ...usd),
      await made("clients contacts", "create", ...of, "--first-name", "Sam", "--last-name", "Doe"),
      await made("expenses categories", "create", "--name", "Tool hire"),
      await made("other-income", "create", "--source", "Bank", "--amount", "5", ...april, ...usd),
      await made(
        "bills",
        "create",
        "--vendor",
        vendor,
        "--amount",
        "20",
        "--issue-date",
        "2026-04-01",
        "--due-date",
        "2026-05-01",
      ),
      await made(
        "recurring",
        "create",
        ...of,
        ...usd,
        ...lines,
        "--frequency",
        "monthly",
        "--next-issue-date",
        "2099-01-01",
      ),
      await made("accounting sub-accounts", "create", "--parent", cash.sourceId, "--name", "Petty"),
      await made(
        "accounting journal-entries",
        "create",
        "--name",
        "Opening",
        ...april,
        ...usd,
        "--details",
        details,
      ),
      await made(
        "banking transactions",
        "create",
        "--connection",
        bank,
        "--in",
        "5",
        ...april,
        ...usd,
      ),
      await made(
        "banking reconciliations",
        "start",
        "--connection",
        bank,
        "--statement-end",
        "2026-04-30",
        "--ending-balance",
        "5",
      ),
      await made("agreements", "create", ...of, "--title", "Terms", "--body", "Text"),
      ["banking connections update", bank, ["resources", "get", "bankConnections"]],
      [
        "webhooks update",
        (
          await json(
            "webhooks",
            "create",
            "--target-url",
            "https://hooks.example.com/x",
            "--events",
            "invoice.create",
          )
        ).id,
        ["webhooks", "list"],
      ],
    ];
    const clearable = allCommands(COMMAND_REGISTRY).filter(({ def }) =>
      def.options?.some((o) => o.clearable),
    );
    expect(records.map(([command]) => command).sort()).toEqual(
      clearable.map(({ words }) => words.join(" ")).sort(),
    );

    const pairs: Record<string, string> = {
      "--period-start": "--period-end",
      "--period-end": "--period-start",
    };
    const volatile = new Set(["updatedAt", "version", "events", "trail"]);
    for (const [command, record, read] of records) {
      const { words, def } = clearable.find((c) => c.words.join(" ") === command)!;
      const target = record === undefined ? [] : [record];
      for (const option of def.options!.filter((o) => o.clearable)) {
        const flag = `--${option.name}`;
        const label = `${command} ${flag}`;
        const guess = /YYYY-MM-DD/.test(option.description) ? "2026-04-02" : `zz-${option.name}`;
        const value = values[label] ?? (option.name === "email" ? "zz-email@example.com" : guess);
        const set = async (to: string) => {
          await ok(...words, ...target, flag, to, ...(pairs[flag] ? [pairs[flag], to] : []));
          const { stdout } = await ok(...read, ...(read.at(-1) === "list" ? [] : target));
          return JSON.parse(stdout, (key, v) => (volatile.has(key) ? undefined : v)) as unknown;
        };
        const blank = await set("");
        const filled = await set(value);
        expect(JSON.stringify(filled), label).toContain(value);
        expect(filled, label).not.toEqual(blank);
        expect(await set(""), label).toEqual(blank);
        await set(value);
      }
    }
  }, 60_000);

  it("refuses a balance guard on a payment without an invoice", async () => {
    const client = await seedClient("Alpha Studio");
    const payment = ["payments", "create", "--client", client, "--amount", "5"];
    await refused("needs --invoice", ...payment, "--expected-outstanding", "5");
    await refused(
      "needs --invoice",
      ...payment,
      "--data",
      '{"invoiceSourceId":"","expectedOutstanding":5}',
    );
    expect((await json("payments", "list")).data.total).toBe(0);
    await ok(...payment);
    const invoice = await seedInvoice(client, 10);
    await ok(
      "payments",
      "create",
      "--expected-outstanding",
      "10",
      "--amount",
      "10",
      "--data",
      JSON.stringify({ invoiceSourceId: invoice }),
    );
  });

  it("names an unknown profile", async () => {
    const res = await cli("-p", "nope", "clients", "list");
    expect(res.code).toBe(ExitCode.USAGE);
    expect(res.stderr).toContain("nope");
    expect(res.stderr).toContain("default");
  });

  it("changes a bank transaction's amount and direction on update", async () => {
    const connection = await id(
      "banking",
      "connections",
      "create",
      "--institution",
      "Example Bank",
      "--account-name",
      "Checking",
      "--currency",
      "USD",
    );
    const tx = await id(
      "banking",
      "transactions",
      "create",
      "--connection",
      connection,
      "--date",
      "2026-04-15",
      "--out",
      "20",
      "--merchant",
      "Shop",
      "--currency",
      "USD",
    );
    await ok("banking", "transactions", "update", tx, "--in", "33");
    const { rows } = (await json("banking", "transactions", "list", "--connection", connection))
      .data;
    expect(rows[0]).toMatchObject({ sourceId: tx, amount: "-33.00" });
  });

  it("sends every option of every command", async () => {
    const elsewhere = new Set(["auth", "backups", "config", "commands", "completion", "doctor"]);
    const sameRequest = new Set([
      "expenses create --receipt",
      "admin set-password --password-stdin",
      "banking reconciliations clear --cleared",
    ]);
    const values: Record<string, string> = {
      "reports run --record": "invoices:1",
      "reports run --group-by": "month",
      "reports run --invoice-status": "paid",
      "reports run --columns": "rate",
    };
    const together: Record<string, string[]> = {
      "settings fee-expenses-preview": ["--from", "2026-01-01"],
      "agreements countersign": ["--signature", "zz"],
      "invoices list --any-status": ["--numbers", "1"],
      "banking transactions list": ["--connection", "zz"],
      "expenses page": ["--merchant", "zz"],
      "payments create --expected-outstanding": ["--invoice", "zz"],
    };
    const valueOf = (option: OptionSpec) => {
      if (option.choices) return option.choices.at(-1)!;
      if (option.type === "number") return String(Math.max(option.min ?? 0, 7));
      if (option.type === "json" || option.type === "array") return '[{"name":"zz"}]';
      return /YYYY-MM-DD/.test(option.description ?? "") ? "2026-02-03" : "zz";
    };
    const file = path.join(dir, "upload.csv");
    writeFileSync(file, "Date,Description,Amount\n2026-04-21,COFFEE,-12.50\n");
    const send = async (argv: string[]) => {
      const sent: string[] = [];
      let out = "";
      const code = await runCli([...ONLINE, "--token", "t", "--dry-run", ...argv], {
        configPath: path.join(dir, "none.json"),
        env: {},
        fetchImpl: async (url, init) => {
          sent.push(`${init?.method} ${url}`);
          const rowsInside = /\/(list|page)$/.test(new URL(url).pathname);
          const data = rowsInside ? { rows: [], total: 0 } : [];
          return Response.json({ data, columns: [], rows: [] });
        },
        io: {
          stdout: (chunk) => (out += String(chunk)),
          stderr: (chunk) => (out += chunk),
          stdinText: async () => "",
          isStdoutTty: false,
        },
      });
      return { code, out, request: `${sent.join("\n")}\n${out}` };
    };

    const ignored: string[] = [];
    const failed: string[] = [];
    for (const { words, def } of allCommands(COMMAND_REGISTRY)) {
      if (elsewhere.has(words[0]!) || !def.endpoints?.length) continue;
      const command = words.join(" ");
      for (const option of def.options ?? []) {
        const name = `${command} --${option.name}`;
        const extra = together[name] ?? together[command] ?? [];
        if (sameRequest.has(name) || extra.includes(`--${option.name}`)) continue;
        const flag =
          option.type === "boolean"
            ? [`--${option.name}`]
            : [`--${option.name}`, values[name] ?? valueOf(option)];
        const report = (option as { reports?: string[] }).reports?.[0] ?? "general-ledger";
        const args = (def.args ?? []).map((arg) =>
          arg.name === "type" ? report : /file|path/i.test(arg.name) ? file : "zz",
        );
        const base = [...words, ...args, ...extra];
        const [without, withFlag] = [await send(base), await send([...base, ...flag])];
        if (withFlag.code !== ExitCode.OK) failed.push(`${name}: ${withFlag.out}`);
        else if (withFlag.request === without.request) ignored.push(name);
      }
    }
    expect(failed).toEqual([]);
    expect(ignored).toEqual([]);
  }, 60_000);
});

describe("output", () => {
  it("gives the same --fields values in csv and json, and names a field that isn't there", async () => {
    const client = await seedClient("Alpha Studio");
    const invoice = await seedInvoice(client, 25);
    const fields = ["--fields", "sourceId,lines.0.name,nope"];
    const record = await ok("invoices", "get", invoice, ...fields);
    expect(record.stderr).toBe("No such field in the output: nope\n");
    expect(JSON.stringify(JSON.parse(record.stdout))).toContain('"lines.0.name":"Work"');
    const csv = await ok("invoices", "get", invoice, ...fields, "-f", "csv");
    expect(csv.stdout).toBe(`sourceId,lines.0.name,nope\n${invoice},Work,\n`);
    const table = await ok("invoices", "get", invoice, "--fields", "lines.0.name", "-f", "table");
    expect(table.stdout).toMatch(/^lines\.0\.name\s+Work\n$/);

    const outside = await ok("invoices", "get", invoice, "--fields", "sourceId,version");
    expect(outside.stderr).toBe("");
    expect(JSON.parse(outside.stdout)).toEqual({
      data: { sourceId: invoice },
      version: expect.any(String),
    });
    const expense = await seedExpense("Shop");
    expect(await json("expenses", "get", expense, "--fields", "sourceId")).toEqual({
      data: { expense: { sourceId: expense } },
    });

    const empty = await ok("bills", "list", "--fields", "nope");
    expect(empty.stderr).toBe("");
  });

  it("names the currencies that a client statement's rows leave out", async () => {
    const client = await seedClient("Alpha Studio");
    await seedInvoice(client, 25);
    const statement = ["clients", "statement", client];
    expect((await ok(...statement, "-f", "csv")).stderr).toBe("");
    const euro = await id(
      "invoices",
      "create",
      "--client",
      client,
      "--currency",
      "EUR",
      "--lines",
      '[{"name":"Work","qty":1,"unitCost":5}]',
    );
    await ok("invoices", "mark-sent", euro);
    for (const format of ["csv", "table", "jsonl"]) {
      expect((await ok(...statement, "-f", format)).stderr).toContain(
        "These rows are in USD only. The client also has rows in EUR. Use --currency to see them.\n",
      );
    }
    expect((await ok(...statement)).stderr).toBe("");
    expect((await ok(...statement, "-f", "csv", "--currency", "EUR")).stderr).toBe("");
  });

  it("writes any command's output to --output", async () => {
    await seedClient("Alpha Studio");
    const file = path.join(dir, "clients.csv");
    const res = await ok("clients", "list", "-f", "csv", "-o", file);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Saved");
    expect(readFileSync(file, "utf-8")).toBe((await ok("clients", "list", "-f", "csv")).stdout);
  });

  it("prints the new id with -q after uploads and create-expense", async () => {
    const file = path.join(dir, "a.pdf");
    writeFileSync(file, "%PDF-1.4\n%%EOF\n");
    const invoice = await seedInvoice(await seedClient("Alpha Studio"), 10);
    expect(await id("files", "upload", file)).toMatch(/^local-file:/);
    expect(await id("invoices", "attachments", "upload", invoice, file)).toMatch(/^local-file:/);
    const connection = await id(
      "banking",
      "connections",
      "create",
      "--institution",
      "Example Bank",
      "--account-name",
      "Checking",
      "--currency",
      "USD",
    );
    const tx = await id(
      "banking",
      "transactions",
      "create",
      "--connection",
      connection,
      "--date",
      "2026-04-15",
      "--out",
      "20",
      "--merchant",
      "Shop",
      "--currency",
      "USD",
    );
    const expense = await id("banking", "transactions", "create-expense", tx);
    expect((await json("expenses", "get", expense)).data.expense.vendor).toBe("Shop");
  });

  it("shows a webhook secret and an invitation link in every format", async () => {
    const formats = ["table", "csv", "json", "jsonl", "raw"];
    const hook = [
      "webhooks",
      "create",
      "--target-url",
      "https://hooks.example.com/x",
      "--events",
      "invoice.create",
    ];
    const invite = (n: number | string) => [
      "team",
      "create",
      "--first-name",
      "Sam",
      "--email",
      `sam${n}@example.com`,
      "--role",
      "employee",
    ];
    for (const [i, format] of formats.entries()) {
      expect((await ok(...hook, "-f", format)).stdout, format).toMatch(/whsec_[\w-]{20,}/);
      const member = (await ok(...invite(i), "-f", format)).stdout;
      expect(member, format).toMatch(/\/login\?reset=[\w-]{20,}/);
      expect(member, format).toContain("emailSent");
    }

    const created = await ok(...hook, "-q");
    expect(created.stdout).toMatch(/^wh_\w+\n$/);
    expect(created.stderr).toContain("The signing secret was not shown");
    const rolled = ["webhooks", "roll-secret", created.stdout.trim()];
    expect((await ok(...rolled, "-q")).stdout).toMatch(/^whsec_[\w-]+\n$/);
    expect((await ok(...rolled, "-f", "table")).stdout).toMatch(/whsec_[\w-]{20,}/);

    const member = await ok(...invite("-quiet"), "-q");
    expect(member.stdout).toMatch(/^team-[\w-]+\n$/);
    expect(member.stderr).toContain("The invitation link was not shown");
    const link = await id("team", "invite", member.stdout.trim());
    expect(link).toMatch(/^https?:\/\/\S+\/login\?reset=[\w-]+\S*$/);
    const dry = await json(...hook, "--dry-run");
    expect(dry.dryRun).toBe(true);
  });

  it("removes an uploaded receipt when the expense is refused, and shows the upload in --dry-run", async () => {
    const file = path.join(dir, "receipt.pdf");
    writeFileSync(file, "%PDF-1.4\n%%EOF\n");
    const create = ["expenses", "create", "--vendor", "Shop", "--amount", "5", "--receipt", file];

    const res = await cli(...create, "--set", "date=nope");
    expect(res.code).toBe(ExitCode.USAGE);
    expect(res.stderr).toContain("the uploaded receipt was removed");
    expect((await json("files", "list")).data).toEqual([]);

    const dry = await json(...create, "--date", "2026-04-10", "--dry-run");
    expect(dry.receiptUpload.multipart.file).toBe(file);
    expect((await json("files", "list")).data).toEqual([]);

    await ok(...create, "--date", "2026-04-10");
    expect((await json("files", "list")).data).toHaveLength(1);
  });
});

describe("answers", () => {
  it("never says that a command which only reads may have changed something", async () => {
    const folder = path.join(dir, "gone");
    const file = path.join(dir, "statement.csv");
    writeFileSync(file, "Date,Description,Amount\n");
    const readers = allCommands(COMMAND_REGISTRY)
      .filter(({ def }) => !def.mutating && def.endpoints?.[0]?.method === "POST")
      .map(({ words, def }) => [...words, ...(def.args?.some((a) => a.required) ? [file] : [])]);
    expect(readers.map((words) => words.join(" "))).toContain("expenses duplicates check");
    expect(readers).toHaveLength(16);
    readers.push(["time", "generate-invoice", "--preview"]);
    for (const words of readers) {
      respond = () => new Response("", { status: 504 });
      expect((await cli(...words)).stderr, words.join(" ")).not.toContain("change");
      mkdirSync(folder);
      respond = () => {
        rmSync(folder, { recursive: true, force: true });
        return Response.json({ data: [] });
      };
      const unsaved = await cli(...words, "-o", path.join(folder, "out.json"));
      expect(unsaved.code, words.join(" ")).toBe(ExitCode.ERROR);
      expect(unsaved.stderr, words.join(" ")).not.toContain("change");
    }
    respond = () => new Response("", { status: 504 });
    const write = await cli("time", "generate-invoice");
    expect(write.stderr).toContain("The change may have been made");
  });

  it("fails when the answer is not JSON, except where text is expected", async () => {
    const invoice = await seedInvoice(await seedClient("Alpha Studio"), 10);
    expect((await ok("invoices", "print", "--ids", invoice)).stdout).toContain("<html");
    respond = () => new Response("<html>Sign in</html>", { status: 200 });
    const write = await cli("clients", "create", "--organization", "Beta Studio");
    expect(write.code).toBe(ExitCode.ERROR);
    expect(write.stdout).toBe("");
    expect(write.stderr).toContain("Is this a BosBooks server? The change may have been made.");
    const read = await cli("clients", "get", "1");
    expect(read.code).toBe(ExitCode.ERROR);
    expect(read.stderr).toContain("Is this a BosBooks server?");
    expect(read.stderr).not.toContain("change");
    expect(await json("api", "request", "POST", "/api/clients")).toEqual({
      text: "<html>Sign in</html>",
    });
    respond = () => new Response(null, { status: 204 });
    await ok("clients", "delete", "1");
  });
});

describe("reports run", () => {
  it("prints the report's own column headings in csv", async () => {
    const client = await seedClient("Alpha Studio");
    await seedInvoice(client, 100);
    const report = await json("reports", "run", "accounts-aging", "--as-of", "2026-12-31");
    const csv = await ok("reports", "run", "accounts-aging", "--as-of", "2026-12-31", "-f", "csv");
    const [heading, first] = csv.stdout.split("\n");
    const labels = report.columns.slice(1).map((c: { label: string }) => c.label);
    expect(heading!.split(",").slice(1, labels.length + 1)).toEqual(labels);
    expect(first).toContain("Alpha Studio");
  });

  it("sends --client under the name each report reads, and refuses it where none does", async () => {
    const first = await seedClient("Alpha Studio");
    const second = await seedClient("Beta Studio");
    await seedInvoice(first, 100);
    await seedInvoice(second, 70);
    const range = ["--start", "2026-01-01", "--end", "2026-12-31"];
    const only = await ok("reports", "run", "invoice-details", "--client", second, ...range);
    expect(only.stdout).toContain("Beta Studio");
    expect(JSON.stringify(JSON.parse(only.stdout).rows)).not.toContain("Alpha Studio");
    await refused("--client", "reports", "run", "balance-sheet", "--client", first);
  });

  it("shows the audit log's next cursor in every format", async () => {
    const client = await seedClient("Alpha Studio");
    const insert = server.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) SELECT type, source, payload_json, received_at FROM app_events WHERE payload_json LIKE ? LIMIT 1",
    );
    for (let i = 0; i < 1100; i++) insert.run(`%"${client}"%`);
    for (const format of ["csv", "table", "json"]) {
      const res = await ok("reports", "run", "audit-log", "-f", format);
      const [, cursor] = /--cursor (\S+)\n$/.exec(res.stderr) ?? [];
      const next = await ok("reports", "run", "audit-log", "--cursor", cursor!, "-f", format);
      expect(next.stderr).toBe("");
    }
  });

  it("needs --from for the fee expenses preview", async () => {
    await refused("--from", "settings", "fee-expenses-preview");
  });
});

describe("examples", () => {
  function words(line: string, vars: Record<string, string>): string[] {
    return [...line.matchAll(/(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|[^\s"'])+/g)].map((m) =>
      m[0].replaceAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_all, double, single) =>
        double === undefined
          ? single
          : double.replaceAll(/\$(\w+)/g, (_v: string, name: string) => vars[name]),
      ),
    );
  }

  async function run(script: string) {
    const vars: Record<string, string> = {};
    const lines = script.replaceAll(/\\\n\s*/g, "").split("\n");
    for (const line of lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
      const [, name, captured] = /^(?:(\w+)=|eval )"?\$\((.*)\)"?$/.exec(line) ?? [];
      const [program, ...argv] = words(captured ?? line, vars);
      expect(program, line).toBe("bosbooks");
      const { stdout } = await ok(
        ...argv.map((arg) =>
          ["./receipt.pdf", "invoice.pdf"].includes(arg) ? path.join(dir, arg) : arg,
        ),
      );
      if (name) {
        expect(stdout.trim(), line).toMatch(/^\S+$/);
        vars[name] = stdout.trim();
      }
    }
  }

  it("runs the workflows in docs/cli.md from top to bottom", async () => {
    writeFileSync(path.join(dir, "receipt.pdf"), "%PDF-1.4\n%%EOF\n");
    const docs = readFileSync(path.resolve(__dirname, "../../docs/cli.md"), "utf-8");
    const workflows = docs.slice(
      docs.indexOf("## Common workflows"),
      docs.indexOf("## Exit codes"),
    );
    const blocks = [...workflows.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(blocks.length).toBeGreaterThan(3);
    await run(blocks.join("\n"));
    expect(readdirSync(dir)).toContain("invoice.pdf");
  });

  it("runs the examples in --help", async () => {
    const examples = allCommands(COMMAND_REGISTRY).flatMap(({ def }) => def.examples ?? []);
    expect(examples.length).toBeGreaterThan(3);
    await run(examples.join("\n"));
  });
});
