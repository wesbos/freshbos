import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { FetchLike } from "./client";
import { runCli } from "./index";
import { ExitCode } from "./types";
import type { IoStreams } from "./types";

type RecordedRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyText: string | null;
};

function makeHarness(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  opts?: { isStdoutTty?: boolean; stdin?: string },
) {
  const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-test-"));
  const configPath = path.join(dir, "config.json");
  const requests: RecordedRequest[] = [];
  let stdout = "";
  let stderr = "";

  const fetchImpl: FetchLike = async (input, init) => {
    const hdrs: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        hdrs[k.toLowerCase()] = v;
      }
    }
    let bodyText: string | null = null;
    if (typeof init?.body === "string") bodyText = init.body;
    else if (init?.body instanceof FormData) bodyText = "[FormData]";
    else if (init?.body instanceof Uint8Array || Buffer.isBuffer(init?.body)) {
      bodyText = `[Binary:${init.body.byteLength}]`;
    } else if (init?.body && typeof (init.body as ReadableStream).getReader === "function") {
      bodyText = "[ReadableStream]";
    }
    const rec: RecordedRequest = {
      method: init?.method ?? "GET",
      url: input,
      headers: hdrs,
      bodyText,
    };
    requests.push(rec);
    return handler(rec);
  };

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

  return {
    dir,
    configPath,
    requests,
    fetchImpl,
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
    reset() {
      stdout = "";
      stderr = "";
      requests.length = 0;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const jsonRes = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });

