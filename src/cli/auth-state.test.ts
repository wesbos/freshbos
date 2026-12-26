import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  createSecondBusiness,
  createTestApp,
  TEST_BUSINESS,
  TEST_OWNER,
} from "../server/test-utils";
import type { FetchLike } from "./client";
import type { CliProfile } from "./config";
import { runCli } from "./index";
import { ExitCode } from "./types";
import type { IoStreams } from "./types";

type App = ReturnType<typeof createTestApp>;

const ORIGIN = "https://books.example.com";
const OTHER_ORIGIN = "https://other.example.com";
const LOGIN = ["auth", "login", "--identifier", TEST_OWNER.email, "--password-stdin"];

let apps: App[] = [];
let dir = "";
let configPath = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-auth-"));
  configPath = path.join(dir, "config.json");
});

afterEach(() => {
  while (apps.length) apps.pop()!.close();
  apps = [];
  rmSync(dir, { recursive: true, force: true });
});

async function setUp(app: App, owner = TEST_OWNER): Promise<App> {
  apps.push(app);
  const res = await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return app;
}

function saveProfile(profile: CliProfile): void {
  writeFileSync(
    configPath,
    JSON.stringify({ version: 1, activeProfile: "default", profiles: { default: profile } }),
    { mode: 0o600 },
  );
}

function savedProfile(): CliProfile {
  return JSON.parse(readFileSync(configPath, "utf-8")).profiles.default;
}

async function mintToken(app: App): Promise<string> {
  const res = await app.request("POST", "/api/auth/tokens", { name: "saved" });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.token;
}

async function cli(
  target: App | FetchLike,
  argv: string[],
  opts: { stdin?: string; otpPrompt?: string } = {},
) {
  let stdout = "";
  let stderr = "";
  const io: IoStreams = {
    stdout: (chunk) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    stdinText: async () => opts.stdin ?? `${TEST_OWNER.password}\n`,
    isStdoutTty: false,
    isStdinTty: opts.otpPrompt !== undefined,
    promptSecret: async () => opts.otpPrompt ?? "",
  };
  const fetchImpl: FetchLike =
    typeof target === "function" ? target : (url, init) => target.app.request(url, init);
  const code = await runCli(argv, { configPath, fetchImpl, io, env: {} });
  return { code, stdout, stderr };
}

