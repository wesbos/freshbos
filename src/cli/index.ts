import { Command, CommanderError, Option } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildRequestBody } from "./body";
import type { FetchLike } from "./client";
import { BosBooksClient } from "./client";
import { COMMAND_REGISTRY } from "./commands";
import { defaultConfigPath, resolveConnection } from "./config";
import { renderResult, resolveOutputFormat } from "./output";
import type {
  CommandDef,
  CommandGroup,
  ExitCodeValue,
  GlobalOptions,
  IoStreams,
  OptionSpec,
  OutputFormat,
} from "./types";
import { CliError, ExitCode } from "./types";

function readCliVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const CLI_VERSION = readCliVersion();

export type CommandCatalogEntry = {
  command: string;
  summary: string;
  mutating: boolean;
  args: readonly { name: string; required: boolean; variadic: boolean; description: string }[];
  options: readonly {
    name: string;
    alias?: string;
    type: string;
    required: boolean;
    choices?: readonly string[];
    description: string;
  }[];
  endpoints: readonly { method: string; path: string }[];
};

export function collectCommandCatalog(
  groups: readonly CommandGroup[],
  prefix: readonly string[] = [],
): CommandCatalogEntry[] {
  const entries: CommandCatalogEntry[] = [];
  for (const g of groups) {
    const nextPrefix = [...prefix, g.name];
    for (const c of g.commands) {
      entries.push({
        command: [...nextPrefix, c.name].join(" "),
        summary: c.summary,
        mutating: Boolean(c.mutating),
        args: (c.args ?? []).map((a) => ({
          name: a.name,
          required: Boolean(a.required),
          variadic: Boolean(a.variadic),
          description: a.description,
        })),
        options: (c.options ?? []).map((o) => ({
          name: o.name,
          alias: o.alias,
          type: o.type,
          required: Boolean(o.required),
          choices: o.choices,
          description: o.description,
        })),
        endpoints: (c.endpoints ?? []).map((e) => ({ method: e.method, path: e.path })),
      });
    }
    if (g.subgroups) {
      entries.push(...collectCommandCatalog(g.subgroups, nextPrefix));
    }
  }
  return entries;
}

const EXIT_CODES_HELP = `
Exit codes:
  ${ExitCode.OK}  Success
  ${ExitCode.ERROR}  Server or unexpected error
  ${ExitCode.USAGE}  Invalid arguments or validation error (HTTP 400/422)
  ${ExitCode.AUTH}  Authentication required or rejected (HTTP 401)
  ${ExitCode.FORBIDDEN}  Permission denied (HTTP 403)
  ${ExitCode.NOT_FOUND}  Resource not found (HTTP 404)
  ${ExitCode.CONFLICT}  Conflict / precondition failed (HTTP 409)
  ${ExitCode.RATE_LIMIT}  Rate limit exceeded (HTTP 429)
  ${ExitCode.NETWORK}  Network error reaching BosBooks server`;

function collectArray(value: string, prev: string[]): string[] {
  return [...prev, value];
}

function parseNumberOption(raw: string, flagName: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new CliError(`Invalid number "${raw}" for --${flagName}`, ExitCode.USAGE);
  }
  return n;
}

function parseJsonOption(raw: string, flagName: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CliError(`Invalid JSON for --${flagName}: ${(err as Error).message}`, ExitCode.USAGE);
  }
}

function extractGlobalOptions(raw: Record<string, unknown>): GlobalOptions {
  const fieldsRaw = raw.fields as string | undefined;
  return {
    url: raw.url as string | undefined,
    token: raw.token as string | undefined,
    cookie: raw.cookie as string | undefined,
    business: raw.business as string | undefined,
    profile: raw.profile as string | undefined,
    format: raw.format as OutputFormat | undefined,
    fields: fieldsRaw
      ? fieldsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    includeRaw: Boolean(raw.includeRaw),
    dryRun: Boolean(raw.dryRun),
    quiet: Boolean(raw.quiet),
    output: raw.output as string | undefined,
    data: raw.data as string | undefined,
    dataFile: raw.dataFile as string | undefined,
    set: Array.isArray(raw.set) ? (raw.set as string[]) : [],
    help: false,
    version: false,
    verbose: Boolean(raw.verbose),
    noColor: raw.color === false,
  };
}

