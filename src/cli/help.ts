import { GLOBAL_OPTION_SPECS } from "./args";
import { ExitCode } from "./types";
import type { CommandDef, CommandGroup, OptionSpec } from "./types";

function formatOptionLine(spec: OptionSpec): string {
  const short = spec.alias ? `-${spec.alias}, ` : "    ";
  const val =
    spec.type === "boolean"
      ? ""
      : ` <${spec.valueName ?? (spec.choices ? spec.choices.join("|") : spec.type)}>`;
  const left = `  ${short}--${spec.name}${val}`;
  const req = spec.required ? " (required)" : "";
  const def = spec.default !== undefined ? ` [default: ${String(spec.default)}]` : "";
  return `${left.padEnd(36)} ${spec.description}${req}${def}`;
}

export function renderRootHelp(groups: readonly CommandGroup[], version: string): string {
  const lines: string[] = [
    `BosBooks CLI v${version} — complete command-line interface for BosBooks (formerly Freshbos)`,
    "",
    "Usage:",
    "  bosbooks <group> [subgroup] <command> [args] [options]",
    "  freshbos <group> [subgroup] <command> [args] [options]",
    "",
    "Command groups:",
  ];

  const maxName = Math.max(...groups.map((g) => g.name.length), 14);
  for (const g of groups) {
    lines.push(`  ${g.name.padEnd(maxName + 2)} ${g.summary}`);
  }

  lines.push(
    "",
    "Meta commands:",
    `  ${"commands".padEnd(maxName + 2)} Machine-readable catalog of every command, flag and endpoint`,
    "",
    "Global options:",
    ...GLOBAL_OPTION_SPECS.map(formatOptionLine),
    "",
    "Exit codes:",
    `  ${ExitCode.OK}  Success`,
    `  ${ExitCode.ERROR}  Server or unexpected error`,
    `  ${ExitCode.USAGE}  Invalid arguments or validation error (HTTP 400/422)`,
    `  ${ExitCode.AUTH}  Authentication required or rejected (HTTP 401)`,
    `  ${ExitCode.FORBIDDEN}  Permission denied (HTTP 403)`,
    `  ${ExitCode.NOT_FOUND}  Resource not found (HTTP 404)`,
    `  ${ExitCode.CONFLICT}  Conflict / precondition failed (HTTP 409)`,
    `  ${ExitCode.RATE_LIMIT}  Rate limit exceeded (HTTP 429)`,
    `  ${ExitCode.NETWORK}  Network error reaching BosBooks server`,
    "",
    "Run `bosbooks <group> --help` or `bosbooks <group> <command> --help` for details.",
  );

  return `${lines.join("\n")}\n`;
}

export function renderGroupHelp(group: CommandGroup, pathPrefix: readonly string[]): string {
  const prefix = pathPrefix.join(" ");
  const lines: string[] = [
    `${prefix} — ${group.summary}`,
    ...(group.description ? ["", group.description] : []),
    "",
    "Usage:",
    `  bosbooks ${prefix} <command> [args] [options]`,
  ];

  if (group.commands.length > 0) {
    lines.push("", "Commands:");
    const maxName = Math.max(...group.commands.map((c) => c.name.length), 12);
    for (const c of group.commands) {
      lines.push(`  ${c.name.padEnd(maxName + 2)} ${c.summary}`);
    }
  }

  if (group.subgroups && group.subgroups.length > 0) {
    lines.push("", "Subgroups:");
    const maxName = Math.max(...group.subgroups.map((s) => s.name.length), 12);
    for (const s of group.subgroups) {
      lines.push(`  ${s.name.padEnd(maxName + 2)} ${s.summary}`);
    }
  }

  lines.push("", `Run \`bosbooks ${prefix} <command> --help\` for options and examples.`);
  return `${lines.join("\n")}\n`;
}

export function renderCommandHelp(cmd: CommandDef, pathPrefix: readonly string[]): string {
  const full = pathPrefix.join(" ");
  const argUsage = (cmd.args ?? [])
    .map((a) => {
      const label = a.variadic ? `${a.name}...` : a.name;
      return a.required ? `<${label}>` : `[${label}]`;
    })
    .join(" ");

  const lines: string[] = [
    `${full} — ${cmd.summary}`,
    ...(cmd.description ? ["", cmd.description] : []),
    "",
    "Usage:",
    `  bosbooks ${full}${argUsage ? ` ${argUsage}` : ""} [options]`,
  ];

  if (cmd.args && cmd.args.length > 0) {
    lines.push("", "Arguments:");
    const maxArg = Math.max(...cmd.args.map((a) => a.name.length), 10);
    for (const a of cmd.args) {
      const req = a.required ? " (required)" : "";
      lines.push(`  ${a.name.padEnd(maxArg + 2)} ${a.description}${req}`);
    }
  }

  if (cmd.options && cmd.options.length > 0) {
    lines.push("", "Options:");
    lines.push(...cmd.options.map(formatOptionLine));
  }

  if (cmd.endpoints && cmd.endpoints.length > 0) {
    lines.push("", "API endpoints:");
    for (const ep of cmd.endpoints) {
      lines.push(`  ${ep.method.padEnd(6)} ${ep.path}`);
    }
  }

  if (cmd.examples && cmd.examples.length > 0) {
    lines.push("", "Examples:");
    for (const ex of cmd.examples) lines.push(`  ${ex}`);
  }

  lines.push(
    "",
    "Global options (also available on every command):",
    "  --url, --token, --cookie, --business, --profile, --format, --fields,",
    "  --include-raw, --dry-run, --quiet, --output, --data, --data-file, --set",
  );

  return `${lines.join("\n")}\n`;
}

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
