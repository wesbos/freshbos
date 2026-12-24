import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bindArgs, buildRequestBody, parseArgv } from "./args";
import { BosBooksClient } from "./client";
import type { FetchLike } from "./client";
import { COMMAND_REGISTRY } from "./commands";
import { defaultConfigPath, resolveConnection } from "./config";
import { collectCommandCatalog, renderCommandHelp, renderGroupHelp, renderRootHelp } from "./help";
import { renderResult, resolveOutputFormat } from "./output";
import { CliError, ExitCode } from "./types";
import type { CommandDef, CommandGroup, ExitCodeValue, IoStreams } from "./types";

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

function findGroup(groups: readonly CommandGroup[], token: string): CommandGroup | undefined {
  return groups.find((g) => g.name === token || g.aliases?.includes(token));
}

function findCommand(commands: readonly CommandDef[], token: string): CommandDef | undefined {
  return commands.find((c) => c.name === token || c.aliases?.includes(token));
}

type ResolvedTarget =
  | { kind: "root" }
  | { kind: "commands-meta"; consumed: number }
  | { kind: "group"; group: CommandGroup; path: string[]; consumed: number }
  | { kind: "command"; command: CommandDef; path: string[]; consumed: number };

function resolveTarget(
  positionals: readonly string[],
  groups: readonly CommandGroup[],
): ResolvedTarget {
  if (positionals.length === 0) return { kind: "root" };

  if (positionals[0] === "commands") {
    return { kind: "commands-meta", consumed: 1 };
  }

  const firstGroup = findGroup(groups, positionals[0]!);
  if (!firstGroup) {
    throw new CliError(
      `Unknown command group "${positionals[0]}". Run \`bosbooks --help\` to see available groups.`,
      ExitCode.USAGE,
    );
  }

  let currentGroup: CommandGroup = firstGroup;
  const path: string[] = [currentGroup.name];
  let idx = 1;

  while (idx < positionals.length) {
    const tok = positionals[idx]!;
    const sub: CommandGroup | undefined = currentGroup.subgroups
      ? findGroup(currentGroup.subgroups, tok)
      : undefined;
    if (sub) {
      currentGroup = sub;
      path.push(sub.name);
      idx++;
      continue;
    }
    const cmd = findCommand(currentGroup.commands, tok);
    if (cmd) {
      path.push(cmd.name);
      return { kind: "command", command: cmd, path, consumed: idx + 1 };
    }
    throw new CliError(
      `Unknown command "${tok}" in "${path.join(" ")}". Run \`bosbooks ${path.join(" ")} --help\`.`,
      ExitCode.USAGE,
    );
  }

  return { kind: "group", group: currentGroup, path, consumed: idx };
}

/**
 * Strip the first `count` positional command tokens from raw argv so strict option parsing
 * runs cleanly on the command's own arguments and flags.
 */
