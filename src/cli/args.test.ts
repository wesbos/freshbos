import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { bindArgs, buildRequestBody, parseArgv, parseSetValue, setNestedValue } from "./args";
import { CliError, ExitCode } from "./types";

describe("CLI argument and body parsing", () => {
  it("parses global flags, command flags, aliases, booleans and positionals", () => {
    const parsed = parseArgv(
      [
        "inv-1",
        "--format=csv",
        "-b",
        "biz_2",
        "--fields",
        "sourceId,amount",
        "--dry-run",
        "--amount",
        "125.5",
        "--no-send-notification",
      ],
      [
        { name: "amount", type: "number", description: "Amount" },
        { name: "send-notification", type: "boolean", default: true, description: "Notify" },
      ],
    );

    expect(parsed.positionals).toEqual(["inv-1"]);
    expect(parsed.global.format).toBe("csv");
    expect(parsed.global.business).toBe("biz_2");
    expect(parsed.global.fields).toEqual(["sourceId", "amount"]);
    expect(parsed.global.dryRun).toBe(true);
    expect(parsed.options.amount).toBe(125.5);
    expect(parsed.options["send-notification"]).toBe(false);
  });

  it("rejects unknown flags and missing required args with ExitCode.USAGE", () => {
    expect(() => parseArgv(["--nope"], [])).toThrow(CliError);
    try {
      parseArgv(["--nope"], []);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(ExitCode.USAGE);
    }

    expect(() => bindArgs([], [{ name: "id", description: "ID", required: true }])).toThrow(
      CliError,
    );
  });

  it("builds JSON bodies from --data-file, --data, stdin, typed flags and dotted --set overrides", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-args-"));
    try {
      const file = path.join(dir, "body.json");
      writeFileSync(file, JSON.stringify({ clientSourceId: "1", currencyCode: "USD" }));
      const parsed = parseArgv([
        "--data-file",
        file,
        "--set",
        "notes=Thank you",
        "--set",
        "nested.count=3",
        "--set",
        "nested.active=true",
        "--set",
        'lines=[{"name":"Design","qty":1,"unitCost":500}]',
      ]);
      const body = await buildRequestBody(parsed.global, async () => "", {
        invoiceNumber: "INV-9",
      });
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

  it("reads JSON from stdin with --data @-", async () => {
    const parsed = parseArgv(["--data", "@-"]);
    const body = await buildRequestBody(parsed.global, async () => '{"organization":"Acme Inc."}');
    expect(body).toEqual({ organization: "Acme Inc." });
  });

  it("parses typed --set values safely and blocks prototype pollution", () => {
    expect(parseSetValue("true")).toBe(true);
    expect(parseSetValue("42.5")).toBe(42.5);
    expect(parseSetValue("0042")).toBe("0042");
    expect(parseSetValue("hello")).toBe("hello");

    const target: Record<string, unknown> = {};
    expect(() => setNestedValue(target, "__proto__.polluted", true)).toThrow(CliError);
  });
});