function addSpecOption(cmd: Command, spec: OptionSpec): string {
  const prefix = spec.alias ? `-${spec.alias}, ` : "";
  const valTag = spec.valueName ?? (spec.choices ? spec.choices.join("|") : spec.type);

  if (spec.type === "boolean") {
    const pos = new Option(`${prefix}--${spec.name}`, spec.description);
    if (spec.default !== undefined) pos.default(spec.default);
    cmd.addOption(pos);
    // Register matching --no-<name> negation option for every boolean flag.
    cmd.addOption(new Option(`--no-${spec.name}`).hideHelp());
    return pos.attributeName();
  }

  const opt = new Option(`${prefix}--${spec.name} <${valTag}>`, spec.description);
  if (spec.required) opt.makeOptionMandatory(true);
  if (spec.choices) opt.choices([...spec.choices]);

  if (spec.type === "number") {
    opt.argParser((v) => parseNumberOption(v, spec.name));
    if (spec.default !== undefined) opt.default(spec.default);
  } else if (spec.type === "json") {
    opt.argParser((v) => parseJsonOption(v, spec.name));
  } else if (spec.type === "array") {
    opt.argParser(collectArray).default([]);
  } else if (spec.default !== undefined) {
    opt.default(spec.default);
  }

  cmd.addOption(opt);
  return opt.attributeName();
}

export type RunCliDeps = {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  fetchImpl?: FetchLike;
  io?: IoStreams;
  registry?: readonly CommandGroup[];
};

function defaultIo(): IoStreams {
  return {
    stdout: (chunk) => {
      process.stdout.write(chunk);
    },
    stderr: (chunk) => {
      process.stderr.write(chunk);
    },
    stdinText: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return Buffer.concat(chunks).toString("utf-8");
    },
    isStdoutTty: Boolean(process.stdout.isTTY),
  };
}

function registerLeafCommand(
  parent: Command,
  def: CommandDef,
  pathPrefix: readonly string[],
  runtime: {
    env: NodeJS.ProcessEnv;
    configPath: string;
    fetchImpl?: FetchLike;
    io: IoStreams;
    registry: readonly CommandGroup[];
  },
): void {
  const cmd = parent.command(def.name).description(def.description ?? def.summary);
  if (def.aliases && def.aliases.length > 0) cmd.aliases([...def.aliases]);

  for (const a of def.args ?? []) {
    const label = a.variadic ? `${a.name}...` : a.name;
    cmd.argument(a.required ? `<${label}>` : `[${label}]`, a.description);
  }

  const attrMap: Array<{ spec: OptionSpec; attr: string }> = [];
  for (const spec of def.options ?? []) {
    attrMap.push({ spec, attr: addSpecOption(cmd, spec) });
  }

  const footerParts: string[] = [];
  if (def.endpoints && def.endpoints.length > 0) {
    footerParts.push(
      `API endpoints:\n${def.endpoints.map((e) => `  ${e.method.padEnd(6)} ${e.path}`).join("\n")}`,
    );
  }
  if (def.examples && def.examples.length > 0) {
    footerParts.push(`Examples:\n${def.examples.map((ex) => `  ${ex}`).join("\n")}`);
  }
  if (footerParts.length > 0) {
    cmd.addHelpText("after", `\n${footerParts.join("\n\n")}`);
  }

  const fullPath = [...pathPrefix, def.name];
  cmd.action(async (...actionArgs: unknown[]) => {
    const commandInstance = actionArgs[actionArgs.length - 1] as Command;
    const rawOpts = commandInstance.optsWithGlobals<Record<string, unknown>>();
    const global = extractGlobalOptions(rawOpts);

    const options: Record<string, unknown> = {};
    for (const { spec, attr } of attrMap) {
      const val = rawOpts[attr];
      if (spec.type === "array") {
        if (Array.isArray(val) && val.length > 0) options[spec.name] = val;
      } else if (val !== undefined) {
        options[spec.name] = val;
      }
    }

    const args: Record<string, string | string[] | undefined> = {};
    const positionals: string[] = [];
    const argSpecs = def.args ?? [];
    for (let i = 0; i < argSpecs.length; i++) {
      const spec = argSpecs[i]!;
      const val = actionArgs[i] as string | string[] | undefined;
      args[spec.name] = val;
      if (Array.isArray(val)) positionals.push(...val);
      else if (typeof val === "string") positionals.push(val);
    }

    const conn = resolveConnection(runtime.configPath, global, runtime.env);
    const format = resolveOutputFormat(global, conn.format, runtime.io.isStdoutTty);

    const client = new BosBooksClient({
      baseUrl: conn.url,
      token: conn.token,
      cookie: conn.cookie,
      business: conn.business,
      dryRun: global.dryRun,
      verbose: global.verbose,
      fetchImpl: runtime.fetchImpl,
      onLog: (line) => runtime.io.stderr(`${line}\n`),
    });

    const result = await def.run({
      args,
      positionals,
      options,
      global,
      client,
      configPath: runtime.configPath,
      io: runtime.io,
      registry: [...runtime.registry],
      commandPath: fullPath,
      resolveBody: (extra) => buildRequestBody(global, runtime.io.stdinText, extra),
    });

    if (result) {
      renderResult(result, format, global, runtime.io);
    }
  });
}

