import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { configureEmailBinding } from "../server/services/email-service";
import { writeSettingsSection } from "../server/settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import type { FetchLike } from "./client";
import { runCli } from "./index";
import { ExitCode } from "./types";
import type { IoStreams } from "./types";

let app: ReturnType<typeof createTestApp> | undefined;
let tmpDir: string | undefined;

afterEach(() => {
  configureEmailBinding(null);
  app?.close();
  app = undefined;
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

async function runAgainstServer(
  server: ReturnType<typeof createTestApp>,
  configPath: string,
  argv: string[],
  opts?: { stdin?: string; isStdoutTty?: boolean },
) {
  let stdout = "";
  let stderr = "";
  const fetchImpl: FetchLike = (url, init) => server.app.request(url, init);
  const io: IoStreams = {
    stdout: (chunk) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    stdinText: async () => opts?.stdin ?? "",
    isStdoutTty: Boolean(opts?.isStdoutTty),
  };
  const code = await runCli(argv, { configPath, fetchImpl, io, env: {} });
  return { code, stdout, stderr };
}

// 1x1 valid PNG bytes for real server file-upload sniffing
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
  "base64",
);

describe("BosBooks CLI ↔ real in-memory BosBooks server integration", () => {
  it("runs complete end-to-end accounting, PDF, banking, agreements, tax, webhook and profile workflows against the real API", async () => {
    app = createTestApp();
    tmpDir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-int-"));
    const cfg = path.join(tmpDir, "config.json");
    const url = "https://books.example.com";

    // 1. Setup via CLI + login via --password-stdin --mint-token (logs out temp session)
    const setupRes = await runAgainstServer(app, cfg, [
      "--url",
      url,
      "setup",
      "init",
      "-d",
      JSON.stringify({ business: TEST_BUSINESS, owner: TEST_OWNER }),
    ]);
    expect(setupRes.code).toBe(ExitCode.OK);

    const loginRes = await runAgainstServer(
      app,
      cfg,
      [
        "--url",
        url,
        "auth",
        "login",
        "--identifier",
        TEST_OWNER.email,
        "--password-stdin",
        "--mint-token",
        "integration-cli",
      ],
      { stdin: `${TEST_OWNER.password}\n` },
    );
    expect(loginRes.code, loginRes.stderr).toBe(ExitCode.OK);
    const loginJson = JSON.parse(loginRes.stdout);
    expect(loginJson).toMatchObject({
      ok: true,
      profile: "default",
      url,
      authMethod: "bearer",
      saved: true,
      tokenName: "integration-cli",
      user: TEST_OWNER.email,
    });
    expect(loginJson.roles).toBeUndefined();

    // `auth whoami -f table` renders session summary rather than the roles catalog
    const whoamiTable = await runAgainstServer(app, cfg, ["auth", "whoami", "-f", "table"]);
    expect(whoamiTable.code, whoamiTable.stderr).toBe(ExitCode.OK);
    expect(whoamiTable.stdout).toContain("authenticated");
    expect(whoamiTable.stdout).toContain(TEST_OWNER.email);
    expect(whoamiTable.stdout).not.toContain("role        label");

    // Doctor confirms healthy server + authenticated PAT
    const doctorRes = await runAgainstServer(app, cfg, ["doctor"]);
    expect(doctorRes.code).toBe(ExitCode.OK);
    expect(JSON.parse(doctorRes.stdout)).toMatchObject({
      ok: true,
      authenticated: true,
      authMethod: "bearer",
    });

    // 2. Clients + primary contact lookup with --client (F-24) + statement JSON/PDF (F-15)
    const c1 = await runAgainstServer(app, cfg, [
      "clients",
      "create",
      "--organization",
      "Alpha Studio",
      "--first-name",
      "Ada",
      "--last-name",
      "Lovelace",
      "--email",
      "ada@example.com",
      "--currency",
      "USD",
      "-q",
    ]);
    expect(c1.code).toBe(ExitCode.OK);
    const client1Id = c1.stdout.trim();
    expect(client1Id).toBeTruthy();

    const c2 = await runAgainstServer(app, cfg, [
      "clients",
      "create",
      "--organization",
      "Beta Labs",
      "--email",
      "beta@example.com",
      "--currency",
      "USD",
      "-q",
    ]);
    expect(c2.code).toBe(ExitCode.OK);
    const client2Id = c2.stdout.trim();

    const primaryContact = await runAgainstServer(app, cfg, [
      "clients",
      "contacts",
      "get",
      "primary",
      "--client",
      client1Id,
    ]);
    expect(primaryContact.code, primaryContact.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(primaryContact.stdout).data.email).toBe("ada@example.com");

    const stmtJson = await runAgainstServer(app, cfg, ["clients", "statement", client1Id]);
    expect(stmtJson.code).toBe(ExitCode.OK);
    const stmtObj = JSON.parse(stmtJson.stdout);
    expect(stmtObj.text).toBeUndefined();
    expect(stmtObj.data).toBeTruthy();

    const stmtPdfPath = path.join(tmpDir, "statement.pdf");
    const stmtPdf = await runAgainstServer(app, cfg, [
      "clients",
      "statement",
      client1Id,
      "--pdf",
      "-o",
      stmtPdfPath,
    ]);
    expect(stmtPdf.code).toBe(ExitCode.OK);
    expect(readFileSync(stmtPdfPath).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // 3. Invoices: create for 2 clients, filter by --client (F-01), --fields on get (F-02),
    // real binary PDF (F-03), share-link does NOT mutate draft (F-23)
    const inv1 = await runAgainstServer(app, cfg, [
      "invoices",
      "create",
      "--client",
      client1Id,
      "--create-date",
      "2026-04-01",
      "--due-date",
      "2026-05-01",
      "--currency",
      "USD",
      "--lines",
      '[{"name":"Advisory","qty":1,"unitCost":1000}]',
      "-q",
    ]);
    expect(inv1.code).toBe(ExitCode.OK);
    const inv1Id = inv1.stdout.trim();

    const inv2 = await runAgainstServer(app, cfg, [
      "invoices",
      "create",
      "--client",
      client2Id,
      "--create-date",
      "2026-04-02",
      "--due-date",
      "2026-05-02",
      "--currency",
      "USD",
      "--lines",
      '[{"name":"Design","qty":1,"unitCost":500}]',
      "-q",
    ]);
    expect(inv2.code).toBe(ExitCode.OK);

    // Filter strictly by client1Id (F-01)
    const filteredInvs = await runAgainstServer(app, cfg, [
      "invoices",
      "list",
      "--client",
      client1Id,
    ]);
    expect(filteredInvs.code, filteredInvs.stderr).toBe(ExitCode.OK);
    const invParsed = JSON.parse(filteredInvs.stdout);
    const invRows = (invParsed.data?.rows ?? invParsed.rows) as Array<{ clientSourceId: string }>;
    expect(invRows).toHaveLength(1);
    expect(invRows[0]!.clientSourceId).toBe(client1Id);

    // Single-record --fields projection (F-02)
    const invProj = await runAgainstServer(app, cfg, [
      "invoices",
      "get",
      inv1Id,
      "--fields",
      "sourceId,amount",
    ]);
    expect(invProj.code).toBe(ExitCode.OK);
    expect(JSON.parse(invProj.stdout).data).toMatchObject({ sourceId: inv1Id });
    expect(JSON.parse(invProj.stdout).data.amount).toBeTruthy();

    // Real binary PDF download (F-03)
    const invPdfPath = path.join(tmpDir, "inv1.pdf");
    const invPdf = await runAgainstServer(app, cfg, ["invoices", "pdf", inv1Id, "-o", invPdfPath]);
    expect(invPdf.code).toBe(ExitCode.OK);
    expect(readFileSync(invPdfPath).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // `share-link` fetches real share URL WITHOUT marking draft as sent (F-23)
    const shareRes = await runAgainstServer(app, cfg, ["invoices", "share-link", inv1Id]);
    expect(shareRes.code).toBe(ExitCode.OK);
    expect(JSON.parse(shareRes.stdout).url).toContain("/view/invoice/");
    const stillDraft = await runAgainstServer(app, cfg, ["invoices", "get", inv1Id]);
    expect(JSON.parse(stillDraft.stdout).data.status).toBe("draft");

    // Mark sent + record payment with --expected-outstanding idempotency guard (F-30)
    expect((await runAgainstServer(app, cfg, ["invoices", "mark-sent", inv1Id])).code).toBe(
      ExitCode.OK,
    );
    const pay1 = await runAgainstServer(app, cfg, [
      "payments",
      "create",
      "--invoice",
      inv1Id,
      "--amount",
      "1000",
      "--expected-outstanding",
      "1000",
      "--date",
      "2026-04-15",
      "--type",
      "Bank Transfer",
      "--no-send-notification",
      "-q",
    ]);
    expect(pay1.code).toBe(ExitCode.OK);
    const pay1Id = pay1.stdout.trim();

    // Retrying with stale --expected-outstanding fails with 409 CONFLICT (F-30)
    const payDup = await runAgainstServer(app, cfg, [
      "payments",
      "create",
      "--invoice",
      inv1Id,
      "--amount",
      "1000",
      "--expected-outstanding",
      "1000",
      "--date",
      "2026-04-15",
      "--type",
      "Bank Transfer",
      "--no-send-notification",
    ]);
    expect(payDup.code).toBe(ExitCode.CONFLICT);

    // 4. Projects: --fixed-price sets fixedPriceAmount (F-07) + non-ASCII file upload (F-27)
    const projRes = await runAgainstServer(app, cfg, [
      "projects",
      "create",
      "--title",
      "Website Redesign",
      "--client",
      client1Id,
      "--type",
      "fixed_price",
      "--fixed-price",
      "5000",
    ]);
    expect(projRes.code).toBe(ExitCode.OK);
    const projData = JSON.parse(projRes.stdout).data;
    expect(Number(projData.fixedPriceAmount)).toBe(5000);

    const jpFile = path.join(tmpDir, "レシート.png");
    writeFileSync(jpFile, TINY_PNG);
    const projUpload = await runAgainstServer(app, cfg, [
      "projects",
      "files",
      "upload",
      projData.sourceId,
      jpFile,
    ]);
    expect(projUpload.code, projUpload.stderr).toBe(ExitCode.OK);

    // 5. Expenses: 1-step --receipt upload + expenses page filter (F-14)
    const expCreate = await runAgainstServer(app, cfg, [
      "expenses",
      "create",
      "--vendor",
      "Cloud Host",
      "--amount",
      "49.5",
      "--date",
      "2026-04-10",
      "--currency",
      "USD",
      "--client",
      client1Id,
      "--billable",
      "--receipt",
      jpFile,
    ]);
    expect(expCreate.code, expCreate.stderr).toBe(ExitCode.OK);
    expect(Boolean(JSON.parse(expCreate.stdout).data.hasReceipt)).toBe(true);

    const expPage = await runAgainstServer(app, cfg, [
      "expenses",
      "page",
      "--client",
      client1Id,
      "--limit",
      "1",
    ]);
    expect(expPage.code, expPage.stderr).toBe(ExitCode.OK);
    const expParsed = JSON.parse(expPage.stdout);
    expect(expParsed.data?.rows ?? expParsed.rows).toHaveLength(1);

    // 6. Agreements: bodyHtml and templateSourceId (F-05)
    const tplRes = await runAgainstServer(app, cfg, [
      "agreements",
      "templates",
      "create",
      "--name",
      "MSA",
      "--body",
      "<p>Master Services Agreement</p>",
    ]);
    expect(tplRes.code, tplRes.stderr).toBe(ExitCode.OK);
    const tplData = JSON.parse(tplRes.stdout).data;
    expect(tplData.bodyHtml).toContain("Master Services Agreement");

    const agrRes = await runAgainstServer(app, cfg, [
      "agreements",
      "create",
      "--title",
      "Alpha MSA",
      "--client",
      client1Id,
      "--template",
      tplData.sourceId,
      "--body",
      "<p>Pay on time</p>",
    ]);
    expect(agrRes.code, agrRes.stderr).toBe(ExitCode.OK);
    const agrData = JSON.parse(agrRes.stdout).data;
    expect(agrData.bodyHtml).toContain("Pay on time");
    expect(agrData.templateSourceId).toBe(tplData.sourceId);

    // 7. Tax payments: --note -> notes, list -q & csv (F-16, F-17)
    const taxPay = await runAgainstServer(app, cfg, [
      "taxes",
      "payments",
      "create",
      "--tax",
      "Sales Tax",
      "--amount",
      "120",
      "--date",
      "2026-04-20",
      "--currency",
      "USD",
      "--note",
      "Q1 filing ref 77",
    ]);
    expect(taxPay.code, taxPay.stderr).toBe(ExitCode.OK);
    const taxParsed = JSON.parse(taxPay.stdout);
    expect((taxParsed.taxPayment ?? taxParsed.data ?? taxParsed).notes).toBe("Q1 filing ref 77");

    const taxIds = await runAgainstServer(app, cfg, ["taxes", "payments", "list", "-q"]);
    expect(taxIds.code).toBe(ExitCode.OK);
    expect(taxIds.stdout.trim()).toBeTruthy();

    // 8. Webhooks: --no-active maps to active: false (F-08)
    const whRes = await runAgainstServer(app, cfg, [
      "webhooks",
      "create",
      "--target-url",
      "https://hooks.example.com/bosbooks",
      "--events",
      "invoice.create",
      "--no-active",
    ]);
    expect(whRes.code, whRes.stderr).toBe(ExitCode.OK);
    const whParsed = JSON.parse(whRes.stdout);
    expect((whParsed.webhook ?? whParsed.data ?? whParsed).active).toBe(false);

    // 9. Banking: --in deposit sign, match to payment, start reconciliation (-q), clear, finish (F-06, F-09, F-16)
    const connId = (
      await runAgainstServer(app, cfg, [
        "banking",
        "connections",
        "create",
        "--institution",
        "Example Bank",
        "--account-name",
        "Checking",
        "--currency",
        "USD",
        "--status",
        "manual",
        "-q",
      ])
    ).stdout.trim();
    expect(connId).toBeTruthy();

    const txRes = await runAgainstServer(app, cfg, [
      "banking",
      "transactions",
      "create",
      "--connection",
      connId,
      "--date",
      "2026-04-15",
      "--in",
      "1000",
      "--currency",
      "USD",
      "--description",
      "ALPHA WIRE",
    ]);
    expect(txRes.code, txRes.stderr).toBe(ExitCode.OK);
    const txData = JSON.parse(txRes.stdout).data;
    expect(Number(txData.amount)).toBe(-1000);

    expect(
      (
        await runAgainstServer(app, cfg, [
          "banking",
          "transactions",
          "match",
          txData.sourceId,
          "--type",
          "payment",
          "--target-id",
          pay1Id,
        ])
      ).code,
    ).toBe(ExitCode.OK);

    const recStart = await runAgainstServer(app, cfg, [
      "banking",
      "reconciliations",
      "start",
      "--connection",
      connId,
      "--statement-end",
      "2026-04-30",
      "--opening-balance",
      "0",
      "--ending-balance",
      "1000",
      "-q",
    ]);
    expect(recStart.code, recStart.stderr).toBe(ExitCode.OK);
    const recId = recStart.stdout.trim();
    expect(recId).toBeTruthy();

    expect(
      (
        await runAgainstServer(app, cfg, [
          "banking",
          "reconciliations",
          "clear",
          recId,
          "--tx",
          txData.sourceId,
        ])
      ).code,
    ).toBe(ExitCode.OK);

    expect(
      (await runAgainstServer(app, cfg, ["banking", "reconciliations", "finish", recId])).code,
    ).toBe(ExitCode.OK);

    // 10. Reports: --percent-of-income -> show (F-22)
    const pnl = await runAgainstServer(app, cfg, [
      "reports",
      "run",
      "profit-loss",
      "--start",
      "2026-01-01",
      "--end",
      "2026-12-31",
      "--currency",
      "USD",
      "--percent-of-income",
    ]);
    expect(pnl.code, pnl.stderr).toBe(ExitCode.OK);
    expect(pnl.stdout).toContain("percentOfIncome");

    // 11. Auth profile update --first-name / --last-name (F-20) & notifications --unread (F-21)
    const profRes = await runAgainstServer(app, cfg, [
      "auth",
      "profile-update",
      "--first-name",
      "Janet",
      "--last-name",
      "Roe",
    ]);
    expect(profRes.code, profRes.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(profRes.stdout).user).toMatchObject({ firstName: "Janet", lastName: "Roe" });

    const notifRes = await runAgainstServer(app, cfg, ["notifications", "list", "--unread"]);
    expect(notifRes.code, notifRes.stderr).toBe(ExitCode.OK);

    // 12. Round 2 parity checks: bills vendors & payments (N-1, N-2), retainers hoursBudget (N-5),
    // expense categories parentSourceId (N-14), team create --first-name/--last-name (N-16),
    // invoices --numbers comma list (N-11), files list non-blank table columns (N-19)
    const vendorRes = await runAgainstServer(app, cfg, [
      "bills",
      "vendors",
      "create",
      "--name",
      "Acme Hosting",
      "--email",
      "ap@example.com",
      "--currency",
      "USD",
    ]);
    expect(vendorRes.code, vendorRes.stderr).toBe(ExitCode.OK);
    const vendorId = JSON.parse(vendorRes.stdout).data.sourceId;
    expect(JSON.parse(vendorRes.stdout).data.name).toBe("Acme Hosting");

    const billRes = await runAgainstServer(app, cfg, [
      "bills",
      "create",
      "--vendor",
      vendorId,
      "--bill-number",
      "BILL-101",
      "--issue-date",
      "2026-04-01",
      "--due-date",
      "2026-04-30",
      "--currency",
      "USD",
      "--amount",
      "250",
    ]);
    expect(billRes.code, billRes.stderr).toBe(ExitCode.OK);
    const billId = JSON.parse(billRes.stdout).data.sourceId;

    const billPayRes = await runAgainstServer(app, cfg, [
      "bills",
      "payments",
      "create",
      "--bill",
      billId,
      "--amount",
      "50",
      "--date",
      "2026-04-03",
      "--type",
      "Cash",
    ]);
    expect(billPayRes.code, billPayRes.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(billPayRes.stdout).data).toMatchObject({
      date: "2026-04-03",
      type: "Cash",
    });

    const retainerRes = await runAgainstServer(app, cfg, [
      "retainers",
      "create",
      "--client",
      client1Id,
      "--title",
      "Monthly Support",
      "--amount",
      "2000",
      "--currency",
      "USD",
      "--start-date",
      "2026-04-01",
      "--hours",
      "17",
    ]);
    expect(retainerRes.code, retainerRes.stderr).toBe(ExitCode.OK);
    expect(Number(JSON.parse(retainerRes.stdout).data.hoursBudget)).toBe(17);

    const parentCat = await runAgainstServer(app, cfg, [
      "expenses",
      "categories",
      "create",
      "--name",
      "Infrastructure",
    ]);
    expect(parentCat.code, parentCat.stderr).toBe(ExitCode.OK);
    const parentCatId = JSON.parse(parentCat.stdout).data.sourceId;

    const childCat = await runAgainstServer(app, cfg, [
      "expenses",
      "categories",
      "create",
      "--name",
      "Cloud Compute",
      "--parent-id",
      parentCatId,
    ]);
    expect(childCat.code, childCat.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(childCat.stdout).data.parentSourceId).toBe(parentCatId);

    const teamCreate = await runAgainstServer(app, cfg, [
      "team",
      "create",
      "--first-name",
      "Sam",
      "--last-name",
      "Taylor",
      "--email",
      "sam@example.com",
      "--role",
      "employee",
    ]);
    expect(teamCreate.code, teamCreate.stderr).toBe(ExitCode.OK);

    const invNum = JSON.parse(
      (await runAgainstServer(app, cfg, ["invoices", "get", inv1Id])).stdout,
    ).data.invoiceNumber;
    const invByNums = await runAgainstServer(app, cfg, [
      "invoices",
      "list",
      "--numbers",
      `${invNum},NONEXISTENT`,
    ]);
    expect(invByNums.code, invByNums.stderr).toBe(ExitCode.OK);
    const invByNumsJson = JSON.parse(invByNums.stdout);
    expect(invByNumsJson.data?.rows ?? invByNumsJson.rows).toHaveLength(1);

    // Table rendering for files and bill vendors has real populated cells (N-19, R3-2)
    const filesTable = await runAgainstServer(app, cfg, ["files", "list", "-f", "table"]);
    expect(filesTable.code, filesTable.stderr).toBe(ExitCode.OK);
    expect(filesTable.stdout).toContain("image/png");

    const vendorsTable = await runAgainstServer(app, cfg, [
      "bills",
      "vendors",
      "list",
      "-f",
      "table",
    ]);
    expect(vendorsTable.code, vendorsTable.stderr).toBe(ExitCode.OK);
    expect(vendorsTable.stdout).toContain("Acme Hosting");
    expect(vendorsTable.stdout).not.toContain("currencyCode");

    // R3-6: bills payments update is removed (server rejects edits with 400)
    expect(
      (await runAgainstServer(app, cfg, ["bills", "payments", "update", "1", "--note", "x"])).code,
    ).toBe(ExitCode.USAGE);

    // R3-4: expenses get --fields & -q unwrap nested { data: { expense } }, auth session preserves user & business
    const expCreate2 = await runAgainstServer(app, cfg, [
      "expenses",
      "create",
      "--vendor",
      "CloudCo",
      "--amount",
      "49.5",
      "--date",
      "2026-04-12",
      "--currency",
      "USD",
    ]);
    expect(expCreate2.code, expCreate2.stderr).toBe(ExitCode.OK);
    const expParsed2 = JSON.parse(expCreate2.stdout);
    const expId = String(
      expParsed2.data?.expense?.source_id ?? expParsed2.data?.sourceId ?? expParsed2.data?.id ?? "",
    );
    expect(expId).toBeTruthy();

    const expProjected = await runAgainstServer(app, cfg, [
      "expenses",
      "get",
      expId,
      "--fields",
      "source_id,vendor,amount",
    ]);
    expect(expProjected.code, expProjected.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(expProjected.stdout)).toMatchObject({
      data: { expense: { vendor: "CloudCo" } },
    });

    const expQuiet = await runAgainstServer(app, cfg, ["expenses", "get", expId, "-q"]);
    expect(expQuiet.code, expQuiet.stderr).toBe(ExitCode.OK);
    expect(expQuiet.stdout.trim()).toBe(expId);

    const sessProjected = await runAgainstServer(app, cfg, [
      "auth",
      "session",
      "--fields",
      "user.email,business.name",
    ]);
    expect(sessProjected.code, sessProjected.stderr).toBe(ExitCode.OK);
    const sessJson = JSON.parse(sessProjected.stdout);
    expect(sessJson["user.email"]).toBeTruthy();
    expect(sessJson["business.name"]).toBeTruthy();

    // R3-1: agreements countersign requires explicit --signature & --consent, and transitions to completed
    const sentEmails: Array<{ to: string[]; text: string }> = [];
    configureEmailBinding({
      send: async (m) => {
        sentEmails.push({ to: m.to, text: String(m.text ?? "") });
        return { messageId: `<cli-test-${sentEmails.length}@example.com>` };
      },
    });
    writeSettingsSection(app.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });

    const agrSignCreate = await runAgainstServer(app, cfg, [
      "agreements",
      "create",
      "--title",
      "Countersign MSA",
      "--client",
      client1Id,
      "--body",
      "<p>Agreed terms</p>",
      "--requires-countersign",
      "--signers",
      JSON.stringify([{ name: "Alice Client", email: "alice@example.com" }]),
    ]);
    expect(agrSignCreate.code, agrSignCreate.stderr).toBe(ExitCode.OK);
    const agrSignId = JSON.parse(agrSignCreate.stdout).data.sourceId;

    const agrSend = await runAgainstServer(app, cfg, ["agreements", "send", agrSignId]);
    expect(agrSend.code, agrSend.stderr).toBe(ExitCode.OK);
    const signUrlMatch = sentEmails[0]?.text.match(/\/sign\/([A-Za-z0-9_-]+)/);
    const signerToken =
      signUrlMatch?.[1] ?? JSON.parse(agrSend.stdout).data.signers?.[0]?.signToken;
    expect(signerToken).toBeTruthy();

    // Client signs via public agreement sign endpoint, advancing agreement to awaiting_countersign
    const clientSign = await runAgainstServer(app, cfg, [
      "public",
      "agreement",
      "sign",
      signerToken,
      "-d",
      JSON.stringify({
        signature: { type: "typed", text: "Alice Client" },
        consent: true,
      }),
    ]);
    expect(clientSign.code, clientSign.stderr).toBe(ExitCode.OK);

    // Missing --signature exits USAGE; missing --consent is rejected by server (never silently consented)
    expect((await runAgainstServer(app, cfg, ["agreements", "countersign", agrSignId])).code).toBe(
      ExitCode.USAGE,
    );
    expect(
      (
        await runAgainstServer(app, cfg, [
          "agreements",
          "countersign",
          agrSignId,
          "--signature",
          "Jane Owner",
        ])
      ).code,
    ).toBe(ExitCode.USAGE);

    // With --signature and explicit --consent, agreement transitions to completed!
    const counterRes = await runAgainstServer(app, cfg, [
      "agreements",
      "countersign",
      agrSignId,
      "--signature",
      "Jane Owner",
      "--consent",
    ]);
    expect(counterRes.code, counterRes.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(counterRes.stdout).data.status).toBe("completed");

    // R3-3 & R3-5: time unbilled-summary (--from/--to/--layout), time list --status, generate-invoice --preview --layout
    const teRes = await runAgainstServer(app, cfg, [
      "time",
      "create",
      "--client",
      client1Id,
      "--duration",
      "3600",
      "--started-at",
      "2026-04-10T09:00:00Z",
      "--note",
      "Architecture review",
      "--billable",
    ]);
    expect(teRes.code, teRes.stderr).toBe(ExitCode.OK);

    expect(
      (await runAgainstServer(app, cfg, ["time", "unbilled-summary", "--client", client1Id])).code,
    ).toBe(ExitCode.USAGE);
    const unbilledRes = await runAgainstServer(app, cfg, [
      "time",
      "unbilled-summary",
      "--from",
      "2026-04-01",
      "--to",
      "2026-04-30",
      "--layout",
      "grouped",
    ]);
    expect(unbilledRes.code, unbilledRes.stderr).toBe(ExitCode.OK);
    expect(Array.isArray(JSON.parse(unbilledRes.stdout).clients)).toBe(true);

    const timeList = await runAgainstServer(app, cfg, ["time", "list", "--status", "Unbilled"]);
    expect(timeList.code, timeList.stderr).toBe(ExitCode.OK);
    expect((await runAgainstServer(app, cfg, ["time", "list", "--status", "bogus"])).code).toBe(
      ExitCode.USAGE,
    );

    const timePreview = await runAgainstServer(app, cfg, [
      "time",
      "generate-invoice",
      "--client",
      client1Id,
      "--preview",
      "--layout",
      "grouped",
    ]);
    expect(timePreview.code, timePreview.stderr).toBe(ExitCode.OK);

    // R3-5: banking create-income, transfer --counterpart, import-statement --statement-format csv, resources list --all
    const txInc = await runAgainstServer(app, cfg, [
      "banking",
      "transactions",
      "create",
      "--connection",
      connId,
      "--date",
      "2026-04-18",
      "--in",
      "75",
      "--currency",
      "USD",
      "--description",
      "BANK INTEREST",
    ]);
    expect(txInc.code, txInc.stderr).toBe(ExitCode.OK);
    const txIncId = JSON.parse(txInc.stdout).data.sourceId;
    expect(
      (await runAgainstServer(app, cfg, ["banking", "transactions", "create-income", txIncId]))
        .code,
    ).toBe(ExitCode.OK);

    // Inter-account transfer across two bank connections
    const conn2Id = (
      await runAgainstServer(app, cfg, [
        "banking",
        "connections",
        "create",
        "--institution",
        "Example Bank",
        "--account-name",
        "Savings",
        "--currency",
        "USD",
        "--status",
        "manual",
        "-q",
      ])
    ).stdout.trim();
    const txOutId = JSON.parse(
      (
        await runAgainstServer(app, cfg, [
          "banking",
          "transactions",
          "create",
          "--connection",
          connId,
          "--date",
          "2026-04-19",
          "--out",
          "200",
          "--currency",
          "USD",
          "--description",
          "TO SAVINGS",
        ])
      ).stdout,
    ).data.sourceId;
    const txInId = JSON.parse(
      (
        await runAgainstServer(app, cfg, [
          "banking",
          "transactions",
          "create",
          "--connection",
          conn2Id,
          "--date",
          "2026-04-19",
          "--in",
          "200",
          "--currency",
          "USD",
          "--description",
          "FROM CHECKING",
        ])
      ).stdout,
    ).data.sourceId;
    const xferRes = await runAgainstServer(app, cfg, [
      "banking",
      "transactions",
      "transfer",
      txOutId,
      "--counterpart",
      txInId,
    ]);
    expect(xferRes.code, xferRes.stderr).toBe(ExitCode.OK);

    // CSV statement import with --statement-format csv & --no-auto-expenses
    const stmtPath = path.join(tmpDir, "stmt.csv");
    writeFileSync(stmtPath, "Date,Description,Amount\n2026-04-21,COFFEE,-12.50\n");
    const impRes = await runAgainstServer(app, cfg, [
      "banking",
      "import-statement",
      stmtPath,
      "--connection",
      connId,
      "--statement-format",
      "csv",
      "--currency",
      "USD",
      "--no-auto-expenses",
    ]);
    expect(impRes.code, impRes.stderr).toBe(ExitCode.OK);

    // resources list --all and expenses list --all paginate across pages cleanly
    const allClients = await runAgainstServer(app, cfg, [
      "resources",
      "list",
      "clients",
      "--limit",
      "1",
      "--all",
    ]);
    expect(allClients.code, allClients.stderr).toBe(ExitCode.OK);
    const allClientsJson = JSON.parse(allClients.stdout);
    expect((allClientsJson.data ?? allClientsJson.items).length).toBeGreaterThanOrEqual(2);

    const allExpenses = await runAgainstServer(app, cfg, [
      "expenses",
      "list",
      "--limit",
      "1",
      "--all",
    ]);
    expect(allExpenses.code, allExpenses.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(allExpenses.stdout).data.length).toBeGreaterThanOrEqual(2);

    // R3-2: emails list & notifications list & webhooks deliveries return expected columns without error
    const emailsTable = await runAgainstServer(app, cfg, ["emails", "list", "-f", "table"]);
    expect(emailsTable.code, emailsTable.stderr).toBe(ExitCode.OK);
    expect(emailsTable.stdout).toContain("toEmail");
    expect(emailsTable.stdout).toContain("alice@example.com");
    const notifsTable = await runAgainstServer(app, cfg, ["notifications", "list", "-f", "table"]);
    expect(notifsTable.code, notifsTable.stderr).toBe(ExitCode.OK);
    const whId = String((whParsed.webhook ?? whParsed.data ?? whParsed).id);
    const delivTable = await runAgainstServer(app, cfg, [
      "webhooks",
      "deliveries",
      whId,
      "-f",
      "table",
    ]);
    expect(delivTable.code, delivTable.stderr).toBe(ExitCode.OK);
  });
});
