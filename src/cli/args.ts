import { readFileSync } from "node:fs";
import { CliError, ExitCode } from "./types";
import type { ArgSpec, GlobalOptions, OptionSpec, OutputFormat } from "./types";

export const GLOBAL_OPTION_SPECS: readonly OptionSpec[] = [
  { name: "url", type: "string", description: "BosBooks server URL (env: BOSBOOKS_URL)" },
  {
    name: "token",
    type: "string",
    description: "Bearer personal access token or admin token (env: BOSBOOKS_TOKEN)",
  },
  {
    name: "cookie",
    type: "string",
    description: "Session cookie header value (env: BOSBOOKS_COOKIE)",
  },
  {
    name: "business",
    alias: "b",
    type: "string",
    description: "Business id for X-BosBooks-Business header (env: BOSBOOKS_BUSINESS)",
  },
  {
    name: "profile",
    alias: "p",
    type: "string",
    description: "Named config profile from ~/.config/bosbooks/config.json",
  },
  {
    name: "format",
    alias: "f",
    type: "string",
    choices: ["table", "json", "jsonl", "csv", "ids", "raw"],
    description:
      "Output format: table, json, jsonl, csv, ids, raw (default: table on TTY, json when piped)",
  },
  {
    name: "fields",
    type: "string",
    description:
      "Comma-separated field list to project in output (e.g. sourceId,invoiceNumber,amount)",
  },
  {
    name: "include-raw",
    type: "boolean",
    description: "Keep rawJson blobs in JSON/table output (stripped by default to stay compact)",
  },
  {
    name: "dry-run",
    type: "boolean",
    description: "Print the HTTP request that would be sent without executing writes",
  },
  {
    name: "quiet",
    alias: "q",
    type: "boolean",
    description: "Minimal output (IDs or status only) for shell pipelines",
  },
  {
    name: "output",
    alias: "o",
    type: "string",
    description: "Write binary/file response to path (or '-' for stdout)",
  },
  {
    name: "data",
    alias: "d",
    type: "string",
    description: "JSON request body string, '@path' to read a file, or '@-' for stdin",
  },
  {
    name: "data-file",
    type: "string",
    description: "Path to a JSON file to use as the request body",
  },
  {
    name: "set",
    alias: "s",
    type: "array",
    description:
      "Set a request body field via key=value (supports dotted paths and JSON literals; repeatable)",
  },
  { name: "verbose", type: "boolean", description: "Log HTTP method, URL and status to stderr" },
  { name: "no-color", type: "boolean", description: "Disable ANSI color in output" },
  { name: "help", alias: "h", type: "boolean", description: "Show help for this command" },
  { name: "version", alias: "V", type: "boolean", description: "Show BosBooks CLI version" },
];

export type ParsedArgv = {
  positionals: string[];
  global: GlobalOptions;
  options: Record<string, unknown>;
};

const VALID_FORMATS = new Set<OutputFormat>(["table", "json", "jsonl", "csv", "ids", "raw"]);

function defaultGlobalOptions(): GlobalOptions {
  return {
    includeRaw: false,
    dryRun: false,
    quiet: false,
    set: [],
    help: false,
    version: false,
    verbose: false,
    noColor: false,
  };
}

function buildLookup(specs: readonly OptionSpec[]) {
  const byLong = new Map<string, OptionSpec>();
  const byAlias = new Map<string, OptionSpec>();
  for (const spec of specs) {
    byLong.set(spec.name, spec);
    if (spec.alias) byAlias.set(spec.alias, spec);
  }
  return { byLong, byAlias };
}

function coerceValue(spec: OptionSpec, raw: string): unknown {
  if (spec.choices && !spec.choices.includes(raw)) {
    throw new CliError(
      `Invalid value "${raw}" for --${spec.name}. Expected one of: ${spec.choices.join(", ")}`,
      ExitCode.USAGE,
    );
  }
  switch (spec.type) {
    case "boolean": {
      const lower = raw.toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") return true;
      if (lower === "false" || lower === "0" || lower === "no") return false;
      throw new CliError(`Invalid boolean "${raw}" for --${spec.name}`, ExitCode.USAGE);
    }
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        throw new CliError(`Invalid number "${raw}" for --${spec.name}`, ExitCode.USAGE);
      }
      return n;
    }
    case "json": {
      try {
        return JSON.parse(raw);
      } catch (err) {
        throw new CliError(
          `Invalid JSON for --${spec.name}: ${(err as Error).message}`,
          ExitCode.USAGE,
        );
      }
    }
    case "string":
    case "array":
      return raw;
  }
}

