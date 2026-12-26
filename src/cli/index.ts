import { Command, CommanderError, Option } from "commander";
import { existsSync, fstatSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { isatty } from "node:tty";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoBodyFlags, buildRequestBody } from "./body";
import type { FetchLike } from "./client";
import { BosBooksClient, MISSING_URL_MESSAGE } from "./client";
import { COMMAND_REGISTRY } from "./commands";
import { defaultConfigPath, loadConfig, resolveConnection } from "./config";
import { isRealIsoDate } from "../shared/iso-date";
import { assertOutputWritable, renderResult, resolveOutputFormat } from "./output";
import {
  escapeControlCharsForTtyJson,
  formatSafeJsonParseError,
  parseTimeoutMs,
  redactUrl,
  sanitizeTerminalText,
  validateServerUrl,
} from "./security";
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

declare const __BOSBOOKS_CLI_VERSION__: string | undefined;

function readCliVersion(): string {
  if (typeof __BOSBOOKS_CLI_VERSION__ === "string" && __BOSBOOKS_CLI_VERSION__) {
    return __BOSBOOKS_CLI_VERSION__;
  }
  const candidates = ["../package.json", "../../package.json"];
  for (const rel of candidates) {
    try {
      const pkgPath = fileURLToPath(new URL(rel, import.meta.url));
      if (!existsSync(pkgPath)) continue;
      const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
        name?: string;
        version?: string;
      };
      if (parsed.version && parsed.name === "bosbooks") return parsed.version;
    } catch {
      // Try next candidate.
    }
  }
  return "0.0.0";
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
    clearable?: boolean;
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
          clearable: o.clearable,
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

function parseNumberOption(raw: string, spec: OptionSpec): number {
  const n = raw.trim() ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) {
    throw new CliError(`Invalid number "${raw}" for --${spec.name}`, ExitCode.USAGE);
  }
  if ((spec.integer && !Number.isInteger(n)) || (spec.min !== undefined && n < spec.min)) {
    const kind = spec.integer ? "a whole number" : "a number";
    const range = spec.min === undefined ? "" : `, ${spec.min} or more`;
    throw new CliError(
      `Invalid number "${raw}" for --${spec.name}. Expected ${kind}${range}`,
      ExitCode.USAGE,
    );
  }
  return n;
}

function assertOptionValues(
  def: CommandDef,
  options: Record<string, unknown>,
  explicitOptions: ReadonlySet<string>,
): void {
  for (const spec of def.options ?? []) {
    if (!explicitOptions.has(spec.name)) continue;
    const values = [options[spec.name]].flat();
    if (values.some((v) => typeof v === "string" && !v.trim())) {
      if (spec.clearable) continue;
      throw new CliError(`--${spec.name} is blank. Pass a value or leave it out`, ExitCode.USAGE);
    }
    if (spec.description.includes("YYYY-MM-DD") && !values.every(isRealIsoDate)) {
      throw new CliError(
        `--${spec.name} must be a real date (YYYY-MM-DD), got "${values.join(", ")}"`,
        ExitCode.USAGE,
      );
    }
  }
}

function optionTakingNextArg(arg: string, options: readonly Option[]): Option | undefined {
  const shorts = /^-[^-]/.test(arg) ? Array.from(arg.slice(1), (letter) => `-${letter}`) : [];
  const taker = shorts.findIndex((short) => options.find((o) => o.short === short)?.required);
  if (shorts.length > 0 && taker !== shorts.length - 1) return undefined;
  const flag = shorts.at(-1) ?? arg;
  return options.find((o) => o.required && (o.long === flag || o.short === flag));
}

function assertNoSwallowedFlags(argv: readonly string[], program: Command, command: Command): void {
  const options = [...program.options, ...command.options];
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const option = optionTakingNextArg(argv[i]!, options);
    if (!option) continue;
    const value = argv[++i];
    if (value !== undefined && /^-[-A-Za-z]/.test(value)) {
      throw new CliError(
        `${option.long} has no value: the next argument looks like a flag. If the value starts with "-", write ${option.long}=<value>`,
        ExitCode.USAGE,
      );
    }
  }
}

function namedCommand(argv: readonly string[], program: Command): Command {
  let command = program;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (optionTakingNextArg(arg, [...program.options, ...command.options])) i++;
    else
      command =
        command.commands.find((c) => c.name() === arg || c.aliases().includes(arg)) ?? command;
  }
  return command;
}

