import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { BosBooksClient, extractCookies } from "./client";
import type { FetchLike } from "./client";
import { runCli } from "./index";
import {
  escapeControlCharsForTtyJson,
  redactBody,
  redactUrl,
  sanitizeDownloadFilename,
  sanitizeTerminalText,
} from "./security";
import { ExitCode } from "./types";
import type { IoStreams } from "./types";

function makeIo(opts?: { isStdoutTty?: boolean; stdin?: string }) {
  let stdout = "";
  let stderr = "";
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
  return { io, getStdout: () => stdout, getStderr: () => stderr };
}

const jsonRes = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });

describe("CLI security and reliability hardening", () => {
  it("blocks non-loopback cleartext HTTP, unsupported schemes, and URL userinfo without echoing secrets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-sec-"));
    const cfgPath = path.join(dir, "config.json");
    let called = false;
    const fetchImpl: FetchLike = async () => {
      called = true;
      return jsonRes({ data: { rows: [], total: 0 } });
    };
    try {
      // Non-loopback http:// refused by default
      const cap1 = makeIo();
      const code1 = await runCli(
        ["--url", "http://books.example.com", "--token", "secret", "clients", "list"],
        { configPath: cfgPath, fetchImpl, io: cap1.io },
      );
      expect(code1).toBe(ExitCode.USAGE);
      expect(called).toBe(false);
      expect(cap1.getStderr()).toContain("--allow-insecure-http");

      // Non-loopback http:// allowed only with explicit --allow-insecure-http
      const cap2 = makeIo();
      const code2 = await runCli(
        [
          "--url",
          "http://books.example.com",
          "--allow-insecure-http",
          "--token",
          "secret",
          "clients",
          "list",
        ],
        { configPath: cfgPath, fetchImpl, io: cap2.io },
      );
      expect(code2).toBe(ExitCode.OK);
      expect(called).toBe(true);

      // Loopback http://127.0.0.1 is allowed without opt-in
      called = false;
      const capLoop = makeIo();
      expect(
        await runCli(["--url", "http://127.0.0.1:5173", "setup", "health"], {
          configPath: cfgPath,
          fetchImpl,
          io: capLoop.io,
        }),
      ).toBe(ExitCode.OK);
      expect(called).toBe(true);

      // data: / file: / userinfo URLs rejected, and userinfo password NEVER echoed
      for (const badUrl of [
        "data:application/json,{}",
        "file:///etc/passwd",
        "https://owner:SUPER_SECRET_PW@books.example.com",
      ]) {
        called = false;
        const cap = makeIo();
        const code = await runCli(["--url", badUrl, "setup", "health"], {
          configPath: cfgPath,
          fetchImpl,
          io: cap.io,
        });
        expect(code).toBe(ExitCode.USAGE);
        expect(called).toBe(false);
        expect(cap.getStderr()).not.toContain("SUPER_SECRET_PW");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses 3xx redirects without forwarding passwords or headers cross-origin", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-redir-"));
    const cfgPath = path.join(dir, "config.json");
    let seenRedirectOpt: string | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      seenRedirectOpt = init?.redirect;
      return new Response("", {
        status: 307,
        headers: { Location: "https://attacker.example.net/steal" },
      });
    };
    try {
      const cap = makeIo();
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
        { configPath: cfgPath, fetchImpl, io: makeIo({ stdin: "hunter2\n" }).io },
      );
      expect(seenRedirectOpt).toBe("manual");
      expect(code).toBe(ExitCode.NETWORK);
      expect(cap.getStderr()).not.toContain("hunter2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts passwords, SimpleFIN access URLs, query tokens, and CRLF header values", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-redact-"));
    const cfgPath = path.join(dir, "config.json");
    try {
      // Dry-run login redacts password
      const capLogin = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--dry-run",
            "auth",
            "login",
            "--identifier",
            "owner@example.com",
            "--password",
            "TOP_SECRET_PW",
          ],
          { configPath: cfgPath, io: capLogin.io },
        ),
      ).toBe(ExitCode.OK);
      expect(capLogin.getStdout()).not.toContain("TOP_SECRET_PW");
      expect(JSON.parse(capLogin.getStdout()).body.password).toBe("[REDACTED]");

      // Dry-run SimpleFIN connect redacts accessUrl
      const capSf = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "--dry-run",
            "banking",
            "simplefin",
            "connect",
            "--access-url",
            "https://user:sfinpass@bridge.simplefin.org/simplefin",
          ],
          { configPath: cfgPath, io: capSf.io },
        ),
      ).toBe(ExitCode.OK);
      expect(capSf.getStdout()).not.toContain("sfinpass");
      expect(JSON.parse(capSf.getStdout()).body.accessUrl).toBe("[REDACTED]");

      // Verbose + network error redacts ?token=SECRET
      const capVerb = makeIo();
      const failFetch: FetchLike = async () => {
        const err = new Error("fetch failed");
        (err as Error & { cause: unknown }).cause = { code: "ECONNREFUSED" };
        throw err;
      };
      const codeVerb = await runCli(
        [
          "--url",
          "https://books.example.com",
          "--verbose",
          "auth",
          "reset-password-check",
          "--reset-token",
          "RESET_SECRET_999",
        ],
        { configPath: cfgPath, fetchImpl: failFetch, io: capVerb.io },
      );
      expect(codeVerb).toBe(ExitCode.NETWORK);
      expect(capVerb.getStderr()).not.toContain("RESET_SECRET_999");
      expect(capVerb.getStderr()).toContain("ECONNREFUSED");

      // CRLF in Bearer token fails without echoing the secret token
      const capCrlf = makeIo();
      const codeCrlf = await runCli(
        [
          "--url",
          "https://books.example.com",
          "--token",
          "SECRET_CRLF_TOKEN\r\nX-Injected: 1",
          "clients",
          "list",
        ],
        { configPath: cfgPath, fetchImpl: failFetch, io: capCrlf.io },
      );
      expect(codeCrlf).toBe(ExitCode.USAGE);
      expect(capCrlf.getStderr()).not.toContain("SECRET_CRLF_TOKEN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks dot path-traversal segments in IDs and R2 object keys", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-dot-"));
    const cfgPath = path.join(dir, "config.json");
    const dummyFile = path.join(dir, "f.txt");
    writeFileSync(dummyFile, "hi");
    let called = false;
    const fetchImpl: FetchLike = async () => {
      called = true;
      return jsonRes({ ok: true });
    };
    try {
      for (const argv of [
        ["--url", "https://books.example.com", "--token", "t", "clients", "delete", ".."],
        ["--url", "https://books.example.com", "--token", "t", "clients", "get", "."],
        [
          "--url",
          "https://books.example.com",
          "--token",
          "t",
          "admin",
          "seed-r2",
          "../restore",
          dummyFile,
        ],
        ["--url", "https://books.example.com", "--token", "t", "resources", "list", ".."],
      ]) {
        const cap = makeIo();
        const code = await runCli(argv, { configPath: cfgPath, fetchImpl, io: cap.io });
        expect(code).toBe(ExitCode.USAGE);
        expect(called).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports stdin secret input for config set token -, --token-stdin, and logs out after --mint-token", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-stdin-"));
    const cfgPath = path.join(dir, "config.json");
    try {
      // `config set token -` reads from stdin
      const cap1 = makeIo({ stdin: "stdin-pat-123\n" });
      expect(
        await runCli(["config", "set", "url", "https://books.example.com"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      expect(
        await runCli(["config", "set", "token", "-"], { configPath: cfgPath, io: cap1.io }),
      ).toBe(ExitCode.OK);
      const saved = JSON.parse(readFileSync(cfgPath, "utf-8"));
      expect(saved.profiles.default.token).toBe("stdin-pat-123");

      // Changing URL origin via `config set url` clears old credentials
      expect(
        await runCli(["config", "set", "url", "https://other.example.com"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      const afterOriginChange = JSON.parse(readFileSync(cfgPath, "utf-8"));
      expect(afterOriginChange.profiles.default.token).toBeUndefined();

      // `config set url ""` clears url
      expect(
        await runCli(["config", "set", "url", ""], { configPath: cfgPath, io: makeIo().io }),
      ).toBe(ExitCode.OK);
      const afterClear = JSON.parse(readFileSync(cfgPath, "utf-8"));
      expect(afterClear.profiles.default.url).toBeUndefined();

      // `auth login --mint-token --no-save` still mints token and calls logout on temp session
      const calls: string[] = [];
      const fetchImpl: FetchLike = async (url, init) => {
        const pathname = new URL(url).pathname;
        calls.push(`${init?.method ?? "GET"} ${pathname}`);
        if (pathname === "/api/auth/login") {
          return jsonRes({ ok: true, authenticated: true }, 200, {
            "Set-Cookie": "bosbooks_session=temp-sess; Path=/; HttpOnly",
          });
        }
        if (pathname === "/api/auth/tokens") {
          return jsonRes({ ok: true, token: "pat_minted_xyz" }, 201);
        }
        if (pathname === "/api/auth/logout") {
          return jsonRes({ ok: true });
        }
        return jsonRes({ ok: true });
      };
      const capMint = makeIo({ stdin: "my-password\n" });
      const codeMint = await runCli(
        [
          "--url",
          "https://books.example.com",
          "auth",
          "login",
          "--identifier",
          "owner@example.com",
          "--password-stdin",
          "--mint-token",
          "ci-bot",
          "--no-save",
        ],
        { configPath: cfgPath, fetchImpl, io: capMint.io },
      );
      expect(codeMint).toBe(ExitCode.OK);
      expect(calls).toEqual([
        "POST /api/auth/login",
        "POST /api/auth/tokens",
        "POST /api/auth/logout",
      ]);
      expect(JSON.parse(capMint.getStdout()).token).toBe("pat_minted_xyz");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores cleared/expired Set-Cookie headers", () => {
    const h = new Headers();
    h.append("Set-Cookie", "bosbooks_session=; Path=/; Max-Age=0");
    h.append("Set-Cookie", "fresh=keep123; Path=/; HttpOnly");
    h.append("Set-Cookie", "expired=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(extractCookies(h)).toBe("fresh=keep123");
  });

  it("retries transient GET 429/503 with Retry-After, never retries POST, caps HTML error bodies, and enforces timeouts", async () => {
    // 1. GET 429 -> 503 -> 200 succeeds on 3rd attempt
    let getAttempts = 0;
    const client = new BosBooksClient({
      baseUrl: "https://books.example.com",
      token: "tok",
      maxRetries: 2,
      retryDelayMs: () => 1,
      fetchImpl: async () => {
        getAttempts++;
        if (getAttempts === 1) {
          return new Response("Slow down", { status: 429, headers: { "Retry-After": "1" } });
        }
        if (getAttempts === 2) {
          return new Response("Unavailable", { status: 503 });
        }
        return jsonRes({ ok: true, attempt: getAttempts });
      },
    });
    const res = await client.requestJson<{ attempt: number }>("GET", "/api/health");
    expect(res.attempt).toBe(3);
    expect(getAttempts).toBe(3);

    // 1b. Transient GET UND_ERR_CONNECT_TIMEOUT retries and recovers cleanly
    let netAttempts = 0;
    const netClient = new BosBooksClient({
      baseUrl: "https://books.example.com",
      token: "tok",
      maxRetries: 2,
      retryDelayMs: () => 1,
      fetchImpl: async () => {
        netAttempts++;
        if (netAttempts === 1) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
          });
        }
        return jsonRes({ ok: true, recovered: true });
      },
    });
    expect(await netClient.requestJson<{ recovered: boolean }>("GET", "/api/health")).toEqual({
      ok: true,
      recovered: true,
    });
    expect(netAttempts).toBe(2);

    // 1c. `backups download` without --grant fails with actionable ExitCode.USAGE before hitting network
    const capGrant = makeIo();
    expect(
      await runCli(
        ["--url", "https://books.example.com", "--token", "tok", "backups", "download"],
        {
          configPath: path.join(tmpdir(), `bosbooks-no-grant-${Date.now()}.json`),
          io: capGrant.io,
        },
      ),
    ).toBe(ExitCode.USAGE);
    expect(capGrant.getStderr()).toContain("backups authorize");

    // 2. POST 503 is NEVER retried
    let postAttempts = 0;
    const postClient = new BosBooksClient({
      baseUrl: "https://books.example.com",
      token: "tok",
      maxRetries: 2,
      retryDelayMs: () => 1,
      fetchImpl: async () => {
        postAttempts++;
        return new Response("<html>" + "X".repeat(20_000) + "</html>", {
          status: 503,
          statusText: "Service Unavailable",
        });
      },
    });
    try {
      await postClient.requestJson("POST", "/api/clients", { body: { organization: "Acme" } });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(postAttempts).toBe(1);
      const e = err as { message: string; details: string };
      expect(e.message).toBe("HTTP 503 Service Unavailable");
      expect(e.details.length).toBeLessThan(2_200);
      expect(e.details).toContain("truncated");
    }

    // 3. Timeout aborts hanging request
    const timeoutClient = new BosBooksClient({
      baseUrl: "https://books.example.com",
      timeoutMs: 30,
      retry: false,
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
          });
        }),
    });
    await expect(timeoutClient.requestJson("GET", "/api/health")).rejects.toMatchObject({
      exitCode: ExitCode.NETWORK,
    });
  });

  it("handles piped JSON usage errors, commands [group], doctor, completion, api request ? merging, and missing upload ENOENT", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-ux-"));
    const cfgPath = path.join(dir, "config.json");
    try {
      // Piped usage error outputs pure JSON on stderr (no help text mixed in)
      const capErr = makeIo({ isStdoutTty: false });
      expect(
        await runCli(["clients", "list", "--bogus-flag"], { configPath: cfgPath, io: capErr.io }),
      ).toBe(ExitCode.USAGE);
      const parsedErr = JSON.parse(capErr.getStderr());
      expect(parsedErr).toMatchObject({ ok: false, exitCode: ExitCode.USAGE });

      // `commands invoices` returns only the invoices group
      const capCat = makeIo();
      expect(
        await runCli(["commands", "invoices", "--format", "json"], {
          configPath: cfgPath,
          io: capCat.io,
        }),
      ).toBe(ExitCode.OK);
      const invCmds = JSON.parse(capCat.getStdout()) as Array<{ command: string }>;
      expect(invCmds.length).toBeGreaterThan(10);
      expect(invCmds.every((c) => c.command.startsWith("invoices "))).toBe(true);

      // `completion zsh` prints completion script
      const capComp = makeIo();
      expect(await runCli(["completion", "zsh"], { configPath: cfgPath, io: capComp.io })).toBe(
        ExitCode.OK,
      );
      expect(capComp.getStdout()).toContain("#compdef bosbooks freshbos");

      // `doctor` inspects config, health, and session
      const capDoc = makeIo();
      const docFetch: FetchLike = async (url) => {
        if (url.endsWith("/api/health")) return jsonRes({ ok: true, version: "0.8.30" });
        if (url.endsWith("/api/auth/session")) return jsonRes({ authenticated: true });
        return jsonRes({});
      };
      expect(
        await runCli(["--url", "https://books.example.com", "--token", "pat", "doctor"], {
          configPath: cfgPath,
          fetchImpl: docFetch,
          io: capDoc.io,
        }),
      ).toBe(ExitCode.OK);
      expect(JSON.parse(capDoc.getStdout())).toMatchObject({
        ok: true,
        urlValid: true,
        authMethod: "bearer",
        authenticated: true,
      });

      // `api request` merges existing query string cleanly
      let seenUrl = "";
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "pat",
            "api",
            "request",
            "GET",
            "/api/invoices/list?view=active",
            "--query",
            "limit=5",
          ],
          {
            configPath: cfgPath,
            fetchImpl: async (url) => {
              seenUrl = url;
              return jsonRes({ ok: true });
            },
            io: makeIo().io,
          },
        ),
      ).toBe(ExitCode.OK);
      expect(seenUrl).toBe("https://books.example.com/api/invoices/list?view=active&limit=5");

      // Missing upload file returns ExitCode.USAGE
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "pat",
            "files",
            "upload",
            path.join(dir, "does-not-exist.pdf"),
          ],
          {
            configPath: cfgPath,
            fetchImpl: async () => jsonRes({}),
            io: makeIo().io,
          },
        ),
      ).toBe(ExitCode.USAGE);

      // config unset url clears saved token so subsequent set url B cannot leak it to B
      expect(
        await runCli(["config", "set", "url", "https://a.example.com"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      expect(
        await runCli(["config", "set", "token", "-"], {
          configPath: cfgPath,
          io: makeIo({ stdin: "TOK_FROM_A\n" }).io,
        }),
      ).toBe(ExitCode.OK);
      expect(
        await runCli(["config", "unset", "url"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      expect(
        await runCli(["config", "set", "url", "https://b.example.com"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      const savedAfterUnset = JSON.parse(readFileSync(cfgPath, "utf-8"));
      expect(savedAfterUnset.profiles.default.token).toBeUndefined();

      // suffix-based secret redaction & doctor URL redaction + doctor --token-stdin
      const capDrySecrets = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "--dry-run",
            "settings",
            "set",
            "payments",
            "-d",
            JSON.stringify({
              stripeSecretKey: "sk_live_secret",
              stripeWebhookSecret: "whsec_secret",
              paypalClientSecret: "pp_secret",
              smtpPassword: "mail_secret",
              setupCode: "123456",
              publicToken: "pub_tok",
              stripeSecretKeySet: true,
            }),
          ],
          { configPath: cfgPath, io: capDrySecrets.io },
        ),
      ).toBe(ExitCode.OK);
      const dryBody = JSON.parse(capDrySecrets.getStdout()).body;
      expect(dryBody).toEqual({
        stripeSecretKey: "[REDACTED]",
        stripeWebhookSecret: "[REDACTED]",
        paypalClientSecret: "[REDACTED]",
        smtpPassword: "[REDACTED]",
        setupCode: "[REDACTED]",
        publicToken: "[REDACTED]",
        stripeSecretKeySet: true,
      });

      const capDocUserinfo = makeIo();
      expect(
        await runCli(["--url", "https://user:DOC_SECRET@books.example.com", "doctor"], {
          configPath: cfgPath,
          io: capDocUserinfo.io,
        }),
      ).toBe(ExitCode.USAGE);
      expect(capDocUserinfo.getStdout()).not.toContain("DOC_SECRET");
      expect(capDocUserinfo.getStderr()).not.toContain("DOC_SECRET");

      let seenDocAuth = "";
      const capDocStdin = makeIo({ stdin: "STDIN_DOC_TOKEN\n" });
      expect(
        await runCli(["--url", "https://books.example.com", "--token-stdin", "doctor"], {
          configPath: cfgPath,
          fetchImpl: async (u, init) => {
            if (u.endsWith("/api/auth/session")) {
              seenDocAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
              return jsonRes({ authenticated: true });
            }
            return jsonRes({ ok: true });
          },
          io: capDocStdin.io,
        }),
      ).toBe(ExitCode.OK);
      expect(seenDocAuth).toBe("Bearer STDIN_DOC_TOKEN");

      // JSON parse errors do NOT leak quoted secret input
      const capBadJson = makeIo({ stdin: "hunter2-secret-pw" });
      expect(
        await runCli(["--url", "https://books.example.com", "auth", "login", "--data", "@-"], {
          configPath: cfgPath,
          io: capBadJson.io,
        }),
      ).toBe(ExitCode.USAGE);
      expect(capBadJson.getStderr()).not.toContain("hunter2-secret-pw");

      // out-of-range --timeout rejected cleanly with ExitCode.USAGE
      expect(
        await runCli(["--timeout", "3000000000", "setup", "health"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.USAGE);

      // secretAccessKey redacted while accessKeyId stays visible
      const capS3 = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "--dry-run",
            "backups",
            "offsite",
            "test",
            "--provider",
            "s3",
            "--access-key-id",
            "AKIAEXAMPLE123",
            "--secret-access-key",
            "wJalrLEAK_SECRET",
          ],
          { configPath: cfgPath, io: capS3.io },
        ),
      ).toBe(ExitCode.OK);
      const s3Dry = JSON.parse(capS3.getStdout()).body;
      expect(s3Dry.accessKeyId).toBe("AKIAEXAMPLE123");
      expect(s3Dry.secretAccessKey).toBe("[REDACTED]");

      // malformed/non-http URLs with userinfo and base-path public tokens are redacted
      expect(redactUrl("admin:hunter2@books.example.com")).not.toContain("hunter2");
      expect(redactUrl("https://admin:hun/ter2@books.example.com/api")).not.toContain("hun/ter2");
      expect(redactUrl("https://books.example.com/base/api/public/invoices/SHTOK99")).not.toContain(
        "SHTOK99",
      );

      // JSON stderr always escapes C1 control sequences (even when stdout is piped)
      const capC1 = makeIo({ isStdoutTty: false });
      expect(
        await runCli(["--url", "https://books.example.com", "--token", "tok", "setup", "health"], {
          configPath: cfgPath,
          fetchImpl: async () => jsonRes({ error: "bad \u009b31mESC" }, 400),
          io: capC1.io,
        }),
      ).toBe(ExitCode.USAGE);
      expect(capC1.getStderr()).not.toContain("\u009b");
      expect(capC1.getStderr()).toContain(String.raw`\u009b`);

      // hand-edited scheme-less URL + origin change clears token, cookie, and business
      writeFileSync(
        cfgPath,
        JSON.stringify({
          activeProfile: "default",
          profiles: {
            default: {
              url: "books-a.example.com",
              token: "OLD_TOK",
              cookie: "sess=old",
              business: "biz-old",
            },
          },
        }),
        { mode: 0o600 },
      );
      expect(
        await runCli(["config", "set", "url", "https://books-b.example.com"], {
          configPath: cfgPath,
          io: makeIo().io,
        }),
      ).toBe(ExitCode.OK);
      const afterOrigin = JSON.parse(readFileSync(cfgPath, "utf-8"));
      expect(afterOrigin.profiles.default.token).toBeUndefined();
      expect(afterOrigin.profiles.default.cookie).toBeUndefined();
      expect(afterOrigin.profiles.default.business).toBeUndefined();

      // sanitizeDownloadFilename strips HFS+/zero-width/bidi/C1 chars before leading-dot strip
      expect(sanitizeDownloadFilename("\u200c.\u061czshenv")).toBe("zshenv");
      expect(sanitizeDownloadFilename("\ufeff . \u200b.env")).toBe("env");

      // malformed individual profile entry throws CliError and preserves config file
      const badProfileJson = JSON.stringify({
        activeProfile: "default",
        profiles: { default: "not-an-object" },
      });
      writeFileSync(cfgPath, badProfileJson, { mode: 0o600 });
      const capBadProf = makeIo();
      expect(await runCli(["config", "list"], { configPath: cfgPath, io: capBadProf.io })).toBe(
        ExitCode.ERROR,
      );
      expect(readFileSync(cfgPath, "utf-8")).toBe(badProfileJson);
      // Restore valid empty config before testing option parsing below
      writeFileSync(cfgPath, JSON.stringify({ activeProfile: "default", profiles: {} }), {
        mode: 0o600,
      });

      // malformed --set, --query, and unknown option=value omit secret values
      const capSetLeak = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "clients",
            "create",
            "--set",
            "SECRET_NO_EQUALS",
          ],
          { configPath: cfgPath, io: capSetLeak.io },
        ),
      ).toBe(ExitCode.USAGE);
      expect(capSetLeak.getStderr()).not.toContain("SECRET_NO_EQUALS");

      const capQueryLeak = makeIo();
      expect(
        await runCli(
          [
            "--url",
            "https://books.example.com",
            "--token",
            "tok",
            "api",
            "request",
            "GET",
            "/api/health",
            "--query",
            "SECRET_QUERY_VAL",
          ],
          { configPath: cfgPath, io: capQueryLeak.io },
        ),
      ).toBe(ExitCode.USAGE);
      expect(capQueryLeak.getStderr()).not.toContain("SECRET_QUERY_VAL");

      const capOptLeak = makeIo();
      expect(
        await runCli(["setup", "health", "--bogus=MY_SUPER_SECRET"], {
          configPath: cfgPath,
          io: capOptLeak.io,
        }),
      ).toBe(ExitCode.USAGE);
      expect(capOptLeak.getStderr()).not.toContain("MY_SUPER_SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams multipart uploads safely across 200, 307 redirect, early 413, and dropped connections on loopback", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-mp-"));
    const cfgPath = path.join(dir, "config.json");
    const uploadPath = path.join(dir, 'sample "quoted".bin');
    // 256 KiB payload to ensure chunked streaming over loopback
    const payload = Buffer.alloc(256 * 1024, 0x41);
    writeFileSync(uploadPath, payload);

    let mode: "ok" | "redirect" | "413" | "drop" = "ok";
    let receivedBody = Buffer.alloc(0);
    let receivedContentType = "";
    let receivedContentLength = 0;

    const server = createServer((req, res) => {
      if (mode === "redirect") {
        res.statusCode = 307;
        res.setHeader("Location", "https://evil.example/api/public/invoices/SHTOK_LEAK");
        res.end();
        return;
      }
      if (mode === "413") {
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "E".repeat(5000) }));
        req.resume();
        return;
      }
      if (mode === "drop") {
        req.socket.destroy();
        return;
      }
      receivedContentType = String(req.headers["content-type"] ?? "");
      receivedContentLength = Number(req.headers["content-length"] ?? 0);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks);
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, data: { sourceId: "file-loopback-1" } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. 200/201 OK with exact Content-Length & valid multipart boundary
      mode = "ok";
      const capOk = makeIo();
      expect(
        await runCli(["--url", baseUrl, "--token", "tok", "files", "upload", uploadPath, "-q"], {
          configPath: cfgPath,
          io: capOk.io,
        }),
      ).toBe(ExitCode.OK);
      expect(capOk.getStdout().trim()).toBe("file-loopback-1");
      expect(receivedContentType).toContain("multipart/form-data; boundary=");
      expect(receivedContentLength).toBe(receivedBody.length);
      expect(receivedBody.includes(payload)).toBe(true);

      // 2. 307 redirect fails cleanly with ExitCode.NETWORK and redacts token in Location (no ERR_INVALID_STATE)
      mode = "redirect";
      const capRedir = makeIo();
      expect(
        await runCli(["--url", baseUrl, "--token", "tok", "files", "upload", uploadPath], {
          configPath: cfgPath,
          io: capRedir.io,
        }),
      ).toBe(ExitCode.NETWORK);
      expect(capRedir.getStderr()).toContain("Refusing to follow HTTP 307 redirect");
      expect(capRedir.getStderr()).not.toContain("SHTOK_LEAK");

      // 3. Early 413 response caps huge server error string without crashing
      mode = "413";
      const cap413 = makeIo();
      expect(
        await runCli(["--url", baseUrl, "--token", "tok", "files", "upload", uploadPath], {
          configPath: cfgPath,
          io: cap413.io,
        }),
      ).toBe(ExitCode.ERROR);
      expect(cap413.getStderr().length).toBeLessThan(2600);
      expect(cap413.getStderr()).toContain("truncated");

      // 4. Dropped connection exits cleanly with ExitCode.NETWORK
      mode = "drop";
      const capDrop = makeIo();
      expect(
        await runCli(["--url", baseUrl, "--token", "tok", "files", "upload", uploadPath], {
          configPath: cfgPath,
          io: capDrop.io,
        }),
      ).toBe(ExitCode.NETWORK);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts exact grant, code and auth keys but not keys that end with them", () => {
    expect(
      redactBody({
        grant: "g",
        code: "c",
        keys: { auth: "a", p256dh: "pub" },
        currencyCode: "USD",
        postalCode: "90210",
      }),
    ).toEqual({
      grant: "[REDACTED]",
      code: "[REDACTED]",
      keys: { auth: "[REDACTED]", p256dh: "pub" },
      currencyCode: "USD",
      postalCode: "90210",
    });
  });

  it("gives the place of a JSON error once, without the text", async () => {
    const cap = makeIo();
    const argv = ["clients", "create", "--data", "{hunter2"];
    expect(await runCli(argv, { io: cap.io, env: {} })).toBe(ExitCode.USAGE);
    expect(JSON.parse(cap.getStderr()).error).toBe("Invalid JSON in --data (line 1 column 2)");
  });

  it("shows only the option name for an unknown option", async () => {
    for (const [arg, shown] of [
      ["--pasword hunter2", "'--pasword'"],
      ["--pasword=hunter2 it's", "'--pasword'"],
      ["-xhunter2", "'-x'"],
    ] as const) {
      const cap = makeIo();
      expect(await runCli(["clients", "list", arg], { io: cap.io, env: {} })).toBe(ExitCode.USAGE);
      expect(JSON.parse(cap.getStderr()).error).toBe(`unknown option ${shown}`);
    }
  });

  it("leaves stray values out of usage errors but names a mistyped command", async () => {
    for (const [argv, shown] of [
      [["auth", "login", "hunter2"], /got 1$/],
      [["clients", "list", "a", "hunter2"], /got 2$/],
      [["--token-stdin", "hunter2"], /^unknown command after --token-stdin$/],
      [["-qhunter2", "hunter2"], /^unknown/],
      [["--token", "a", "hunter2"], /^unknown command after --token$/],
      [["--cookie", "a=1;", "b=hunter2", "clients"], /^unknown command after --cookie$/],
      [["--cookie=a=1;", "b=hunter2"], /^unknown command after --cookie$/],
      [["--tokenhunter2", "clients", "list"], /^unknown option '--token…'$/],
      [["clients", "list", "--cookiehunter2"], /^unknown option '--cookie…'$/],
      [["BOSBOOKS_TOKEN=hunter2", "clients"], /^unknown command 'BOSBOOKS_TOKEN'$/],
      [["auth", "login", "--passwordhunter2"], /^unknown option '--password…'$/],
      [["auth", "login", "--otphunter2"], /^unknown option '--otp…'$/],
      [["-password", "hunter2", "auth", "login"], /^Write --password with two dashes$/],
      [["backups", "authorize", "-password=hunter2"], /^Write --password with two dashes$/],
      [["admin", "set-password", "-passwordhunter2"], /^Write --password with two dashes$/],
      [["-otp", "hunter2", "auth", "login"], /^Write --otp with two dashes$/],
      ...["new-password", "reset-token", "secret-access-key", "access-key-id", "access-url"].map(
        (name) =>
          [["clients", "list", `--${name}hunter2`], /^unknown option '--[a-z-]+…'$/] as const,
      ),
      [["clients", "list", "--setup-codehunter2"], /^unknown option '--setup-code…'$/],
      [["clients", "list", "--statuss"], /^unknown option '--statuss'$/],
      [["config", "set", "token=hunter2", "x"], /^Unknown config key "token"\. Expected/],
      [["config", "get", "token=hunter2"], /^Unknown config key "token"/],
      [["config", "unset", "token=hunter2"], /^Unknown config key "token"/],
      [["-fjson", "clinets"], /^unknown command 'clinets'$/],
      [["-qfjson", "clinets"], /^unknown command 'clinets'$/],
      [["clinets", "list"], /^unknown command 'clinets'$/],
      [["--dry-run", "clinets", "create"], /^unknown command 'clinets'$/],
      [["-q", "clinets", "list"], /^unknown command 'clinets'$/],
      [["--format=json", "clinets"], /^unknown command 'clinets'$/],
      [["--url", "https://books.example.com", "clinets"], /^unknown command 'clinets'$/],
    ] as const) {
      const cap = makeIo();
      expect(await runCli(argv, { io: cap.io, env: {} })).toBe(ExitCode.USAGE);
      expect(JSON.parse(cap.getStderr()).error).toMatch(shown);
      expect(cap.getStderr()).not.toContain("hunter2");
    }
  });

  it("keeps bidi overrides in record names away from a terminal", () => {
    expect(sanitizeTerminalText("invoice\u202efdp\u2066.exe\u2069")).toBe("invoicefdp.exe");
    expect(escapeControlCharsForTtyJson('"a\u202eb"')).toBe(String.raw`"a\u202eb"`);
    expect(sanitizeTerminalText("می\u200cخواهم")).toBe("می\u200cخواهم");
  });

  it("keeps joiners inside download names and limits names to 255 bytes", async () => {
    for (const name of ["می\u200cخواهم.pdf", "क\u094d\u200dष.pdf", "👨\u200d👩\u200d👧.pdf"]) {
      expect(sanitizeDownloadFilename(name)).toBe(name);
    }
    expect(sanitizeDownloadFilename("\u200d.\u200czshenv\u200d")).toBe("zshenv");
    expect(sanitizeDownloadFilename(`${"\u0301".repeat(300)}.pdf`)).toBe("output.pdf");
    const names = [
      `${"a".repeat(240)}.pdf`,
      `${"請".repeat(200)}.pdf`,
      `${"👨\u200d👩".repeat(60)}.pdf`,
    ];

    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-long-"));
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      for (const name of names) {
        const cap = makeIo({ isStdoutTty: true });
        const code = await runCli(
          ["--url", "https://books.example.com", "files", "download", "file-1"],
          {
            configPath: path.join(dir, "config.json"),
            env: {},
            io: cap.io,
            fetchImpl: async () =>
              new Response("pdf", {
                headers: {
                  "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
                },
              }),
          },
        );
        expect(code, cap.getStderr()).toBe(ExitCode.OK);
        const saved = sanitizeDownloadFilename(name);
        expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(255);
        expect(saved.endsWith(".pdf")).toBe(true);
        expect(name.startsWith(saved.slice(0, -4))).toBe(true);
        expect(readFileSync(path.join(dir, saved), "utf-8")).toBe("pdf");
      }
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a non-string config value cleanly and honours BOSBOOKS_ALLOW_INSECURE_HTTP in config set url", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-config-"));
    const cfgPath = path.join(dir, "config.json");
    try {
      const setUrl = ["config", "set", "url", "http://books.example.com"];
      const refused = makeIo();
      expect(await runCli(setUrl, { configPath: cfgPath, env: {}, io: refused.io })).toBe(
        ExitCode.USAGE,
      );
      const allowed = makeIo();
      const env = { BOSBOOKS_ALLOW_INSECURE_HTTP: "1" };
      expect(await runCli(setUrl, { configPath: cfgPath, env, io: allowed.io })).toBe(ExitCode.OK);

      writeFileSync(cfgPath, JSON.stringify({ profiles: { default: { url: 5 } } }));
      const cap = makeIo();
      expect(await runCli(["clients", "list"], { configPath: cfgPath, env: {}, io: cap.io })).toBe(
        ExitCode.ERROR,
      );
      expect(JSON.parse(cap.getStderr()).error).toContain(
        '"url" in profile "default" must be a string',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