function totp(base32: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function enableTwoFactor(app: App): Promise<{ secret: string; backupCodes: string[] }> {
  const enabled = await app.request("POST", "/api/auth/two-factor/enable", {
    password: TEST_OWNER.password,
  });
  expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
  const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
  const confirmed = await app.request("POST", "/api/auth/two-factor/verify-totp", {
    code: totp(secret),
  });
  expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
  return { secret, backupCodes: enabled.json.backupCodes };
}

const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const SESSION_COOKIE = { "Set-Cookie": "bosbooks_session=temp; Path=/" };

describe("CLI sign-in, sign-out and health state against the real server", () => {
  it("keeps the saved token when a two-factor account signs in without a valid code", async () => {
    const app = await setUp(createTestApp());
    const token = await mintToken(app);
    await enableTwoFactor(app);
    const profile = { url: ORIGIN, token };
    saveProfile(profile);

    const missing = await cli(app, LOGIN);
    expect(missing.code).toBe(ExitCode.AUTH);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("--otp");
    expect(missing.stderr).toContain("config set token -");
    expect(savedProfile()).toEqual(profile);

    const wrong = await cli(app, [...LOGIN, "--otp", "000000"]);
    expect(wrong.code).toBe(ExitCode.AUTH);
    expect(savedProfile()).toEqual(profile);
    expect((await cli(app, ["clients", "list"])).code).toBe(ExitCode.OK);
  });

  it("finishes a two-factor sign-in with an authenticator code, a backup code or the prompt", async () => {
    const app = await setUp(createTestApp());
    const { secret, backupCodes } = await enableTwoFactor(app);
    const login = ["--url", ORIGIN, ...LOGIN];

    const minted = await cli(app, [...login, "--mint-token", "cli", "--otp", totp(secret)]);
    expect(minted.code, minted.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(minted.stdout)).toMatchObject({
      authMethod: "bearer",
      user: TEST_OWNER.email,
    });
    expect(savedProfile().token).toBeTruthy();
    expect((await cli(app, ["clients", "list"])).code).toBe(ExitCode.OK);

    for (const attempt of [
      { argv: [...login, "--otp", backupCodes[0]!], opts: {} },
      { argv: login, opts: { otpPrompt: backupCodes[1]! } },
    ]) {
      const res = await cli(app, attempt.argv, attempt.opts);
      expect(res.code, res.stderr).toBe(ExitCode.OK);
      expect(savedProfile().cookie).toContain("bosbooks_session=");
      expect((await cli(app, ["clients", "list"])).code).toBe(ExitCode.OK);
    }
  });

  it("saves the business for a user who belongs only to a second business", async () => {
    const first = await setUp(createTestApp());
    const second = createSecondBusiness(first);
    const owner = { ...TEST_OWNER, email: "second@example.com" };
    await setUp(second, owner);
    const login = ["--url", ORIGIN, "auth", "login", "-u", owner.email, "--password-stdin"];

    for (const extra of [["--mint-token", "cli"], []]) {
      const res = await cli(first, [...login, ...extra]);
      expect(res.code, res.stderr).toBe(ExitCode.OK);
      expect(savedProfile().business).toBe(second.businessId);
      const session = await cli(first, ["auth", "session"]);
      expect(JSON.parse(session.stdout)).toMatchObject({ authenticated: true });
      const list = await cli(first, ["clients", "list"]);
      expect(list.code, list.stderr).toBe(ExitCode.OK);
    }
  });

  it("fails and keeps the profile when the server mints no token or starts no session", async () => {
    const profile = { url: ORIGIN, token: "working" };
    for (const sendsCookie of [true, false]) {
      saveProfile(profile);
      const calls: string[] = [];
      const res = await cli(
        async (url) => {
          calls.push(new URL(url).pathname);
          return url.endsWith("/login") && sendsCookie
            ? jsonRes({ ok: true, authenticated: true }, 200, SESSION_COOKIE)
            : jsonRes({ ok: true, authenticated: true });
        },
        [...LOGIN, "--mint-token", "cli"],
      );
      expect(res.code).toBe(ExitCode.ERROR);
      expect(res.stdout).toBe("");
      expect(savedProfile()).toEqual(profile);
      expect(calls.includes("/api/auth/logout")).toBe(sendsCookie);
    }
  });

  it("warns when the temporary session could not be signed out", async () => {
    const res = await cli(
      async (url) => {
        if (url.endsWith("/login"))
          return jsonRes({ ok: true, authenticated: true }, 200, SESSION_COOKIE);
        if (url.endsWith("/tokens")) return jsonRes({ token: "minted" }, 201);
        return jsonRes({ error: "logout failed" }, 500);
      },
      ["--url", ORIGIN, ...LOGIN, "--mint-token", "cli"],
    );
    expect(res.code).toBe(ExitCode.OK);
    expect(res.stderr).toContain("still active");
    expect(savedProfile().token).toBe("minted");
  });

  it("saves no session that the server did not confirm", async () => {
    const profile = { url: ORIGIN, token: "working" };
    saveProfile(profile);
    for (const [login, verify] of [
      [{ ok: true, authenticated: false }, {}],
      [
        { ok: true, twoFactorRequired: true },
        { ok: true, twoFactorRequired: true },
      ],
      [{ ok: true, authenticated: false, switchBusiness: "biz\r\nX: y" }, {}],
      [{ ok: true, authenticated: false, switchBusiness: "biz\u001b[2J" }, {}],
    ]) {
      const res = await cli(
        async (url) => jsonRes(url.endsWith("/login") ? login : verify, 200, SESSION_COOKIE),
        [...LOGIN, "--otp", "123456"],
      );
      expect(res.code, JSON.stringify(login)).toBe(ExitCode.ERROR);
      expect(res.stderr).toContain("The saved profile was not changed");
      expect(savedProfile()).toEqual(profile);
    }
  });

  it("signs out a session that it neither saves nor uses", async () => {
    const app = await setUp(createTestApp());
    const calls: string[] = [];
    let cookie = "";
    const res = await cli(
      async (url, init) => {
        calls.push(new URL(url).pathname);
        const answer = await app.app.request(url, init);
        if (url.endsWith("/login")) cookie = answer.headers.getSetCookie()[0]!.split(";")[0]!;
        return answer;
      },
      ["--url", ORIGIN, ...LOGIN, "--no-save"],
    );
    expect(res.code, res.stderr).toBe(ExitCode.OK);
    expect(calls).toEqual(["/api/auth/login", "/api/auth/logout"]);
    const session = await cli(app, ["--url", ORIGIN, "--cookie", cookie, "auth", "session"]);
    expect(JSON.parse(session.stdout).authenticated).toBe(false);
  });

  it("shows a new token in every format, and only the token with -q", async () => {
    const app = await setUp(createTestApp());
    expect((await cli(app, ["--url", ORIGIN, ...LOGIN])).code).toBe(ExitCode.OK);
    const create = ["auth", "tokens", "create", "--name", "ci"];
    const mint = [...LOGIN, "--mint-token", "ci", "--no-save"];
    for (const argv of [create, mint]) {
      const tokens = new Set<string>();
      for (const format of ["table", "csv", "json", "jsonl", "raw", "ids"]) {
        const res = await cli(app, [...argv, "-f", format]);
        expect(res.code, res.stderr).toBe(ExitCode.OK);
        const token = /fbos_[\w-]{20,}/.exec(res.stdout)?.[0];
        expect(token, `${argv.join(" ")} ${format}`).toBeTruthy();
        tokens.add(token!);
      }
      expect(tokens.size).toBe(6);
      const quiet = (await cli(app, [...argv, "-q"])).stdout;
      expect(quiet).toMatch(/^fbos_[\w-]+\n$/);
      const session = await cli(app, ["--token", quiet.trim(), "auth", "session"]);
      expect(JSON.parse(session.stdout).authenticated).toBe(true);
    }
  });

  it("checks that the profile can be saved before it signs in", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    chmodSync(dir, 0o500);
    try {
      let calls = 0;
      const res = await cli(async () => {
        calls++;
        return jsonRes({});
      }, ["--url", ORIGIN, ...LOGIN, "--mint-token", "ci"]);
      expect(res.code).toBe(ExitCode.ERROR);
      expect(res.stderr).toContain(dir);
      expect(calls).toBe(0);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("doctor exits with 0 only when it prints ok:true", async () => {
    const healthy = { ok: true, authenticated: true };
    for (const [flags, health, code] of [
      [[], healthy, ExitCode.USAGE],
      [["--url", "not a url"], healthy, ExitCode.USAGE],
      [["--url", ORIGIN], new Error("down"), ExitCode.NETWORK],
      [["--url", ORIGIN], { ok: false }, ExitCode.NETWORK],
      [["--url", ORIGIN, "--token", "t"], { text: "<html>" }, ExitCode.NETWORK],
      [["--url", ORIGIN, "--token", "t"], healthy, ExitCode.OK],
    ] as const) {
      const res = await cli(async () => {
        if (health instanceof Error) throw health;
        return jsonRes(health);
      }, [...flags, "doctor"]);
      expect(res.code, res.stdout).toBe(code);
      expect(JSON.parse(res.stdout).ok).toBe(code === ExitCode.OK);
    }
  });

  it("quotes the profile name in the command that removes its token", async () => {
    for (const [name, quoted] of [
      ["work", "work"],
      ["my books; ls", "'my books; ls'"],
      ["it's", String.raw`'it'\''s'`],
    ] as const) {
      writeFileSync(
        configPath,
        JSON.stringify({ profiles: { [name]: { url: ORIGIN, token: "t" } } }),
        { mode: 0o600 },
      );
      const res = await cli(async () => jsonRes({ ok: true }), ["-p", name, "auth", "logout"]);
      expect(JSON.parse(res.stdout).note).toContain(`config unset token --profile ${quoted}\``);
    }
  });

  it("doctor fails for a rejected credential and passes without one", async () => {
    const app = await setUp(createTestApp());
    const bad = await cli(app, ["--url", ORIGIN, "--token", "not-a-token", "doctor"]);
    expect(bad.code).toBe(ExitCode.AUTH);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, authenticated: false });

    const none = await cli(app, ["--url", ORIGIN, "doctor"]);
    expect(none.code).toBe(ExitCode.OK);
    expect(JSON.parse(none.stdout)).toMatchObject({ ok: true, authenticated: false });
  });

  it.skipIf(process.getuid?.() === 0)(
    "logout says so when it cannot clear the cookie",
    async () => {
      const app = await setUp(createTestApp());
      expect((await cli(app, ["--url", ORIGIN, ...LOGIN])).code).toBe(ExitCode.OK);
      chmodSync(dir, 0o500);
      const res = await cli(app, ["auth", "logout"]);
      chmodSync(dir, 0o700);
      expect(res.code).toBe(ExitCode.ERROR);
      expect(res.stderr).toMatch(
        /The server signed out this session, but its cookie is still saved/,
      );
    },
  );

  it("logout ends and clears only the cookie it sent, and says that a saved token still works", async () => {
    const app = await setUp(createTestApp());
    const token = await mintToken(app);
    expect((await cli(app, ["--url", ORIGIN, ...LOGIN])).code).toBe(ExitCode.OK);
    const cookie = savedProfile().cookie!;

    const elsewhere = await cli(app, ["--url", OTHER_ORIGIN, "auth", "logout"]);
    expect(elsewhere.code, elsewhere.stderr).toBe(ExitCode.OK);
    expect(JSON.parse(elsewhere.stdout)).toMatchObject({ signedOut: false });
    expect(savedProfile().cookie).toBe(cookie);

    saveProfile({ url: ORIGIN, cookie, token });
    const res = await cli(app, ["auth", "logout"]);
    expect(res.code, res.stderr).toBe(ExitCode.OK);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ signedOut: true, tokenSaved: true });
    expect(out.note).toContain("still works");
    expect(out.note).toContain("bosbooks config unset token");
    expect(out.note).toContain("bosbooks auth tokens revoke");
    expect(savedProfile()).toEqual({ url: ORIGIN, token });

    const oldSession = await cli(app, ["--cookie", cookie, "auth", "session"]);
    expect(JSON.parse(oldSession.stdout).authenticated).toBe(false);
    expect((await cli(app, ["clients", "list"])).code).toBe(ExitCode.OK);
  });

  it("downloads a backup with the grant that `backups authorize` returns by default", async () => {
    const app = await setUp(createTestApp());
    expect((await cli(app, ["--url", ORIGIN, ...LOGIN])).code).toBe(ExitCode.OK);
    const authorized = await cli(app, ["backups", "authorize", "--password-stdin", "-q"]);
    expect(authorized.code, authorized.stderr).toBe(ExitCode.OK);
    const grant = authorized.stdout.trim();
    const target = path.join(dir, "backup.sql");
    const res = await cli(app, ["backups", "download", `--grant=${grant}`, "-o", target]);
    expect(res.code, res.stderr).toBe(ExitCode.OK);
    expect(readFileSync(target).byteLength).toBeGreaterThan(0);
  });

  it("keeps joiners in uploaded file names from upload to download", async () => {
    const app = await setUp(createTestApp());
    saveProfile({ url: ORIGIN, token: await mintToken(app) });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
      "base64",
    );
    for (const name of ["می\u200cخواهم.png", "क\u094d\u200dष.png", "👨\u200d👩\u200d👧.png"]) {
      const form = new FormData();
      form.append("file", new File([png], name, { type: "image/png" }));
      const uploaded = await app.app.request(`${ORIGIN}/api/files/upload`, {
        method: "POST",
        headers: { Cookie: app.getCookie(), Origin: ORIGIN },
        body: form,
      });
      const body = (await uploaded.json()) as Record<string, any>;
      expect(uploaded.status, JSON.stringify(body)).toBeLessThan(300);
      const id = (body.data ?? body.file ?? body).sourceId;
      const res = await cli(app, ["files", "download", id, "-o", path.join(dir, "out.png")]);
      expect(res.code, res.stderr).toBe(ExitCode.OK);
      expect(JSON.parse(res.stdout).filename).toBe(name.normalize("NFC"));
    }
  });
});
