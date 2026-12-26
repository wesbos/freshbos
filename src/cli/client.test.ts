import { execFileSync } from "node:child_process";
import { createServer, setGlobalProxyFromEnv } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
  appendFileSync,
  truncateSync,
  fstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { BosBooksClient } from "./client";
import type { ClientOptions } from "./client";
import { main } from "./index";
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
    ] as const) {
      const client = new BosBooksClient({ baseUrl, timeoutMs: 50, retry: false, fetchImpl });
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "GET"] as const) {
        const err = await client.requestJson(method, "/api/clients").catch((e: Error) => e);
        expect((err as Error).message.endsWith(warning)).toBe(unknown && method !== "GET");
      }
    }
  });

  it("warns about a TLS failure only after the secure connection is up", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-tls-"));
    const file = path.join(dir, "receipt.txt");
    writeFileSync(file, "receipt");
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const trusted = getCACertificates("default");
    const secure = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) });
    let current: Socket | undefined;
    let connections = 0;
    secure.on("request", (req, res) => {
      req.resume();
      req.once("end", () => {
        if (req.url === "/api/ok") res.end("{}");
        else current?.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      });
    });
    const garbage = createTcpServer((client) => {
      current = client;
      connections++;
      const upstream = connect((secure.address() as AddressInfo).port, "localhost");
      client.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    const plain = createServer((_req, res) => res.end("{}"));
    const listen = (server: Server) =>
      new Promise<string>((resolve) =>
        server.listen(0, "localhost", () =>
          resolve(`https://localhost:${(server.address() as AddressInfo).port}`),
        ),
      );
    try {
      await listen(secure);
      const [garbageUrl, plainUrl] = [await listen(garbage), await listen(plain)];
      const messages = async (url: string) => {
        const client = new BosBooksClient({ baseUrl: url, timeoutMs: 5_000 });
        const message = (err: Error) => err.message;
        return [
          await client.requestJson("POST", "/api/clients", { body: {} }).then(String, message),
          await client.uploadMultipart("/api/files/upload", file).then(String, message),
        ];
      };
      for (const url of [garbageUrl, plainUrl]) {
        for (const message of await messages(url)) {
          expect(message).toContain("Network error");
          expect(message).not.toContain("may have been made");
        }
      }
      setDefaultCACertificates([...trusted, readFileSync(cert, "utf-8")]);
      for (const message of await messages(garbageUrl)) {
        expect(message).toMatch(/Network error.*The change may have been made/s);
      }
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => warnings.push(warning);
      process.on("warning", onWarning);
      connections = 0;
      const client = new BosBooksClient({ baseUrl: garbageUrl!, timeoutMs: 5_000 });
      for (let i = 0; i < 12; i++) await client.uploadMultipart("/api/ok", file);
      await expect(client.uploadMultipart("/api/files/upload", file)).rejects.toThrow(
        /ERR_SSL_.*The change may have been made/s,
      );
      await new Promise(setImmediate);
      process.off("warning", onWarning);
      expect(connections).toBe(1);
      expect(warnings).toEqual([]);
    } finally {
      setDefaultCACertificates(trusted);
      secure.close();
      garbage.close();
      plain.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives no such warning when the request could not be sent", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-unsent-"));
    const file = path.join(dir, "receipt.txt");
    writeFileSync(file, "receipt");
    const accept = async (onSocket: (socket: Socket) => void) => {
      const server = createTcpServer((socket) => onSocket(socket.on("error", () => undefined)));
      await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
      return { server, port: (server.address() as AddressInfo).port };
    };
    const drops = await accept((socket) => socket.once("data", () => socket.destroy()));
    const hangs = await accept((socket) => socket.resume());
    const proxy = await accept((socket) =>
      socket.once("data", () => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")),
    );
    const closed = await accept(() => undefined);
    await new Promise((resolve) => closed.server.close(resolve));
    const messages = async (url: string) => {
      const client = new BosBooksClient({ baseUrl: url, timeoutMs: 500 });
      const message = (err: Error) => err.message;
      return [
        await client.requestJson("POST", "/api/clients", { body: {} }).then(String, message),
        await client.uploadMultipart("/api/files/upload", file).then(String, message),
      ];
    };
    try {
      for (const url of [
        `https://localhost:${drops.port}`,
        `https://localhost:${hangs.port}`,
        `http://localhost:${closed.port}`,
        "https://redirect.invalid",
      ]) {
        for (const message of await messages(url)) {
          expect(message).toMatch(/^(Network error reaching \S+: \S|Request timed out)/);
          expect(message).not.toContain("may have been made");
        }
      }
      const restore = setGlobalProxyFromEnv({ https_proxy: `http://localhost:${proxy.port}` });
      try {
        for (const message of await messages("https://books.example.com")) {
          expect(message).toMatch(/Network error.*407/);
          expect(message).not.toContain("may have been made");
        }
      } finally {
        restore();
      }
      for (const message of await messages(`http://localhost:${drops.port}`)) {
        expect(message).toContain("The change may have been made.");
      }
    } finally {
      for (const { server } of [drops, hangs, proxy]) server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads the size that it announced when the file grows meanwhile", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-growing-"));
    const file = path.join(dir, "export.csv");
    writeFileSync(file, "a,b\n1,2\n");
    const sizes: Array<[number, number]> = [];
    const client = new BosBooksClient({
      baseUrl,
      fetchImpl: async (_url, init) => {
        appendFileSync(file, "3,4\n");
        const { byteLength } = await new Response(init?.body).arrayBuffer();
        sizes.push([byteLength, Number(new Headers(init?.headers).get("Content-Length"))]);
        return Response.json({});
      },
    });
    await client.uploadRaw("POST", "/api/projects/1/files", file);
    await client.uploadMultipart("/api/files/upload", file);
    expect(sizes[0]).toEqual([8, 8]);
    expect(sizes[1]![0]).toBe(sizes[1]![1]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops at once when a file shrinks or an empty file grows during an upload", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-shrinking-"));
    const file = path.join(dir, "export.csv");
    let change: () => void = () => undefined;
    const received: number[] = [];
    const server = createServer((req, res) => {
      let size = 0;
      req.on("data", (chunk: Buffer) => (size += chunk.byteLength));
      req.on("error", () => undefined);
      req.on("end", () => {
        received.push(size);
        res.end("{}");
      });
    });
    server.on("connection", () => change());
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    const client = () => new BosBooksClient({ baseUrl: url, timeoutMs: 5_000 });
    const uploads = [
      () => client().uploadRaw("POST", "/api/projects/1/files", file),
      () => client().uploadMultipart("/api/files/upload", file),
    ];
    try {
      for (const upload of uploads) {
        writeFileSync(file, Buffer.alloc(3_000_000));
        change = () => truncateSync(file, 1_000);
        await expect(upload()).rejects.toMatchObject({
          exitCode: ExitCode.ERROR,
          message: expect.stringMatching(/export\.csv" got smaller while .* may have been made/),
        });
      }
      expect(received).toEqual([]);
      writeFileSync(file, "");
      change = () => writeFileSync(file, "late");
      await uploads[0]!();
      expect(received).toEqual([0]);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads the file that it measured when another file takes its place", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-replaced-"));
    const file = path.join(dir, "export.csv");
    const bodies: string[] = [];
    const client = new BosBooksClient({
      baseUrl,
      fetchImpl: async (_url, init) => {
        writeFileSync(`${file}.new`, "a new and longer export\n");
        renameSync(`${file}.new`, file);
        bodies.push(await new Response(init?.body).text());
        rmSync(file);
        return Response.json({});
      },
    });
    writeFileSync(file, "old export\n");
    await client.uploadRaw("POST", "/api/projects/1/files", file);
    writeFileSync(file, "old export\n");
    await client.uploadMultipart("/api/files/upload", file);
    expect(bodies[0]).toBe("old export\n");
    expect(bodies[1]).toContain("\r\n\r\nold export\n\r\n--");
    rmSync(dir, { recursive: true, force: true });
  });

  it("blames the file, not the network, when a read fails during an upload", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-fault-"));
    const file = path.join(dir, "export.csv");
    writeFileSync(file, "a,b\n");
    const probe = await open(file);
    const eio = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    const read = vi.spyOn(Object.getPrototypeOf(probe), "read").mockRejectedValue(eio);
    await probe.close();
    const server = createServer((req) => req.on("error", () => undefined).resume());
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const { port } = server.address() as AddressInfo;
    const client = new BosBooksClient({ baseUrl: `http://localhost:${port}`, timeoutMs: 5_000 });
    try {
      for (const upload of [
        () => client.uploadMultipart("/api/files/upload", file),
        () => client.uploadRaw("POST", "/api/projects/1/files", file),
      ]) {
        await expect(upload()).rejects.toMatchObject({
          exitCode: ExitCode.ERROR,
          message: expect.stringMatching(/^Cannot read upload file .*export\.csv": EIO/),
        });
      }
    } finally {
      read.mockRestore();
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("closes the file after every upload", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-closed-"));
    const file = path.join(dir, "export.csv");
    writeFileSync(file, Buffer.alloc(300_000));
    const openCount = () =>
      readdirSync("/dev/fd").filter((fd) => {
        try {
          return fstatSync(Number(fd)).size === 300_000;
        } catch {
          return false;
        }
      }).length;
    const early = createServer((_req, res) => res.writeHead(413).end("{}"));
    await new Promise<void>((resolve) => early.listen(0, "localhost", resolve));
    const { port } = early.address() as AddressInfo;
    try {
      for (const [url, token] of [
        [`http://localhost:${port}`, "t"],
        ["http://localhost:9", "t"],
        ["http://localhost:9", "caf\u00e9-\u20ac"],
      ]) {
        const client = new BosBooksClient({ baseUrl: url!, token, timeoutMs: 5_000 });
        await expect(client.uploadMultipart("/api/files/upload", file)).rejects.toThrow();
        await expect(client.uploadRaw("POST", "/api/projects/1/files", file)).rejects.toThrow();
        await vi.waitFor(() => expect(openCount()).toBe(0));
      }
    } finally {
      early.closeAllConnections();
      early.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says that a file may be too large when the server stops reading it", async () => {
    const code = "EPIPE";
    const cause = Object.assign(new Error("write EPIPE"), { code, syscall: "write" });
    for (const refused of [cause, new TypeError("fetch failed", { cause })]) {
      const client = new BosBooksClient({
        baseUrl,
        fetchImpl: async () => {
          throw refused;
        },
      });
      await expect(client.requestJson("POST", "/api/files/upload")).rejects.toThrow(
        /EPIPE\)?\. The server closed .* may be too large\. The change may have been made/,
      );
    }
  });

  it("ends the process after a timeout even when a connection hangs", async () => {
    const sockets: Socket[] = [];
    const server = createTcpServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const { port } = server.address() as AddressInfo;
    let stderr = "";
    const flushed = (chunk: unknown, done?: unknown) => {
      stderr += String(chunk);
      if (typeof done === "function") done();
      return true;
    };
    vi.stubEnv("BOSBOOKS_CONFIG", path.join(tmpdir(), "bosbooks-none", "config.json"));
    vi.spyOn(process.stderr, "write").mockImplementation(flushed as typeof process.stderr.write);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      const url = `https://localhost:${port}`;
      await main(["clients", "list", "--url", url, "--token", "t", "--timeout", "200"]);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(ExitCode.NETWORK));
      expect(stderr).toContain("Request timed out");
    } finally {
      process.exitCode = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  it.skipIf(process.getuid?.() === 0)("refuses an upload file it cannot read", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-unreadable-"));
    const file = path.join(dir, "receipt.txt");
    writeFileSync(file, "receipt", { mode: 0o000 });
    const client = new BosBooksClient({ baseUrl: "http://localhost:9" });
    await expect(client.uploadMultipart("/api/files/upload", file)).rejects.toMatchObject({
      exitCode: ExitCode.USAGE,
      message: expect.stringMatching(/^Cannot read upload file/),
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a web page where a file should be", async () => {
    const page = async () =>
      new Response("<html>Sign in</html>", { headers: { "Content-Type": "text/HTML" } });
    const client = new BosBooksClient({ baseUrl, fetchImpl: page });
    const err = (method: "GET" | "POST") =>
      client.requestBinary(method, "/api/x").catch((e: Error) => e.message);
    expect(await err("GET")).toMatch(/web page, not a file\. Is this a BosBooks server\?$/);
    expect(await err("POST")).toMatch(/The change may have been made\. Check before you retry\.$/);
    expect(await client.requestBinary("GET", "/api/x", { allowHtml: true })).toMatchObject({
      contentType: "text/HTML",
    });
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