const SECRET_OPTION =
  /^(unknown option '--(?:[a-z]+-)*?(?:token|cookie|password|otp|secret|access-key-id|access-url|setup-code|grant))[\s\S]*'/;

function assertTwoDashSecrets(argv: readonly string[]): void {
  for (const arg of argv) {
    if (arg === "--") return;
    const name = /^-(password|portal-token|token|cookie|otp(?==|$))/.exec(arg)?.[1];
    if (name) throw new CliError(`Write --${name} with two dashes`, ExitCode.USAGE);
  }
}

function isKnownFlag(arg: string, options: readonly Option[]): boolean {
  if (!/^-[^-]/.test(arg)) return options.some((o) => o.long === arg);
  for (const letter of arg.slice(1)) {
    const option = options.find((o) => o.short === `-${letter}`);
    if (!option || option.required) return Boolean(option);
  }
  return true;
}

function cleanUsageMessage(message: string, argv: readonly string[], program: Command): string {
  const [, word, suggestion = ""] =
    /^error: unknown command '([\s\S]*?)'(\n[\s\S]*)?$/.exec(message) ?? [];
  if (word !== undefined) {
    const at = argv.indexOf(word);
    const before = argv.slice(Math.max(0, at - 2), at).map((arg) => arg.split("=")[0]!);
    const last = before.at(-1) ?? "";
    const flag =
      before.find((arg) => /^--(token|cookie)/.test(arg)) ??
      (isKnownFlag(last, program.options) ? undefined : /^(--[\w-]+|-.)/.exec(last)?.[0]);
    return flag
      ? `unknown command after ${flag}${suggestion}`
      : `unknown command '${word.split("=")[0]}'${suggestion}`;
  }
  return message
    .replace(/^error:\s*/i, "")
    .replace(SECRET_OPTION, "$1…'")
    .replace(/^(unknown option ')(--[\w-]*…?|-.)[\s\S]*'/, "$1$2'")
    .replace(/^(too many arguments[\s\S]*? but got \d+): [\s\S]*$/, "$1")
    .replaceAll(/(--?[A-Za-z0-9_-]+)=[^\s'"]+/g, "$1");
}

function parseJsonOption(raw: string, flagName: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CliError(formatSafeJsonParseError(err, `--${flagName}`), ExitCode.USAGE);
  }
}

function outputPath(raw: unknown): string | undefined {
  return raw === "/dev/stdout" ? "-" : (raw as string | undefined);
}

function assertGlobalOptions(program: Command): void {
  const values = program.opts<Record<string, unknown>>();
  for (const option of program.options) {
    const given = [values[option.attributeName()]].flat();
    if (given.some((v) => typeof v === "string" && !v.trim())) {
      throw new CliError(`${option.long} is blank. Pass a value or leave it out`, ExitCode.USAGE);
    }
  }
  const output = outputPath(values.output);
  if (output !== undefined) assertOutputWritable(output);
}

function extractGlobalOptions(raw: Record<string, unknown>): GlobalOptions {
  const fields = (raw.fields as string | undefined)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (fields?.length === 0) {
    throw new CliError("--fields is blank. Pass a value or leave it out", ExitCode.USAGE);
  }
  return {
    url: raw.url as string | undefined,
    token: raw.token as string | undefined,
    tokenStdin: Boolean(raw.tokenStdin),
    cookie: raw.cookie as string | undefined,
    business: raw.business as string | undefined,
    profile: raw.profile as string | undefined,
    format: raw.format as OutputFormat | undefined,
    fields,
    includeRaw: Boolean(raw.includeRaw),
    dryRun: Boolean(raw.dryRun),
    quiet: Boolean(raw.quiet),
    output: outputPath(raw.output),
    data: raw.data as string | undefined,
    dataFile: raw.dataFile as string | undefined,
    set: Array.isArray(raw.set) ? (raw.set as string[]) : [],
    timeout: typeof raw.timeout === "number" ? raw.timeout : undefined,
    retry: raw.retry !== false,
    allowInsecureHttp: Boolean(raw.allowInsecureHttp),
    help: false,
    version: false,
    verbose: Boolean(raw.verbose),
    noColor: raw.color === false,
  };
}

/** Shared helper so both leaf commands and `doctor` honor `--token-stdin`. */
async function applyTokenStdin(global: GlobalOptions, io: IoStreams): Promise<void> {
  if (global.tokenStdin && !global.token) {
    const tok = (await io.stdinText()).trim();
    if (!tok) {
      throw new CliError("Expected Bearer token on stdin (--token-stdin)", ExitCode.USAGE);
    }
    global.token = tok;
  }
}

function addSpecOption(cmd: Command, spec: OptionSpec): string {
  const description = spec.clearable ? `${spec.description} ("" clears it)` : spec.description;
  const prefix = spec.alias ? `-${spec.alias}, ` : "";
  const valTag = spec.valueName ?? (spec.choices ? spec.choices.join("|") : spec.type);

  if (spec.type === "boolean") {
    const pos = new Option(`${prefix}--${spec.name}`, spec.description);
    if (spec.default !== undefined) pos.default(spec.default);
    cmd.addOption(pos);
    cmd.addOption(new Option(`--no-${spec.name}`).hideHelp());
    return pos.attributeName();
  }

  const opt = new Option(`${prefix}--${spec.name} <${valTag}>`, description);
  if (spec.required) opt.makeOptionMandatory(true);
  if (spec.choices) {
    const { choices } = spec;
    opt.choices([...choices]);
    const check = opt.parseArg!;
    opt.argParser((v: string) =>
      check(choices.find((c) => c.toLowerCase() === v.toLowerCase()) ?? v, undefined),
    );
  }

  if (spec.type === "number") {
    opt.argParser((v) => parseNumberOption(v, spec));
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

async function promptSecretTty(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  process.stderr.write(prompt);
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    const chars: string[] = [];
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("error", onError);
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(wasRaw);
      stdin.pause();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (buf: Buffer) => {
      const s = buf.toString("utf-8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          process.stderr.write("\n");
          cleanup();
          resolve(chars.join(""));
          return;
        }
        if (ch === "\u0003") {
          process.stderr.write("\n");
          cleanup();
          reject(new CliError("Aborted", ExitCode.ERROR));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          chars.pop();
          continue;
        }
        chars.push(ch);
      }
    };
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdin.on("error", onError);
  });
}

function isFileOrDevice(fd: number): boolean {
  try {
    const st = fstatSync(fd);
    return st.isFile() || (st.isCharacterDevice() && !isatty(fd));
  } catch {
    return false;
  }
}

function writeFully(fd: number, chunk: string | Uint8Array): void {
  let rest = Buffer.from(chunk as string);
  try {
    while (rest.byteLength > 0) rest = rest.subarray(writeSync(fd, rest));
  } catch (err) {
    throw new CliError(`Could not write all of the output: ${(err as Error).message}`);
  }
}

export function defaultIo(fd: number = process.stdout.fd): IoStreams {
  const direct = isFileOrDevice(fd);
  return {
    stdout: (chunk) => {
      if (direct) writeFully(fd, chunk);
      else process.stdout.write(chunk);
    },
    stdoutStream: direct ? undefined : process.stdout,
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
    promptSecret: promptSecretTty,
    isStdoutTty: Boolean(process.stdout.isTTY),
    isStdinTty: Boolean(process.stdin.isTTY),
  };
}

function isJsonErrorMode(argv: readonly string[], isStdoutTty: boolean): boolean {
  if (!isStdoutTty) return true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--format" || a === "-f") {
      const next = argv[i + 1];
      if (next === "json" || next === "jsonl") return true;
    }
    if (a === "--format=json" || a === "--format=jsonl" || a === "-f=json" || a === "-f=jsonl") {
      return true;
    }
  }
  return false;
}

