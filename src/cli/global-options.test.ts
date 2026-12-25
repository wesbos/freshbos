import {
  chmodSync,
  closeSync,
  openSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import type { FetchLike } from "./client";
import { defaultIo, runCli } from "./index";
import { ExitCode } from "./types";
import type { IoStreams } from "./types";

const URL_FLAGS = ["--url", "https://books.example.com"];

let server: ReturnType<typeof createTestApp>;
let dir: string;
let requests: string[];
let afterRequest: (() => void) | undefined;

async function cli(argv: string[], opts: { tty?: boolean; fetchImpl?: FetchLike } = {}) {
  let stdout = "";
  let stderr = "";
  const serverFetch: FetchLike = async (url, init) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    const res = await server.app.request(url, init);
    afterRequest?.();
    return res;
  };
  const io: IoStreams = {
    stdout: (chunk) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    stdinText: async () => `${TEST_OWNER.password}\n`,
    isStdoutTty: Boolean(opts.tty),
  };
  const code = await runCli(argv, {
    configPath: path.join(dir, "config.json"),
    fetchImpl: opts.fetchImpl ?? serverFetch,
    io,
    env: {},
  });
  return { code, stdout, stderr };
}

const CREATE = ["clients", "create", "--organization", "Alpha Studio"];

async function clientCount(): Promise<number> {
  const res = await cli(["clients", "list", "--all", "-q"]);
  expect(res.code, res.stderr).toBe(ExitCode.OK);
  return res.stdout.split("\n").filter(Boolean).length;
}