describe("BosBooks CLI end-to-end command execution", () => {
  it("renders root, group and command --help and machine-readable `commands` catalog", async () => {
    const h = makeHarness(() => jsonRes({}));
    try {
      expect(await runCli(["--help"], { configPath: h.configPath, io: h.io })).toBe(ExitCode.OK);
      expect(h.getStdout()).toContain("BosBooks CLI");
      expect(h.getStdout()).toContain("banking");

      h.reset();
      expect(
        await runCli(["banking", "reconciliations", "start", "--help"], {
          configPath: h.configPath,
          io: h.io,
        }),
      ).toBe(ExitCode.OK);
      expect(h.getStdout()).toContain("POST   /api/banking/reconciliations");

      h.reset();
      expect(
        await runCli(["commands", "--format", "json"], { configPath: h.configPath, io: h.io }),
      ).toBe(ExitCode.OK);
      const catalog = JSON.parse(h.getStdout()) as Array<{ command: string }>;
      expect(catalog.some((c) => c.command === "business update-profile")).toBe(true);
      expect(catalog.some((c) => c.command === "banking transactions match")).toBe(true);
      expect(catalog.some((c) => c.command === "banking reconciliations finish")).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("supports business profile updates, banking reconciliation, invoices, payments, reports and uploads", async () => {
    const h = makeHarness((req) => {
      if (req.url.endsWith("/api/business-profile") && req.method === "PUT") {
        return jsonRes({ ok: true, name: "Acme Studio", currency: "USD" });
      }
      if (req.url.endsWith("/api/banking/transactions/tx-1/match") && req.method === "POST") {
        return jsonRes({ ok: true, matched: true });
      }
      if (req.url.includes("/api/reports/profit-loss")) {
        return jsonRes({ type: "profit-loss", columns: [], rows: [], netProfit: 12000 });
      }
      if (req.url.endsWith("/api/files/upload") && req.method === "POST") {
        return jsonRes({ ok: true, data: { sourceId: "file-9", filename: "receipt.pdf" } });
      }
      if (req.url.includes("/api/invoices/1/pdf")) {
        return new Response("%PDF-1.7", {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": 'attachment; filename="INV-001.pdf"',
          },
        });
      }
      return jsonRes({ ok: true });
    });

    try {
      const base = [
        "--url",
        "https://books.example.com",
        "--token",
        "pat-test",
        "--business",
        "biz-42",
      ];

      // 1. Business profile update
      expect(
        await runCli(
          [...base, "business", "update-profile", "--name", "Acme Studio", "--currency", "USD"],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        ),
      ).toBe(ExitCode.OK);
      expect(h.requests[0]!.headers.authorization).toBe("Bearer pat-test");
      expect(h.requests[0]!.headers["x-bosbooks-business"]).toBe("biz-42");
      expect(JSON.parse(h.requests[0]!.bodyText!)).toEqual({
        name: "Acme Studio",
        currency: "USD",
      });

      // 2. Bank transaction matching
      h.reset();
      expect(
        await runCli(
          [
            ...base,
            "banking",
            "transactions",
            "match",
            "tx-1",
            "--type",
            "payment",
            "--target-id",
            "pay-7",
          ],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        ),
      ).toBe(ExitCode.OK);
      expect(JSON.parse(h.requests[0]!.bodyText!)).toEqual({
        type: "payment",
        sourceId: "pay-7",
      });

      // 3. Report run with query flags including --percent-of-income -> percentOfIncome=show (F-22)
      h.reset();
      expect(
        await runCli(
          [
            ...base,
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
          ],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        ),
      ).toBe(ExitCode.OK);
      expect(h.requests[0]!.url).toContain("start=2026-01-01");
      expect(h.requests[0]!.url).toContain("end=2026-12-31");
      expect(h.requests[0]!.url).toContain("percentOfIncome=show");
      expect(JSON.parse(h.getStdout())).toMatchObject({ netProfit: 12000 });

      // 4. File upload (streaming multipart with exact Content-Length)
      h.reset();
      const receiptPath = path.join(h.dir, "receipt.pdf");
      writeFileSync(receiptPath, "%PDF-receipt");
      expect(
        await runCli([...base, "files", "upload", receiptPath, "-q"], {
          configPath: h.configPath,
          fetchImpl: h.fetchImpl,
          io: h.io,
        }),
      ).toBe(ExitCode.OK);
      expect(h.requests[0]!.headers["content-type"]).toContain("multipart/form-data; boundary=");
      expect(Number(h.requests[0]!.headers["content-length"])).toBeGreaterThan(0);
      expect(h.getStdout().trim()).toBe("file-9");

      // 5. Invoice PDF binary download sends ?download=1 (F-03)
      h.reset();
      const pdfOut = path.join(h.dir, "inv.pdf");
      expect(
        await runCli([...base, "invoices", "pdf", "1", "--output", pdfOut], {
          configPath: h.configPath,
          fetchImpl: h.fetchImpl,
          io: h.io,
        }),
      ).toBe(ExitCode.OK);
      expect(h.requests[0]!.url).toContain("download=1");
      expect(readFileSync(pdfOut, "utf-8")).toBe("%PDF-1.7");
    } finally {
      h.cleanup();
    }
  });

  it("honours --dry-run on writes without touching the network and redacts secrets", async () => {
    const h = makeHarness(() => jsonRes({ shouldNotBeCalled: true }));
    try {
      const code = await runCli(
        [
          "--url",
          "https://books.example.com",
          "--token",
          "super-secret",
          "--dry-run",
          "clients",
          "create",
          "--organization",
          "Acme Corp",
          "--email",
          "billing@example.com",
        ],
        { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
      );
      expect(code).toBe(ExitCode.OK);
      expect(h.requests).toHaveLength(0);
      const preview = JSON.parse(h.getStdout());
      expect(preview.dryRun).toBe(true);
      expect(preview.headers.Authorization).toBe("[REDACTED]");
      expect(preview.body).toEqual({
        organization: "Acme Corp",
        email: "billing@example.com",
      });
    } finally {
      h.cleanup();
    }
  });

  it("maps HTTP error statuses to stable non-zero exit codes", async () => {
    const cases: Array<[number, number]> = [
      [400, ExitCode.USAGE],
      [401, ExitCode.AUTH],
      [403, ExitCode.FORBIDDEN],
      [404, ExitCode.NOT_FOUND],
      [409, ExitCode.CONFLICT],
      [429, ExitCode.RATE_LIMIT],
      [500, ExitCode.ERROR],
    ];
    for (const [status, expectedExit] of cases) {
      const h = makeHarness(() => jsonRes({ error: `HTTP ${status} failure` }, status));
      try {
        const code = await runCli(
          ["--url", "https://books.example.com", "--token", "tok", "--no-retry", "clients", "list"],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        );
        expect(code).toBe(expectedExit);
        const errObj = JSON.parse(h.getStderr());
        expect(errObj.ok).toBe(false);
        expect(errObj.status).toBe(status);
      } finally {
        h.cleanup();
      }
    }
  });

  it("saves session cookies on auth login into local config profile", async () => {
    const h = makeHarness(() =>
      jsonRes({ ok: true, user: { email: "owner@example.com" } }, 200, {
        "Set-Cookie": "bosbooks_session=abc123; Path=/; HttpOnly",
      }),
    );
    try {
      const code = await runCli(
        [
          "--url",
          "https://books.example.com",
          "auth",
          "login",
          "--identifier",
          "owner@example.com",
          "--password-stdin",
        ],
        {
          configPath: h.configPath,
          fetchImpl: h.fetchImpl,
          io: { ...h.io, stdinText: async () => "demo-pass\n" },
        },
      );
      expect(code).toBe(ExitCode.OK);
      const saved = JSON.parse(readFileSync(h.configPath, "utf-8"));
      expect(saved.profiles.default.cookie).toBe("bosbooks_session=abc123");
      expect(saved.profiles.default.url).toBe("https://books.example.com");
    } finally {
      h.cleanup();
    }
  });

  it("handles unknown options, invalid choices, --no-* negation, and does not let defaults clobber --data (F-09)", async () => {
    const h = makeHarness(() => jsonRes({ ok: true }));
    try {
      expect(
        await runCli(["clients", "list", "--unknown-flag"], {
          configPath: h.configPath,
          fetchImpl: h.fetchImpl,
          io: h.io,
        }),
      ).toBe(ExitCode.USAGE);

      h.reset();
      expect(
        await runCli(["clients", "list", "--format", "xml"], {
          configPath: h.configPath,
          fetchImpl: h.fetchImpl,
          io: h.io,
        }),
      ).toBe(ExitCode.USAGE);

      h.reset();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "payments",
            "create",
            "-d",
            '{"invoiceSourceId":"1","amount":100,"date":"2026-01-01","sendClientNotification":true}',
          ],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        ),
      ).toBe(ExitCode.OK);
      // Explicit --data value MUST NOT be overwritten by default false (F-09).
      expect(JSON.parse(h.requests[0]!.bodyText!).sendClientNotification).toBe(true);

      h.reset();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "payments",
            "create",
            "--invoice",
            "1",
            "--amount",
            "100",
            "--date",
            "2026-01-01",
            "--no-send-notification",
          ],
          { configPath: h.configPath, fetchImpl: h.fetchImpl, io: h.io },
        ),
      ).toBe(ExitCode.OK);
      expect(JSON.parse(h.requests[0]!.bodyText!).sendClientNotification).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