function buildCompletionScript(
  shell: "bash" | "zsh" | "fish",
  groups: readonly CommandGroup[],
): string {
  const topNames = [...groups.map((g) => g.name), "commands", "doctor", "completion"].sort();

  const subByGroup: Record<string, string[]> = {};
  for (const g of groups) {
    const subs = [
      ...g.commands.map((c) => c.name),
      ...(g.subgroups ?? []).map((s) => s.name),
    ].sort();
    subByGroup[g.name] = subs;
    for (const alias of g.aliases ?? []) subByGroup[alias] = subs;
  }

  if (shell === "bash") {
    const cases = Object.entries(subByGroup)
      .map(
        ([k, subs]) =>
          `    ${k}) COMPREPLY=( $(compgen -W "${subs.join(" ")}" -- "$cur") ); return 0 ;;`,
      )
      .join("\n");
    return `# bash completion for bosbooks / freshbos
_bosbooks_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${topNames.join(" ")}" -- "$cur") )
    return 0
  fi
  cmd="\${COMP_WORDS[1]}"
  case "$cmd" in
${cases}
    commands) COMPREPLY=( $(compgen -W "${groups.map((g) => g.name).join(" ")}" -- "$cur") ); return 0 ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") ); return 0 ;;
  esac
}
complete -F _bosbooks_completions bosbooks freshbos
`;
  }

  if (shell === "zsh") {
    const groupDescriptions = [
      ...groups.map((g) => `    '${g.name}:${g.summary.replaceAll("'", String.raw`'\''`)}'`),
      `    'commands:Print machine-readable CLI command catalog'`,
      `    'doctor:Check CLI config, server health, and authentication'`,
      `    'completion:Generate shell completion script'`,
    ].join("\n");
    const subCases = Object.entries(subByGroup)
      .map(([k, subs]) => `      ${k}) compadd -- ${subs.join(" ")} ;;`)
      .join("\n");
    return `#compdef bosbooks freshbos
_bosbooks() {
  local -a top_cmds
  top_cmds=(
${groupDescriptions}
  )
  if (( CURRENT == 2 )); then
    _describe -t commands 'bosbooks commands' top_cmds
    return
  fi
  case "$words[2]" in
${subCases}
    commands) compadd -- ${groups.map((g) => g.name).join(" ")} ;;
    completion) compadd -- bash zsh fish ;;
  esac
}
compdef _bosbooks bosbooks freshbos
`;
  }

  const lines = [
    "# fish completion for bosbooks / freshbos",
    `complete -c bosbooks -f`,
    `complete -c freshbos -f`,
    ...groups.map(
      (g) =>
        `complete -c bosbooks -n "__fish_use_subcommand" -a "${g.name}" -d "${g.summary.replaceAll('"', String.raw`\"`)}"`,
    ),
    `complete -c bosbooks -n "__fish_use_subcommand" -a "commands" -d "Print machine-readable command catalog"`,
    `complete -c bosbooks -n "__fish_use_subcommand" -a "doctor" -d "Check CLI config, server health, and authentication"`,
    `complete -c bosbooks -n "__fish_use_subcommand" -a "completion" -d "Generate shell completion script"`,
    ...Object.entries(subByGroup).map(
      ([k, subs]) =>
        `complete -c bosbooks -n "__fish_seen_subcommand_from ${k}" -a "${subs.join(" ")}"`,
    ),
    `complete -c bosbooks -n "__fish_seen_subcommand_from completion" -a "bash zsh fish"`,
  ];
  return `${lines.join("\n")}\n`;
}

function assertFieldsUsable(global: GlobalOptions, format: OutputFormat): void {
  if (!global.fields || (format !== "raw" && format !== "ids")) return;
  const prints = format === "raw" ? "the whole response" : "only ids";
  throw new CliError(
    `--fields can't be used with --format ${format}${global.quiet ? " (-q)" : ""}, which prints ${prints}`,
    ExitCode.USAGE,
  );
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
    await applyTokenStdin(global, runtime.io);

    const options: Record<string, unknown> = {};
    const explicitOptions = new Set<string>();
    for (const { spec, attr } of attrMap) {
      const val = rawOpts[attr];
      const source = commandInstance.getOptionValueSource(attr);
      const isExplicit = source === "cli" || source === "env";
      if (isExplicit) explicitOptions.add(spec.name);
      if (spec.type === "array") {
        if (Array.isArray(val) && val.length > 0) options[spec.name] = val;
      } else if (val !== undefined) {
        options[spec.name] = val;
      }
    }

    assertOptionValues(def, options, explicitOptions);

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

    if (global.profile && !["auth", "config"].includes(fullPath[0]!)) {
      const saved = Object.keys(loadConfig(runtime.configPath).profiles);
      if (!saved.includes(global.profile)) {
        throw new CliError(
          `Unknown profile "${global.profile}". Saved profiles: ${saved.join(", ") || "none"}`,
          ExitCode.USAGE,
        );
      }
    }
    const conn = resolveConnection(runtime.configPath, global, runtime.env, {
      onWarn: (msg) => runtime.io.stderr(`${msg}\n`),
    });
    assertFieldsUsable(global, resolveOutputFormat(global, conn.format, false));

    const client = new BosBooksClient({
      baseUrl: conn.url,
      token: conn.token,
      cookie: conn.cookie,
      business: conn.business,
      dryRun: global.dryRun,
      verbose: global.verbose,
      allowInsecureHttp: conn.allowInsecureHttp,
      timeoutMs: conn.timeoutMs,
      retry: global.retry,
      fetchImpl: runtime.fetchImpl,
      onLog: (line) => runtime.io.stderr(`${line}\n`),
    });

    const takesBody =
      def.takesBody ?? def.endpoints?.some((e) => !["GET", "DELETE"].includes(e.method));
    if (!takesBody) assertNoBodyFlags(global, fullPath.join(" "));

    const result = await def.run({
      args,
      positionals,
      options,
      explicitOptions,
      global,
      client,
      configPath: runtime.configPath,
      env: runtime.env,
      io: runtime.io,
      registry: [...runtime.registry],
      commandPath: fullPath,
      resolveBody: (extra) => buildRequestBody(global, runtime.io.stdinText, extra),
    });

    if (result) {
      const toFile = Boolean(global.output) && !result.binary;
      const format = resolveOutputFormat(global, conn.format, runtime.io.isStdoutTty && !toFile);
      await renderResult(
        { ...result, columns: result.columns ?? def.defaultColumns, bulkKeys: def.bulkKeys },
        format,
        global,
        runtime.io,
        client.changeMade,
      );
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

export function buildProgram(
  deps: RunCliDeps = {},
  opts?: { showHelpAfterError?: boolean },
): Command {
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
    .showHelpAfterError(opts?.showHelpAfterError ?? false)
    .showSuggestionAfterError(opts?.showHelpAfterError ?? false)
    .exitOverride()
    .configureOutput({
      writeOut: (str) => io.stdout(str),
      writeErr: (str) => {
        if (opts?.showHelpAfterError) io.stderr(str);
      },
      outputError: () => {
        // Formatted consistently by runCli's catch handler (JSON when piped, text on TTY).
      },
    })
    .addOption(new Option("--url <url>", "BosBooks server URL (env: BOSBOOKS_URL)"))
    .addOption(
      new Option(
        "--token <token>",
        "Bearer personal access token or admin token (prefer BOSBOOKS_TOKEN or --token-stdin)",
      ),
    )
    .addOption(
      new Option(
        "--token-stdin",
        "Read Bearer token from stdin (keeps secrets out of argv and shell history)",
      ),
    )
    .addOption(
      new Option("--cookie <cookie>", "Session cookie header value (prefer BOSBOOKS_COOKIE)"),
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
        "Keep what is left out by default: rawJson blobs, list columns whose name ends in Json, and extra blocks around a list such as recent",
      ),
    )
    .addOption(
      new Option("--dry-run", "Print the HTTP request that would be sent without executing writes"),
    )
    .addOption(new Option("-q, --quiet", "Minimal output (IDs or status only) for shell pipelines"))
    .addOption(
      new Option(
        "-o, --output <path>",
        "Write the output or download to path (or '-' for stdout). The folder must exist",
      ),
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
        "Set a request body field via key=value (supports dotted paths, array indices, JSON literals; repeatable)",
      )
        .argParser(collectArray)
        .default([]),
    )
    .addOption(
      new Option(
        "--timeout <ms>",
        "Time limit in milliseconds for each API call, with its retries and response body (env: BOSBOOKS_TIMEOUT; default 30000, 300000 for downloads, uploads and backups)",
      ).argParser((v) => parseTimeoutMs(v, "--timeout")),
    )
    .addOption(
      new Option(
        "--no-retry",
        "Do not retry GET requests after HTTP 429/502/503/504 or a dropped connection",
      ),
    )
    .addOption(
      new Option(
        "--allow-insecure-http",
        "Allow cleartext http:// for non-loopback hosts (env: BOSBOOKS_ALLOW_INSECURE_HTTP=1)",
      ),
    )
    .addOption(new Option("--verbose", "Log HTTP method, URL and status to stderr"))
    .addOption(new Option("--no-color", "Disable ANSI color in output"))
    .addHelpText("after", EXIT_CODES_HELP)
    .hook("preAction", assertGlobalOptions);

  for (const group of registry) {
    registerGroup(program, group, [], runtime);
  }

  program
    .command("commands")
    .argument("[group]", "Optional command group name or alias to filter (e.g. invoices, banking)")
    .description("Print machine-readable catalog of CLI commands, flags and API endpoints")
    .action(
      async (groupFilter: string | undefined, _opts: Record<string, unknown>, cmd: Command) => {
        const global = extractGlobalOptions(cmd.optsWithGlobals<Record<string, unknown>>());
        assertNoBodyFlags(global, "commands");
        const conn = resolveConnection(configPath, global, env);
        const format = resolveOutputFormat(global, conn.format, io.isStdoutTty);
        assertFieldsUsable(global, format);

        let selectedGroups: readonly CommandGroup[] = registry;
        if (groupFilter) {
          const needle = groupFilter.trim().toLowerCase();
          const match = registry.find(
            (g) =>
              g.name.toLowerCase() === needle ||
              (g.aliases ?? []).some((a) => a.toLowerCase() === needle),
          );
          if (!match) {
            throw new CliError(
              `Unknown command group "${groupFilter}". Available groups: ${registry.map((g) => g.name).join(", ")}`,
              ExitCode.USAGE,
            );
          }
          selectedGroups = [match];
        }

        await renderResult(
          {
            data: collectCommandCatalog(selectedGroups),
            columns: ["command", "mutating", "summary"],
          },
          format,
          global,
          io,
        );
      },
    );

  program
    .command("doctor")
    .description("Diagnose CLI configuration, permissions, server health, and authentication")
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
      const global = extractGlobalOptions(cmd.optsWithGlobals<Record<string, unknown>>());
      assertNoBodyFlags(global, "doctor");
      await applyTokenStdin(global, io);
      const warnings: string[] = [];
      const conn = resolveConnection(configPath, global, env, {
        onWarn: (msg) => warnings.push(msg),
      });
      const format = resolveOutputFormat(global, conn.format, io.isStdoutTty);
      assertFieldsUsable(global, format);

      let configExists = false;
      let configMode: string | null = null;
      if (existsSync(configPath)) {
        configExists = true;
        if (process.platform !== "win32") {
          try {
            configMode = `0${(statSync(configPath).mode & 0o777).toString(8)}`;
          } catch {
            configMode = null;
          }
        }
      }

      let urlValid = false;
      let urlError: string | null = conn.url ? null : MISSING_URL_MESSAGE;
      if (conn.url) {
        try {
          validateServerUrl(conn.url, { allowInsecureHttp: conn.allowInsecureHttp });
          urlValid = true;
        } catch (err) {
          urlError = (err as Error).message;
        }
      }

      let health: Record<string, unknown> | null = null;
      let healthError: string | null = null;
      let session: Record<string, unknown> | null = null;
      let sessionError: string | null = null;
      let sessionExitCode: ExitCodeValue = ExitCode.AUTH;

      if (urlValid) {
        const client = new BosBooksClient({
          baseUrl: conn.url,
          token: conn.token,
          cookie: conn.cookie,
          business: conn.business,
          allowInsecureHttp: conn.allowInsecureHttp,
          timeoutMs: conn.timeoutMs,
          retry: global.retry,
          fetchImpl: deps.fetchImpl,
        });
        try {
          health = await client.requestJson<Record<string, unknown>>("GET", "/api/health", {
            skipAuth: true,
          });
          if (health.ok !== true) {
            healthError = "The server's health check did not pass. Is this a BosBooks server?";
          }
        } catch (err) {
          healthError = (err as Error).message;
        }
        if (conn.token || conn.cookie) {
          try {
            session = await client.requestJson<Record<string, unknown>>("GET", "/api/auth/session");
            if (session.authenticated !== true) {
              sessionError = `The server did not accept the ${conn.token ? "token" : "session cookie"} as a sign-in`;
            }
          } catch (err) {
            sessionError = (err as Error).message;
            if (err instanceof CliError) sessionExitCode = err.exitCode;
          }
        }
      }

      const authMethod = conn.token ? "bearer" : conn.cookie ? "cookie" : "none";
      const failure: [string, ExitCodeValue] | null = urlError
        ? [urlError, ExitCode.USAGE]
        : healthError
          ? [healthError, ExitCode.NETWORK]
          : sessionError
            ? [sessionError, sessionExitCode]
            : null;

      await renderResult(
        {
          data: {
            ok: !failure,
            cliVersion: CLI_VERSION,
            nodeVersion: process.version,
            profile: conn.profileName,
            configPath,
            configExists,
            configMode,
            url: conn.url ? redactUrl(conn.url) : null,
            urlValid,
            urlError,
            authMethod,
            business: conn.business ?? null,
            health,
            healthError,
            authenticated: Boolean(session && !sessionError),
            sessionError,
            warnings,
          },
        },
        format,
        global,
        io,
      );
      if (failure) throw new CliError(...failure);
    });

  program
    .command("completion")
    .argument("<shell>", "Target shell: bash, zsh, or fish")
    .description("Print a shell tab-completion script for bash, zsh, or fish")
    .action(async (shell: string, _opts: Record<string, unknown>, cmd: Command) => {
      const lower = shell.trim().toLowerCase();
      if (lower !== "bash" && lower !== "zsh" && lower !== "fish") {
        throw new CliError(
          `Unsupported shell "${shell}". Expected: bash, zsh, or fish`,
          ExitCode.USAGE,
        );
      }
      const global = extractGlobalOptions(cmd.optsWithGlobals<Record<string, unknown>>());
      assertNoBodyFlags(global, "completion");
      if (global.fields) throw new CliError("completion does not take --fields", ExitCode.USAGE);
      const script = buildCompletionScript(lower, registry).trimEnd();
      await renderResult({ data: script }, "table", global, io);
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
  const wantJson = isJsonErrorMode(argv, io.isStdoutTty);
  if (wantJson) {
    // Always escape DEL/C1 controls in JSON stderr so piped stdout + TTY stderr stays terminal-safe.
    const payload = escapeControlCharsForTtyJson(
      JSON.stringify({
        ok: false,
        error: message,
        exitCode,
        ...(opts?.status !== undefined ? { status: opts.status } : {}),
        ...(opts?.details !== undefined ? { details: opts.details } : {}),
      }),
    );
    io.stderr(`${payload}\n`);
  } else {
    const prefix = opts?.status ? `Error (HTTP ${opts.status}): ` : "Error: ";
    io.stderr(`${prefix}${message}\n`);
  }
}

export async function runCli(
  argv: readonly string[],
  deps: RunCliDeps = {},
): Promise<ExitCodeValue> {
  const baseIo = deps.io ?? defaultIo();
  const io: IoStreams = {
    ...baseIo,
    stderr: (chunk) => baseIo.stderr(sanitizeTerminalText(chunk)),
  };
  const wantJsonErrors = isJsonErrorMode(argv, io.isStdoutTty);
  const program = buildProgram({ ...deps, io }, { showHelpAfterError: !wantJsonErrors });

  try {
    if (argv.length === 0) {
      program.outputHelp();
      return ExitCode.OK;
    }
    assertNoSwallowedFlags(argv, program, namedCommand(argv, program));
    assertTwoDashSecrets(argv);
    await program.parseAsync(["node", "bosbooks", ...argv]);
    return ExitCode.OK;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.help" ||
        err.code === "commander.version"
      ) {
        if (err.exitCode === 0) return ExitCode.OK;
        const words = [];
        for (let c: Command | null = namedCommand(argv, program); c; c = c.parent) {
          words.unshift(c.name());
        }
        const hint = `Unknown or missing command. See "${words.join(" ")} --help"`;
        writeError(io, argv, hint, ExitCode.USAGE);
        return ExitCode.USAGE;
      }
      const cleanMsg = cleanUsageMessage(err.message, argv, program);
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

function installPipeHandlers(): void {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") process.exit();
  });
  process.stderr.on("error", () => undefined);
}

/** Direct entrypoint invoked by `bin/bosbooks.mjs` (both prebuilt `dist/cli.mjs` and dev runner). */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  installPipeHandlers();
  const code = await runCli(argv);
  process.exitCode = code;
  const exitIfStillOpen = () => setTimeout(() => process.exit(code), 50).unref();
  process.stdout.write("", () => process.stderr.write("", exitIfStillOpen));
}

function resolveReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isMain =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  resolveReal(import.meta.filename) === resolveReal(process.argv[1]!);

if (isMain) {
  await main(process.argv.slice(2));
}
