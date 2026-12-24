import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { buildRequestBody, parseSetValue, setNestedValue } from "./body";
import type { GlobalOptions } from "./types";
import { CliError, ExitCode } from "./types";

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

describe("CLI request body assembly", () => {
  it("merges --data-file, typed command flags and dotted --set overrides", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-body-"));
    try {
      const file = path.join(dir, "body.json");
      writeFileSync(file, JSON.stringify({ clientSourceId: "1", currencyCode: "USD" }));
      const body = await buildRequestBody(
        makeGlobal({
          dataFile: file,
          set: [
            "notes=Thank you",
            "nested.count=3",
            "nested.active=true",
            'lines=[{"name":"Design","qty":1,"unitCost":500}]',
          ],
        }),
        async () => "",
        { invoiceNumber: "INV-9" },
      );
      expect(body).toEqual({
        clientSourceId: "1",
        currencyCode: "USD",
        invoiceNumber: "INV-9",
        notes: "Thank you",
        nested: { count: 3, active: true },
        lines: [{ name: "Design", qty: 1, unitCost: 500 }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports array indexing in --set without clobbering arrays into objects (F-10)", async () => {
    const body = await buildRequestBody(
      makeGlobal({
        data: JSON.stringify({
          lines: [
            { name: "Design", qty: 1, unitCost: 100 },
            { name: "Dev", qty: 2, unitCost: 200 },
          ],
        }),
        set: ["lines.0.unitCost=250", "lines.1.qty=3", "tags.0=urgent"],
      }),
      async () => "",
    );
    expect(Array.isArray(body.lines)).toBe(true);
    expect(body.lines).toEqual([
      { name: "Design", qty: 1, unitCost: 250 },
      { name: "Dev", qty: 3, unitCost: 200 },
    ]);
    expect(body.tags).toEqual(["urgent"]);
  });

  it("reads JSON from stdin with --data @-", async () => {
    const body = await buildRequestBody(
      makeGlobal({ data: "@-" }),
      async () => '{"organization":"Acme Inc."}',
    );
    expect(body).toEqual({ organization: "Acme Inc." });
  });

  it("throws ExitCode.USAGE when --data-file does not exist", async () => {
    await expect(
      buildRequestBody(
        makeGlobal({ dataFile: "/nonexistent/bosbooks-missing.json" }),
        async () => "",
      ),
    ).rejects.toMatchObject({ exitCode: ExitCode.USAGE });
  });

  it("parses typed --set values safely and blocks prototype pollution", () => {
    expect(parseSetValue("true")).toBe(true);
    expect(parseSetValue("42.5")).toBe(42.5);
    expect(parseSetValue("0042")).toBe("0042");
    expect(parseSetValue("hello")).toBe("hello");

    const target: Record<string, unknown> = {};
    expect(() => setNestedValue(target, "__proto__.polluted", true)).toThrow(CliError);
    expect(() => setNestedValue(target, "a.constructor.x", true)).toThrow(CliError);
  });
});
