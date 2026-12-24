import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { formatCsv, formatTable, projectFields, renderResult, stripRawJson } from "./output";
import type { GlobalOptions, IoStreams } from "./types";

function makeGlobal(overrides: Partial<GlobalOptions> = {}): GlobalOptions {
  return {
    includeRaw: false,
    dryRun: false,
    quiet: false,
    set: [],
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

describe("CLI output formatters", () => {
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
        amount: "450.00",
        notes: "Plain",
        rawJson: { huge: "blob2" },
      },
    ],
  };

  it("strips rawJson by default and projects --fields", () => {
    const cleaned = stripRawJson(sample);
    expect(JSON.stringify(cleaned)).not.toContain("rawJson");
    const projected = projectFields(cleaned, ["sourceId", "invoiceNumber"]);
    expect(projected).toEqual({
      data: [
        { sourceId: "1", invoiceNumber: "INV-001" },
        { sourceId: "2", invoiceNumber: "INV-002" },
      ],
    });
  });

  it("formats RFC 4180 CSV, aligned tables, jsonl and ids", () => {
    const csv = formatCsv(sample.data, ["sourceId", "invoiceNumber", "notes"]);
    expect(csv).toBe(
      'sourceId,invoiceNumber,notes\n1,INV-001,"Quote, with ""comma"""\n2,INV-002,Plain\n',
    );

    const table = formatTable(sample.data, ["sourceId", "invoiceNumber", "amount"]);
    expect(table).toContain("sourceId");
    expect(table).toContain("INV-001");
    expect(table).toContain("1200.00");

    const jsonlCap = makeIo();
    renderResult({ data: sample }, "jsonl", makeGlobal(), jsonlCap.io);
    const lines = jsonlCap.getOut().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).invoiceNumber).toBe("INV-001");
    expect(JSON.parse(lines[0]!).rawJson).toBeUndefined();

    const idsCap = makeIo();
    renderResult({ data: sample }, "ids", makeGlobal(), idsCap.io);
    expect(idsCap.getOut()).toBe("1\n2\n");
  });

  it("writes binary downloads to --output and prints metadata", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-bin-"));
    try {
      const outPath = path.join(dir, "invoice.pdf");
      const cap = makeIo();
      renderResult(
        {
          binary: {
            bytes: new TextEncoder().encode("%PDF-1.4 sample"),
            contentType: "application/pdf",
            filename: "INV-001.pdf",
          },
        },
        "json",
        makeGlobal({ output: outPath }),
        cap.io,
      );
      expect(readFileSync(outPath, "utf-8")).toBe("%PDF-1.4 sample");
      expect(JSON.parse(cap.getOut())).toMatchObject({
        ok: true,
        output: outPath,
        bytes: 15,
        contentType: "application/pdf",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