function applyOption(
  spec: OptionSpec,
  value: unknown,
  isGlobal: boolean,
  global: GlobalOptions,
  options: Record<string, unknown>,
): void {
  if (isGlobal) {
    switch (spec.name) {
      case "url":
        global.url = String(value);
        return;
      case "token":
        global.token = String(value);
        return;
      case "cookie":
        global.cookie = String(value);
        return;
      case "business":
        global.business = String(value);
        return;
      case "profile":
        global.profile = String(value);
        return;
      case "format": {
        const fmt = String(value).toLowerCase() as OutputFormat;
        if (!VALID_FORMATS.has(fmt)) {
          throw new CliError(
            `Invalid format "${value}". Expected one of: ${[...VALID_FORMATS].join(", ")}`,
            ExitCode.USAGE,
          );
        }
        global.format = fmt;
        return;
      }
      case "fields":
        global.fields = String(value)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return;
      case "include-raw":
        global.includeRaw = Boolean(value);
        return;
      case "dry-run":
        global.dryRun = Boolean(value);
        return;
      case "quiet":
        global.quiet = Boolean(value);
        return;
      case "output":
        global.output = String(value);
        return;
      case "data":
        global.data = String(value);
        return;
      case "data-file":
        global.dataFile = String(value);
        return;
      case "set":
        global.set.push(String(value));
        return;
      case "verbose":
        global.verbose = Boolean(value);
        return;
      case "no-color":
        global.noColor = Boolean(value);
        return;
      case "help":
        global.help = Boolean(value);
        return;
      case "version":
        global.version = Boolean(value);
        return;
    }
  }
  if (spec.type === "array") {
    const prev = Array.isArray(options[spec.name]) ? (options[spec.name] as unknown[]) : [];
    prev.push(value);
    options[spec.name] = prev;
  } else {
    options[spec.name] = value;
  }
}

/**
 * Parse raw argv for either command discovery (unknown flags skipped/collected cleanly) or
 * strict command execution (unknown flags raise ExitCode.USAGE).
 */
export function parseArgv(
  argv: readonly string[],
  commandOptions: readonly OptionSpec[] = [],
  opts?: { strict?: boolean },
): ParsedArgv {
  const strict = opts?.strict ?? true;
  const globalLookup = buildLookup(GLOBAL_OPTION_SPECS);
  const cmdLookup = buildLookup(commandOptions);
  const global = defaultGlobalOptions();
  const options: Record<string, unknown> = {};
  const positionals: string[] = [];

  for (const spec of commandOptions) {
    if (spec.default !== undefined) options[spec.name] = spec.default;
  }

  let i = 0;
  let restPositional = false;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (restPositional) {
      positionals.push(tok);
      i++;
      continue;
    }
    if (tok === "--") {
      restPositional = true;
      i++;
      continue;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const rawName = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;
      const negated = rawName.startsWith("no-") && inlineVal === undefined;
      const baseName = negated ? rawName.slice(3) : rawName;

      let spec = cmdLookup.byLong.get(rawName) ?? cmdLookup.byLong.get(baseName);
      let isGlobal = false;
      if (!spec) {
        spec = globalLookup.byLong.get(rawName) ?? globalLookup.byLong.get(baseName);
        isGlobal = Boolean(spec);
      }

      if (!spec) {
        if (strict) {
          throw new CliError(`Unknown option --${rawName}`, ExitCode.USAGE);
        }
        // In non-strict routing pass, skip an option value if it looks like a separate argument.
        if (inlineVal === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
          i += 2;
        } else {
          i++;
        }
        continue;
      }

      if (spec.type === "boolean") {
        const val =
          inlineVal !== undefined
            ? coerceValue(spec, inlineVal)
            : negated && spec.name === baseName
              ? false
              : true;
        applyOption(spec, val, isGlobal, global, options);
        i++;
        continue;
      }

      const nextVal = inlineVal !== undefined ? inlineVal : argv[i + 1];
      if (nextVal === undefined) {
        throw new CliError(`Option --${spec.name} requires a value`, ExitCode.USAGE);
      }
      applyOption(spec, coerceValue(spec, nextVal), isGlobal, global, options);
      i += inlineVal !== undefined ? 1 : 2;
      continue;
    }

    if (tok.startsWith("-") && tok.length === 2) {
      const alias = tok.slice(1);
      let spec = cmdLookup.byAlias.get(alias);
      let isGlobal = false;
      if (!spec) {
        spec = globalLookup.byAlias.get(alias);
        isGlobal = Boolean(spec);
      }
      if (!spec) {
        if (strict) throw new CliError(`Unknown option -${alias}`, ExitCode.USAGE);
        i++;
        continue;
      }
      if (spec.type === "boolean") {
        applyOption(spec, true, isGlobal, global, options);
        i++;
        continue;
      }
      const nextVal = argv[i + 1];
      if (nextVal === undefined) {
        throw new CliError(`Option -${alias} (--${spec.name}) requires a value`, ExitCode.USAGE);
      }
      applyOption(spec, coerceValue(spec, nextVal), isGlobal, global, options);
      i += 2;
      continue;
    }

    positionals.push(tok);
    i++;
  }

  if (strict && !global.help) {
    for (const spec of commandOptions) {
      if (spec.required && options[spec.name] === undefined) {
        throw new CliError(`Missing required option --${spec.name}`, ExitCode.USAGE);
      }
    }
  }

  return { positionals, global, options };
}