function registerGroup(
  parent: Command,
  group: CommandGroup,
  pathPrefix: readonly string[],
  runtime: {
    env: NodeJS.ProcessEnv;
    configPath: string;
    fetchImpl?: FetchLike;
    io: IoStreams;
    registry: readonly CommandGroup[];
  },
): void {
  const grpCmd = parent.command(group.name).description(group.description ?? group.summary);
  if (group.aliases && group.aliases.length > 0) grpCmd.aliases([...group.aliases]);
  const nextPath = [...pathPrefix, group.name];
  for (const c of group.commands) {
    registerLeafCommand(grpCmd, c, nextPath, runtime);
  }
  for (const sub of group.subgroups ?? []) {
    registerGroup(grpCmd, sub, nextPath, runtime);
  }
}

export function buildProgram(deps: RunCliDeps = {}): Command {
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultIo();
  const registry = deps.registry ?? COMMAND_REGISTRY;
  const configPath = deps.configPath ?? defaultConfigPath(env);
  const runtime = { env, configPath, fetchImpl: deps.fetchImpl, io, registry };

  const program = new Command("bosbooks")
    .description(
      `BosBooks CLI v${CLI_VERSION} — complete command-line interface for BosBooks (formerly Freshbos)`,
    )
    .version(CLI_VERSION, "-V, --version", "Show BosBooks CLI version")
    .enablePositionalOptions(false)
    .showHelpAfterError()
    .showSuggestionAfterError(true)
    .exitOverride()
    .configureOutput({
      writeOut: (str) => io.stdout(str),
      writeErr: (str) => io.stderr(str),
      outputError: () => {
        // Formatted consistently by runCli's catch handler (JSON when piped, text on TTY).
      },
    })
    .addOption(new Option("--url <url>", "BosBooks server URL (env: BOSBOOKS_URL)"))
    .addOption(
      new Option(
        "--token <token>",
        "Bearer personal access token or admin token (env: BOSBOOKS_TOKEN)",
      ),
    )
    .addOption(
      new Option("--cookie <cookie>", "Session cookie header value (env: BOSBOOKS_COOKIE)"),
    )
    .addOption(
      new Option(
        "-b, --business <id>",
        "Business id for X-BosBooks-Business header (env: BOSBOOKS_BUSINESS)",
      ),
    )
    .addOption(
      new Option(
        "-p, --profile <name>",
        "Named config profile from ~/.config/bosbooks/config.json",
      ),
    )
    .addOption(
      new Option(
        "-f, --format <format>",
        "Output format (default: table on TTY, json when piped)",
      ).choices(["table", "json", "jsonl", "csv", "ids", "raw"]),
    )
    .addOption(
      new Option(
        "--fields <fields>",
        "Comma-separated field list to project in output (e.g. sourceId,invoiceNumber,amount)",
      ),
    )
    .addOption(
      new Option(
        "--include-raw",
        "Keep rawJson blobs in JSON/table output (stripped by default to stay compact)",
      ),
    )
    .addOption(
      new Option("--dry-run", "Print the HTTP request that would be sent without executing writes"),
    )
    .addOption(new Option("-q, --quiet", "Minimal output (IDs or status only) for shell pipelines"))
    .addOption(
      new Option("-o, --output <path>", "Write binary/file response to path (or '-' for stdout)"),
    )
    .addOption(
      new Option(
        "-d, --data <json>",
        "JSON request body string, '@path' to read a file, or '@-' for stdin",
      ),
    )
    .addOption(new Option("--data-file <path>", "Path to a JSON file to use as the request body"))
    .addOption(
      new Option(
        "-s, --set <key=value>",
        "Set a request body field via key=value (supports dotted paths and JSON literals; repeatable)",
      )
        .argParser(collectArray)
        .default([]),
    )
    .addOption(new Option("--verbose", "Log HTTP method, URL and status to stderr"))
    .addOption(new Option("--no-color", "Disable ANSI color in output"))
    .addHelpText("after", EXIT_CODES_HELP);

  for (const group of registry) {
    registerGroup(program, group, [], runtime);
  }

  program
    .command("commands")
    .description("Print machine-readable catalog of every CLI command, flag and API endpoint")
    .action((_opts: Record<string, unknown>, cmd: Command) => {
      const global = extractGlobalOptions(cmd.optsWithGlobals<Record<string, unknown>>());
      const conn = resolveConnection(configPath, global, env);
      const format = resolveOutputFormat(global, conn.format, io.isStdoutTty);
      renderResult(
        { data: collectCommandCatalog(registry), columns: ["command", "mutating", "summary"] },
        format,
        global,
        io,
      );
    });

  return program;
}

