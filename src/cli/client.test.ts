import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { BosBooksClient } from "./client";
import type { ClientOptions } from "./client";
import { ExitCode } from "./types";

const baseUrl = "https://books.example.com";

function busy(retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: "busy" }), {
    status: 503,
    headers: retryAfter ? { "Retry-After": retryAfter } : {},
  });
}

async function failure(opts: Partial<ClientOptions>) {
  const started = Date.now();
  const error = await new BosBooksClient({ baseUrl, ...opts })
    .requestJson("GET", "/api/health")
    .then(
      () => null,
      (err: unknown) => err,
    );
  return { error, elapsed: Date.now() - started };
}

describe("CLI request deadline and retries", () => {
  it("gives up with the server's error when Retry-After is longer than the time left", async () => {
    let calls = 0;
    const { error, elapsed } = await failure({
      timeoutMs: 1_000,
      fetchImpl: async () => {
        calls++;
        return busy("5");
      },
    });
    expect(error).toMatchObject({ status: 503, message: "busy" });
    expect(calls).toBe(1);
    expect(elapsed).toBeLessThan(900);
  });

  it("waits the full Retry-After without shortening it", async () => {
    const waits: Array<number | undefined> = [];
    await failure({
      retryDelayMs: (_attempt, retryAfterMs) => {
        waits.push(retryAfterMs);
        return 0;
      },
      fetchImpl: async () => busy("25"),
    });
    expect(waits).toEqual([25_000, 25_000]);
  });

  it("applies one deadline to all attempts and waits together", async () => {
    let calls = 0;
    const { error, elapsed } = await failure({
      timeoutMs: 500,
      retryDelayMs: () => 100,
      fetchImpl: (_url, init) =>
        new Promise((resolve, reject) => {
          calls++;
          const timer = setTimeout(() => resolve(busy()), 300);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal!.reason);
          });
        }),
    });
    expect(error).toMatchObject({ exitCode: ExitCode.NETWORK });
    expect(calls).toBe(2);
    expect(elapsed).toBeLessThan(700);
  });

  it("stops with the last connection error when the next wait would pass the deadline", async () => {
    let calls = 0;
    const { error, elapsed } = await failure({
      timeoutMs: 200,
      retryDelayMs: () => 1_000,
      fetchImpl: async () => {
        calls++;
        throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      },
    });
    expect((error as Error).message).toContain("ECONNRESET");
    expect(calls).toBe(1);
    expect(elapsed).toBeLessThan(190);
  });

  it("says that a change may have been made when its outcome is unknown", async () => {
    const warning = "The change may have been made. Check before you retry.";
    const dropped = (code: string) => async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    };
    const timedOut: ClientOptions["fetchImpl"] = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const gateway = async () => new Response("<html>", { status: 504 });
    const answer = (status: number) => async () =>
      new Response('{"error":"Not allowed"}', { status });
    const cut = async () => new Response('{"data":{"sourceId":"1');
    for (const [fetchImpl, unknown] of [
      [timedOut, true],
      [dropped("ECONNRESET"), true],
      [dropped("UND_ERR_SOCKET"), true],
      [gateway, true],
      [cut, true],
      [answer(504), true],
      [answer(524), true],
      [answer(502), false],
      [dropped("ECONNREFUSED"), false],
      [dropped("ENOTFOUND"), false],
      [dropped("SELF_SIGNED_CERT_IN_CHAIN"), false],
      [dropped("CERT_HAS_EXPIRED"), false],
      [dropped("UNABLE_TO_VERIFY_LEAF_SIGNATURE"), false],
      [dropped("ERR_TLS_CERT_ALTNAME_INVALID"), false],
      [dropped("ERR_SSL_WRONG_VERSION_NUMBER"), false],
      [dropped("ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC"), true],
    ] as const) {
      const client = new BosBooksClient({ baseUrl, timeoutMs: 50, retry: false, fetchImpl });
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "GET"] as const) {
        const err = await client.requestJson(method, "/api/clients").catch((e: Error) => e);
        expect((err as Error).message.endsWith(warning)).toBe(unknown && method !== "GET");
      }
    }
  });

  it("refuses a token that no header can hold before it sends anything", async () => {
    let calls = 0;
    const client = new BosBooksClient({
      baseUrl,
      token: "caf\u00e9-\u20ac",
      fetchImpl: async () => {
        calls++;
        return Response.json({});
      },
    });
    const err = await client.requestJson("POST", "/api/clients").catch((e: Error) => e);
    expect(err).toMatchObject({ exitCode: ExitCode.USAGE });
    expect((err as Error).message).not.toMatch(/change|\u20ac/);
    expect(calls).toBe(0);
  });

  it("reports a timeout when an upload's response body stalls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-stall-"));
    const file = path.join(dir, "receipt.txt");
    writeFileSync(file, "receipt");
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"data":');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const client = new BosBooksClient({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 300 });
      await expect(client.uploadMultipart("/api/files/upload", file)).rejects.toMatchObject({
        exitCode: ExitCode.NETWORK,
        message: expect.stringMatching(/timed out.*The change may have been made/),
      });
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
