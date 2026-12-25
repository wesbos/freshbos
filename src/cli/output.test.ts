import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { formatCsv, formatTable, renderResult, stripRawJson } from "./output";
import { sanitizeDownloadFilename, sanitizeTerminalText } from "./security";
import type { GlobalOptions, IoStreams } from "./types";
import { ExitCode } from "./types";

function makeGlobal(overrides: Partial<GlobalOptions> = {}): GlobalOptions {
  return {
    tokenStdin: false,
    includeRaw: false,
    dryRun: false,
    quiet: false,
    set: [],
    retry: true,
    allowInsecureHttp: false,
    help: false,
    version: false,
    verbose: false,
    noColor: true,
    ...overrides,
  };
}

function makeIo(isStdoutTty = false) {
  let out = "";
  let err = "";
  const io: IoStreams = {
    stdout: (chunk) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    },
    stderr: (chunk) => {
      err += chunk;
    },
    stdinText: async () => "",
    isStdoutTty,
  };
  return { io, getOut: () => out, getErr: () => err };
}

describe("CLI output formatters and security hardening", () => {
  const sample = {
    data: [
      {
        sourceId: "1",
        invoiceNumber: "INV-001",
        amount: "1200.00",
        notes: 'Quote, with "comma"',
        rawJson: { huge: "blob" },
      },
      {
        sourceId: "2",
        invoiceNumber: "INV-002",
        amount: "-450.00",
        notes: "Plain",
        rawJson: { huge: "blob2" },
      },
    ],
  };

  it("strips rawJson by default and projects --fields on lists AND single {data:{...}} records (F-02)", async () => {
    expect(JSON.stringify(stripRawJson(sample))).not.toContain("rawJson");
    const projected = async (data: unknown, fields: string[]) => {
      const cap = makeIo();
      await renderResult({ data }, "json", makeGlobal({ fields }), cap.io);
      return JSON.parse(cap.getOut()) as unknown;
    };
    expect(await projected(sample, ["sourceId", "invoiceNumber"])).toEqual({
      data: [
        { sourceId: "1", invoiceNumber: "INV-001" },
        { sourceId: "2", invoiceNumber: "INV-002" },
      ],
    });

    // Single record envelope `{ data: { ... } }`
    const single = {
      ok: true,
      data: { sourceId: "42", invoiceNumber: "INV-042", amount: "99.00" },
    };
    expect(await projected(single, ["sourceId", "amount"])).toEqual({
      ok: true,
      data: { sourceId: "42", amount: "99.00" },
    });
  });

  it("neutralizes CSV formula injection while keeping negative numbers intact (SEC-09)", () => {
    const csv = formatCsv(
      [
        {
          name: '=HYPERLINK("https://evil.example")',
          delta: "-12.50",
          expr: "+1+1",
          fn: "@SUM(A1)",
        },
      ],
      ["name", "delta", "expr", "fn"],
    );
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"")",-12.50,'+1+1,'@SUM(A1)`);
  });

  it("strips ANSI/OSC/C1 terminal escape injection from tables and text (SEC-10)", () => {
    const malicious = "\u001b]52;c;ZWFzdGVy\u0007\u001b[2JAcme\u009b31m Corp";
    expect(sanitizeTerminalText(malicious)).toBe("Acme31m Corp");
    const table = formatTable([{ organization: malicious }], ["organization"]);
    expect(table).not.toContain("\u001b");
    expect(table).not.toContain("\u009b");
    expect(table).toContain("Acme");
  });

  it("formats RFC 4180 CSV, aligned tables, jsonl, and ids (including with --fields and wrapped responses, F-16)", async () => {
    const csv = formatCsv(sample.data, ["sourceId", "invoiceNumber", "notes"]);
    expect(csv).toBe(
      'sourceId,invoiceNumber,notes\n1,INV-001,"Quote, with ""comma"""\n2,INV-002,Plain\n',
    );

    const table = formatTable(sample.data, ["sourceId", "invoiceNumber", "amount"]);
    expect(table).toContain("sourceId");
    expect(table).toContain("INV-001");
    expect(table).toContain("1200.00");

    const jsonlCap = makeIo();
    await renderResult({ data: sample }, "jsonl", makeGlobal(), jsonlCap.io);
    const lines = jsonlCap.getOut().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).invoiceNumber).toBe("INV-001");
    expect(JSON.parse(lines[0]!).rawJson).toBeUndefined();

    // `-q` with `--fields` still outputs IDs (extracted before field projection)
    const idsCap = makeIo();
    await renderResult(
      { data: sample },
      "ids",
      makeGlobal({ fields: ["invoiceNumber"] }),
      idsCap.io,
    );
    expect(idsCap.getOut()).toBe("1\n2\n");

    // Unwraps `{ reconciliation: { sourceId } }` and `{ taxPayments: [...] }`
    const recCap = makeIo();
    await renderResult(
      { data: { reconciliation: { sourceId: "rec-9", status: "in_progress" } } },
      "ids",
      makeGlobal(),
      recCap.io,
    );
    expect(recCap.getOut()).toBe("rec-9\n");

    const taxCap = makeIo();
    await renderResult(
      { data: { taxPayments: [{ sourceId: "tp-1", taxName: "VAT", amount: "50.00" }] } },
      "ids",
      makeGlobal(),
      taxCap.io,
    );
    expect(taxCap.getOut()).toBe("tp-1\n");

    const taxCsvCap = makeIo();
    await renderResult(
      { data: { taxPayments: [{ sourceId: "tp-1", taxName: "VAT", amount: "50.00" }] } },
      "csv",
      makeGlobal(),
      taxCsvCap.io,
    );
    expect(taxCsvCap.getOut()).toContain("tp-1,VAT,50.00");
  });

  it("streams binary downloads to --output with 0600 permissions and blocks traversal/overwrite on TTY (SEC-01, SEC-12, P-09)", async () => {
    expect(sanitizeDownloadFilename("../../.bashrc")).toBe("bashrc");
    expect(sanitizeDownloadFilename(" . .zshenv")).toBe("zshenv");
    expect(sanitizeDownloadFilename(". . . . .zshenv")).toBe("zshenv");
    expect(sanitizeDownloadFilename("invoice\u202Efdp.sh")).toBe("invoicefdp.sh");
    expect(sanitizeDownloadFilename("/etc/passwd")).toBe("passwd");
    expect(sanitizeDownloadFilename(String.raw`..\..\evil.sh`)).toBe("evil.sh");
    expect(sanitizeDownloadFilename("..")).toBe("output.bin");

    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-bin-"));
    const prevCwd = process.cwd();
    try {
      const outPath = path.join(dir, "invoice.pdf");
      const cap = makeIo();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("%PDF-1.4 "));
          controller.enqueue(new TextEncoder().encode("streamed"));
          controller.close();
        },
      });
      await renderResult(
        {
          binary: {
            stream,
            contentType: "application/pdf",
            filename: "INV-001.pdf",
          },
        },
        "json",
        makeGlobal({ output: outPath }),
        cap.io,
      );
      expect(readFileSync(outPath, "utf-8")).toBe("%PDF-1.4 streamed");
      if (process.platform !== "win32") {
        expect(statSync(outPath).mode & 0o777).toBe(0o600);
      }
      expect(JSON.parse(cap.getOut())).toMatchObject({
        ok: true,
        output: outPath,
        bytes: 17,
        contentType: "application/pdf",
      });

      // On TTY without --output, traversal filename stays inside cwd and refuses to overwrite existing files.
      process.chdir(dir);
      const existing = path.join(dir, "report.pdf");
      writeFileSync(existing, "original");
      const ttyCap = makeIo(true);
      await expect(
        renderResult(
          {
            binary: {
              bytes: new TextEncoder().encode("overwritten"),
              filename: "../../report.pdf",
            },
          },
          "table",
          makeGlobal(),
          ttyCap.io,
        ),
      ).rejects.toMatchObject({ exitCode: ExitCode.CONFLICT });
      expect(readFileSync(existing, "utf-8")).toBe("original");
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles 200,000+ table rows without stack overflow (P-11)", () => {
    const bigRows = Array.from({ length: 205_000 }, (_, i) => ({ id: String(i) }));
    const out = formatTable(bigRows, ["id"]);
    expect(out.startsWith("id")).toBe(true);
    expect(out.endsWith("204999\n")).toBe(true);
  });

  it("projects nested wrappers inside data, keeps auth session fields intact, and unwraps candidates (R3-4, R3-11)", async () => {
    // 1. Nested single wrapper: { data: { expense: {...} } }
    const expCap = makeIo();
    await renderResult(
      {
        data: {
          data: {
            expense: { source_id: "42", vendor: "CloudCo", amount: "19.99", notes: "ignore" },
          },
        },
      },
      "json",
      makeGlobal({ fields: ["source_id", "vendor", "amount"] }),
      expCap.io,
    );
    expect(JSON.parse(expCap.getOut())).toEqual({
      data: { expense: { source_id: "42", vendor: "CloudCo", amount: "19.99" } },
    });

    const expIds = makeIo();
    await renderResult(
      { data: { data: { expense: { source_id: "42", vendor: "CloudCo" } } } },
      "ids",
      makeGlobal(),
      expIds.io,
    );
    expect(expIds.getOut()).toBe("42\n");

    // 2. Auth session payload with sibling business object & roles array renders as key/value summary on TTY and preserves --fields
    const sessData = {
      authenticated: true,
      user: { email: "owner@example.com", name: "Owner" },
      business: { name: "Acme", currency: "USD" },
      role: "owner",
      roles: [{ role: "owner", label: "Owner" }],
    };
    const sessCap = makeIo();
    await renderResult(
      { data: sessData },
      "json",
      makeGlobal({ fields: ["user.email", "business.name"] }),
      sessCap.io,
    );
    expect(JSON.parse(sessCap.getOut())).toEqual({
      "user.email": "owner@example.com",
      "business.name": "Acme",
    });

    const sessTableCap = makeIo(true);
    await renderResult({ data: sessData }, "table", makeGlobal(), sessTableCap.io);
    expect(sessTableCap.getOut()).toContain("authenticated");
    expect(sessTableCap.getOut()).toContain("owner@example.com");
    expect(sessTableCap.getOut()).not.toContain("role  label");

    // 3. match-candidates list container unwraps `candidates`
    const candCap = makeIo();
    await renderResult(
      {
        data: {
          candidates: [
            { sourceId: "pay-1", type: "payment", amount: "100.00", extra: "x" },
            { sourceId: "pay-2", type: "payment", amount: "200.00", extra: "y" },
          ],
        },
      },
      "json",
      makeGlobal({ fields: ["sourceId", "amount"] }),
      candCap.io,
    );
    expect(JSON.parse(candCap.getOut())).toEqual({
      candidates: [
        { sourceId: "pay-1", amount: "100.00" },
        { sourceId: "pay-2", amount: "200.00" },
      ],
    });
  });
});