function stripCommandTokens(argv: readonly string[], count: number): string[] {
  const remaining: string[] = [];
  let stripped = 0;
  let i = 0;
  let passthrough = false;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (passthrough) {
      remaining.push(tok);
      i++;
      continue;
    }
    if (tok === "--") {
      passthrough = true;
      remaining.push(tok);
      i++;
      continue;
    }
    if (tok.startsWith("-")) {
      remaining.push(tok);
      // Keep value for options that take one when not inline `--k=v`
      const eq = tok.indexOf("=");
      if (
        eq < 0 &&
        !tok.startsWith("--no-") &&
        i + 1 < argv.length &&
        !argv[i + 1]!.startsWith("-") &&
        [
          "--url",
          "--token",
          "--cookie",
          "--business",
          "-b",
          "--profile",
          "-p",
          "--format",
          "-f",
          "--fields",
          "--output",
          "-o",
          "--data",
          "-d",
          "--data-file",
          "--set",
          "-s",
        ].includes(tok)
      ) {
        remaining.push(argv[i + 1]!);
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (stripped < count) {
      stripped++;
      i++;
      continue;
    }
    remaining.push(tok);
    i++;
  }
  return remaining;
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

export async function runCli(
  argv: readonly string[],
  deps: RunCliDeps = {},
): Promise<ExitCodeValue> {
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultIo();
  const registry = deps.registry ?? COMMAND_REGISTRY;
  const configPath = deps.configPath ?? defaultConfigPath(env);

  try {
    // Pass 1: discover which command/group is targeted while tolerating command-specific flags.
    const rough = parseArgv(argv, [], { strict: false });

    if (rough.global.version && rough.positionals.length === 0) {
      io.stdout(`${CLI_VERSION}\n`);
      return ExitCode.OK;
    }

    if (rough.positionals.length === 0) {
      io.stdout(renderRootHelp(registry, CLI_VERSION));
      return ExitCode.OK;
    }

    const target = resolveTarget(rough.positionals, registry);

    if (target.kind === "root") {
      io.stdout(renderRootHelp(registry, CLI_VERSION));
      return ExitCode.OK;
    }

    if (target.kind === "commands-meta") {
      const rest = stripCommandTokens(argv, target.consumed);
      const parsed = parseArgv(rest, [], { strict: true });
      if (parsed.global.help) {
        io.stdout(
          "commands — Print machine-readable catalog of every CLI command, flag and API endpoint\n\nUsage:\n  bosbooks commands [--format json|table|csv|jsonl]\n",
        );
        return ExitCode.OK;
      }
      const catalog = collectCommandCatalog(registry);
      const conn = resolveConnection(configPath, parsed.global, env);
      const format = resolveOutputFormat(parsed.global, conn.format, io.isStdoutTty);
      renderResult(
        { data: catalog, columns: ["command", "mutating", "summary"] },
        format,
        parsed.global,
        io,
      );
      return ExitCode.OK;
    }

    if (target.kind === "group") {
      io.stdout(renderGroupHelp(target.group, target.path));
      return rough.global.help ? ExitCode.OK : ExitCode.USAGE;
    }

    // Pass 2: strict option + argument parsing for the resolved leaf command.
    const restArgv = stripCommandTokens(argv, target.consumed);
    const parsed = parseArgv(restArgv, target.command.options ?? [], { strict: true });

    if (parsed.global.help) {
      io.stdout(renderCommandHelp(target.command, target.path));
      return ExitCode.OK;
    }

    const boundArgs = bindArgs(parsed.positionals, target.command.args ?? []);
    const conn = resolveConnection(configPath, parsed.global, env);
    const format = resolveOutputFormat(parsed.global, conn.format, io.isStdoutTty);

    const client = new BosBooksClient({
      baseUrl: conn.url,
      token: conn.token,
      cookie: conn.cookie,
      business: conn.business,
      dryRun: parsed.global.dryRun,
      verbose: parsed.global.verbose,
      fetchImpl: deps.fetchImpl,
      onLog: (line) => io.stderr(`${line}\n`),
    });

    const result = await target.command.run({
      args: boundArgs,
      positionals: parsed.positionals,
      options: parsed.options,
      global: parsed.global,
      client,
      configPath,
      io,
      registry: [...registry],
      commandPath: target.path,
      resolveBody: (extra) => buildRequestBody(parsed.global, io.stdinText, extra),
    });

    if (result) {
      renderResult(result, format, parsed.global, io);
    }

    return ExitCode.OK;
  } catch (err) {
    if (err instanceof CliError) {
      const wantJson = argv.includes("json") || argv.includes("jsonl") || !io.isStdoutTty;
      if (wantJson) {
        io.stderr(
          `${JSON.stringify({
            ok: false,
            error: err.message,
            exitCode: err.exitCode,
            ...(err.status !== undefined ? { status: err.status } : {}),
            ...(err.details !== undefined ? { details: err.details } : {}),
          })}\n`,
        );
      } else {
        const prefix = err.status ? `Error (HTTP ${err.status}): ` : "Error: ";
        io.stderr(`${prefix}${err.message}\n`);
      }
      return err.exitCode;
    }
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${msg}\n`);
    return ExitCode.ERROR;
  }
}

const isMain =
  typeof process !== "undefined" && process.argv[1] && import.meta.filename === process.argv[1];

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