function writeError(
  io: IoStreams,
  argv: readonly string[],
  message: string,
  exitCode: ExitCodeValue,
  opts?: { status?: number; details?: unknown },
): void {
  const wantJson = argv.includes("json") || argv.includes("jsonl") || !io.isStdoutTty;
  if (wantJson) {
    io.stderr(
      `${JSON.stringify({
        ok: false,
        error: message,
        exitCode,
        ...(opts?.status !== undefined ? { status: opts.status } : {}),
        ...(opts?.details !== undefined ? { details: opts.details } : {}),
      })}\n`,
    );
  } else {
    const prefix = opts?.status ? `Error (HTTP ${opts.status}): ` : "Error: ";
    io.stderr(`${prefix}${message}\n`);
  }
}

export async function runCli(
  argv: readonly string[],
  deps: RunCliDeps = {},
): Promise<ExitCodeValue> {
  const io = deps.io ?? defaultIo();
  const program = buildProgram({ ...deps, io });

  if (argv.length === 0) {
    program.outputHelp();
    return ExitCode.OK;
  }

  try {
    await program.parseAsync(["node", "bosbooks", ...argv]);
    return ExitCode.OK;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.help" ||
        err.code === "commander.version"
      ) {
        return ExitCode.OK;
      }
      const cleanMsg = err.message.replace(/^error:\s*/i, "");
      writeError(io, argv, cleanMsg, ExitCode.USAGE);
      return ExitCode.USAGE;
    }
    if (err instanceof CliError) {
      writeError(io, argv, err.message, err.exitCode, {
        status: err.status,
        details: err.details,
      });
      return err.exitCode;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeError(io, argv, msg, ExitCode.ERROR);
    return ExitCode.ERROR;
  }
}

const isMain =
  typeof process !== "undefined" && process.argv[1] && import.meta.filename === process.argv[1];

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