beforeEach(async () => {
  server = createTestApp();
  dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-global-"));
  requests = [];
  afterRequest = undefined;
  const setup = JSON.stringify({ business: TEST_BUSINESS, owner: TEST_OWNER });
  for (const argv of [
    ["setup", "init", "-d", setup],
    ["auth", "login", "-u", TEST_OWNER.email, "--password-stdin", "--mint-token", "global"],
  ]) {
    const res = await cli([...URL_FLAGS, ...argv]);
    expect(res.code, res.stderr).toBe(ExitCode.OK);
  }
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("--output", () => {
  it("refuses a target it can't write before it sends the change", async () => {
    const readOnly = path.join(dir, "read-only");
    mkdirSync(readOnly);
    chmodSync(readOnly, 0o500);
    const targets: [string, string][] = [
      [path.join(dir, "missing", "out.json"), path.join(dir, "missing")],
      [path.join(dir, "new-folder/"), path.join(dir, "new-folder")],
      [dir, "it is a folder"],
      [path.join(dir, "config.json", "out.json"), path.join(dir, "config.json")],
      [path.join(dir, "a".repeat(300)), "ENAMETOOLONG"],
    ];
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      targets.push([path.join(readOnly, "out.json"), readOnly]);
    }
    requests = [];
    for (const [target, named] of targets) {
      const res = await cli([...CREATE, "-o", target]);
      expect(res.code, target).toBe(ExitCode.USAGE);
      expect(JSON.parse(res.stderr).error).toContain(named);
      expect(res.stderr).not.toContain(".bosbooks.tmp");
    }
    expect(requests).toEqual([]);
    expect(await clientCount()).toBe(0);
  });

  it("prints the result and says the change was made when the file can't be saved after it", async () => {
    const folder = path.join(dir, "gone");
    mkdirSync(folder);
    afterRequest = () => rmSync(folder, { recursive: true, force: true });
    const target = path.join(folder, "out.json");

    const created = await cli([...CREATE, "-o", target]);
    expect(created.code).toBe(ExitCode.ERROR);
    expect(JSON.parse(created.stdout).data.organization).toBe("Alpha Studio");
    const { error } = JSON.parse(created.stderr);
    expect(error).toContain(target);
    expect(error).toContain("The change was made");
    expect(error).not.toContain(".bosbooks.tmp");

    mkdirSync(folder);
    const listed = await cli(["clients", "list", "-o", target]);
    expect(listed.code).toBe(ExitCode.ERROR);
    expect(listed.stdout).toBe("");
    expect(listed.stderr).not.toContain("The change was made");
    afterRequest = undefined;
    expect(await clientCount()).toBe(1);
  });

  it("treats /dev/stdout like -", async () => {
    const plain = await cli(["clients", "list", "-o", "-"]);
    const device = await cli(["clients", "list", "-o", "/dev/stdout"]);
    expect(device).toEqual(plain);
    expect(JSON.parse(device.stdout)).toHaveProperty("data");
  });

  it("saves a completion script", async () => {
    const target = path.join(dir, "completion.zsh");
    const printed = await cli(["completion", "zsh"], { tty: true });
    const saved = await cli(["completion", "zsh", "-o", target]);
    expect(saved.stdout).toBe("");
    expect(readFileSync(target, "utf-8")).toBe(printed.stdout);
    expect(printed.stdout).toMatch(/^#compdef bosbooks[\s\S]*freshbos\n$/);
  });

  it("replaces an existing file and leaves no temporary file", async () => {
    const target = path.join(dir, "out.json");
    for (let i = 0; i < 2; i++) {
      expect((await cli(["clients", "list", "-o", target])).code).toBe(ExitCode.OK);
    }
    expect(JSON.parse(readFileSync(target, "utf-8"))).toHaveProperty("data");
    expect(readdirSync(dir).sort()).toEqual(["config.json", "out.json"]);
  });
});

describe("global flags", () => {
  it("refuses a blank value for every flag that takes one", async () => {
    requests = [];
    for (const [flag, long] of [
      ["-p", "--profile"],
      ["-b", "--business"],
      ["--url", "--url"],
      ["--token", "--token"],
      ["--cookie", "--cookie"],
      ["-o", "--output"],
      ["-d", "--data"],
      ["--data-file", "--data-file"],
      ["-s", "--set"],
      ["--fields", "--fields"],
    ] as const) {
      for (const blank of ["", "  "]) {
        const res = await cli([flag, blank, ...CREATE]);
        expect(res.code, flag).toBe(ExitCode.USAGE);
        expect(JSON.parse(res.stderr).error).toBe(`${long} is blank. Pass a value or leave it out`);
      }
    }
    for (const command of [["doctor"], ["commands"], ["config", "get"]]) {
      expect((await cli(["-b", "", ...command])).code).toBe(ExitCode.USAGE);
    }
    expect(requests).toEqual([]);
  });

  it("refuses a flag in the place of a missing value", async () => {
    requests = [];
    for (const [flags, long] of [
      [["-o", "--dry-run"], "--output"],
      [["-qo", "--dry-run"], "--output"],
      [["--fields", "--dry-run"], "--fields"],
      [["-o", "--business=other"], "--output"],
      [["-d", "--dry-run"], "--data"],
      [["--data-file", "--dry-run"], "--data-file"],
      [["-s", "--dry-run"], "--set"],
      [["-b", "--dry-run"], "--business"],
      [["-p", "-q"], "--profile"],
      [["--token", "--dry-run"], "--token"],
      [["--email", "--phone"], "--email"],
      [["--email", "-o", path.join(dir, "out.json"), "--phone"], "--email"],
    ] as const) {
      for (const argv of [
        [...CREATE, ...flags],
        [...flags, ...CREATE],
      ]) {
        const res = await cli(argv);
        expect(res.code, argv.join(" ")).toBe(ExitCode.USAGE);
        if (argv[0] === "clients" && !res.stderr.includes("argument missing")) {
          expect(JSON.parse(res.stderr).error).toContain(`${long} has no value`);
        }
      }
    }
    expect(requests).toEqual([]);
    expect(await clientCount()).toBe(0);

    for (const flags of [
      ["-o", "-"],
      ["-o", "./--odd"],
      ["--output=--odd"],
      ["--email=-x@example.com"],
      ["--phone", "-5"],
      ["-s", "note=-x"],
    ]) {
      const res = await cli([...CREATE, "--dry-run", ...flags]);
      expect(res.code, `${flags.join(" ")} ${res.stderr}`).toBe(ExitCode.OK);
      expect(JSON.parse(res.stdout).dryRun).toBe(true);
    }
  });

  it("does not take an option's value for a request for the version", async () => {
    const before = requests.length;
    for (const argv of [
      ["clients", "create", "--organization", "-V8 Motors"],
      ["clients", "create", "--organization", "Alpha", "--note", "--version"],
      ["-p", "-V", "clients", "list"],
      ["-p", "business", "clients", "create", "--organization", "-V8 Motors"],
      ["clients", "create", "--organization", "Alpha", "--note", "-token was reset"],
    ]) {
      const res = await cli(argv);
      expect(res.code, argv.join(" ")).toBe(ExitCode.USAGE);
      expect(res.stderr).toContain("looks like a flag");
      expect(res.stdout).toBe("");
    }
    expect(requests).toHaveLength(before);
    for (const argv of [["-V"], ["--version"], ["-f", "json", "--version"], ["clients", "-V"]]) {
      const res = await cli(argv);
      expect(res.code, argv.join(" ")).toBe(ExitCode.OK);
      expect(res.stdout).toMatch(/^\d+\.\d+/);
    }
  });

  it("fails when a command name is missing", async () => {
    for (const argv of [["expenses"], ["expenses", "--data", "{}"], ["invoices", "attachments"]]) {
      const piped = await cli(argv);
      expect(piped.code, argv.join(" ")).toBe(ExitCode.USAGE);
      expect(JSON.parse(piped.stderr).error).toMatch(
        /^Unknown or missing command\. See "bosbooks \w/,
      );
      const terminal = await cli(argv, { tty: true });
      expect(terminal.code).toBe(ExitCode.USAGE);
      expect(terminal.stderr).toContain("Usage: bosbooks");
    }
    for (const argv of [[], ["--help"], ["help"], ["help", "expenses"], ["expenses", "--help"]]) {
      expect((await cli(argv)).code, argv.join(" ")).toBe(ExitCode.OK);
    }
  });

  it("refuses --fields where it would have no effect", async () => {
    const before = requests.length;
    for (const argv of [
      ["clients", "list", "-q"],
      ["clients", "list", "-f", "ids"],
      ["doctor", "-f", "raw"],
      ["commands", "-q"],
      ["invoices", "pdf", "1"],
      ["clients", "statement", "1", "--pdf"],
      ["api", "request", "POST", "/api/x", "--binary"],
    ]) {
      const res = await cli([...argv, "--fields", "sourceId"]);
      expect(res.code, argv.join(" ")).toBe(ExitCode.USAGE);
      expect(res.stderr).toContain("--fields can't be used with");
    }
    expect(requests).toHaveLength(before);
  });

  it("fails when stdout is a file that cannot take the whole output", async () => {
    const target = path.join(dir, "out.json");
    const run = async (flags: "w" | "r", argv: string[]) => {
      const fd = openSync(target, flags);
      let stderr = "";
      try {
        const code = await runCli([...argv, "-f", "json"], {
          configPath: path.join(dir, "config.json"),
          fetchImpl: async (url, init) => server.app.request(url, init),
          io: { ...defaultIo(fd), stderr: (chunk) => void (stderr += chunk), isStdoutTty: false },
          env: {},
        });
        return { code, stderr };
      } finally {
        closeSync(fd);
      }
    };
    expect(await run("w", ["clients", "list"])).toEqual({ code: ExitCode.OK, stderr: "" });
    expect(JSON.parse(readFileSync(target, "utf-8"))).toBeTruthy();
    const read = await run("r", ["clients", "list"]);
    expect(read.code).toBe(ExitCode.ERROR);
    expect(read.stderr).toMatch(/Could not write all of the output: EBADF/);
    expect(read.stderr).not.toContain("change was made");
    const saved = await run("r", [
      "api",
      "request",
      "POST",
      "/api/resources/clients",
      "--binary",
      "-o",
      `${target}.2`,
      "--data",
      '{"organization":"Beta"}',
    ]);
    expect(saved.stderr).toContain("The change was made. Don't run the command again.");
    const write = await run("r", CREATE);
    expect(write.code).toBe(ExitCode.ERROR);
    expect(write.stderr).toContain("The change was made. Don't run the command again.");
  });

  it("downloads HTML only from the commands that promise it", async () => {
    const page: FetchLike = async () =>
      new Response("<html></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    const out = path.join(dir, "out");
    for (const [argv, code] of [
      [["invoices", "pdf", "1"], ExitCode.ERROR],
      [["clients", "statement", "1", "--pdf"], ExitCode.ERROR],
      [["backups", "download", "--grant=-Ab"], ExitCode.ERROR],
      [["files", "download", "1"], ExitCode.ERROR],
      [["clients", "statement", "1", "--html"], ExitCode.OK],
      [["invoices", "print", "--ids", "1"], ExitCode.OK],
      [["api", "request", "GET", "/api/x", "--binary"], ExitCode.OK],
    ] as const) {
      const target = `${out}-${argv.join("-").replaceAll(/\W/g, "")}`;
      const res = await cli([...argv, "-o", target], { fetchImpl: page });
      expect(res.code, `${argv.join(" ")} ${res.stderr}`).toBe(code);
      expect(existsSync(target)).toBe(code === ExitCode.OK);
    }
  });

  it("keeps server text from controlling the terminal through stderr", async () => {
    const hostile = "next\u001b]0;title\u0007\u001b[2J\u009b31m\u202e\rpage";
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "Set-Cookie": "session=temp; Path=/" },
      });
    const report = await cli(["reports", "run", "audit-log"], {
      tty: true,
      fetchImpl: async () => reply({ columns: [], rows: [], nextCursor: hostile }),
    });
    const login = await cli(
      ["auth", "login", "-u", "a", "--password", "b", "--mint-token", "c", "--no-save"],
      {
        tty: true,
        fetchImpl: async (url) =>
          url.endsWith("/logout")
            ? reply({ error: hostile }, 500)
            : reply({ ok: true, authenticated: true, token: "minted" }),
      },
    );
    for (const { stderr } of [report, login]) {
      expect(stderr).toContain("page");
      expect(stderr.endsWith("\n")).toBe(true);
      expect(stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    }
  });
});