export function bindArgs(
  positionals: readonly string[],
  argSpecs: readonly ArgSpec[] = [],
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  let idx = 0;
  for (const spec of argSpecs) {
    if (spec.variadic) {
      const rest = positionals.slice(idx);
      if (spec.required && rest.length === 0) {
        throw new CliError(`Missing required argument <${spec.name}>`, ExitCode.USAGE);
      }
      out[spec.name] = rest;
      idx = positionals.length;
    } else {
      const val = positionals[idx];
      if (spec.required && val === undefined) {
        throw new CliError(`Missing required argument <${spec.name}>`, ExitCode.USAGE);
      }
      out[spec.name] = val;
      if (val !== undefined) idx++;
    }
  }
  return out;
}

/** Parse a `--set key=value` value as JSON when valid (numbers, booleans, arrays, objects, null), else string. */
export function parseSetValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed)) {
    // Keep leading-zero strings (like postal codes / account masks) as strings; coerce plain numbers.
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) || trimmed.includes(".")) return n;
  }
  return raw;
}

export function setNestedValue(
  target: Record<string, unknown>,
  dottedPath: string,
  value: unknown,
): void {
  const parts = dottedPath.split(".").filter(Boolean);
  if (parts.length === 0) {
    throw new CliError(`Invalid --set key "${dottedPath}"`, ExitCode.USAGE);
  }
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!;
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      throw new CliError(`Unsafe key "${k}" in --set`, ExitCode.USAGE);
    }
    const existing = cur[k];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") {
    throw new CliError(`Unsafe key "${leaf}" in --set`, ExitCode.USAGE);
  }
  cur[leaf] = value;
}

export async function buildRequestBody(
  global: GlobalOptions,
  stdinText: () => Promise<string>,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let base: Record<string, unknown> = {};

  const loadJsonText = (raw: string, source: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new CliError(`Invalid JSON in ${source}: ${(err as Error).message}`, ExitCode.USAGE);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError(`Expected a JSON object in ${source}`, ExitCode.USAGE);
    }
    return parsed as Record<string, unknown>;
  };

  if (global.dataFile) {
    const content = readFileSync(global.dataFile, "utf-8");
    base = { ...base, ...loadJsonText(content, global.dataFile) };
  }

  if (global.data !== undefined) {
    if (global.data === "@-") {
      const content = await stdinText();
      if (content.trim()) base = { ...base, ...loadJsonText(content, "stdin") };
    } else if (global.data.startsWith("@")) {
      const filePath = global.data.slice(1);
      const content = readFileSync(filePath, "utf-8");
      base = { ...base, ...loadJsonText(content, filePath) };
    } else {
      base = { ...base, ...loadJsonText(global.data, "--data") };
    }
  }

  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) base[k] = v;
    }
  }

  for (const pair of global.set) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new CliError(`Invalid --set "${pair}". Expected key=value`, ExitCode.USAGE);
    }
    const key = pair.slice(0, eq).trim();
    const val = parseSetValue(pair.slice(eq + 1));
    setNestedValue(base, key, val);
  }

  return base;
}
