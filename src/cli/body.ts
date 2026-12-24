import { readFileSync } from "node:fs";
import type { GlobalOptions } from "./types";
import { CliError, ExitCode } from "./types";

/**
 * Parse a `--set key=value` value as JSON when valid (booleans, null, arrays, objects,
 * plain numbers without leading zeros), otherwise preserve as a string.
 */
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
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) || trimmed.includes(".")) return n;
  }
  return raw;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
    if (UNSAFE_KEYS.has(k)) throw new CliError(`Unsafe key "${k}" in --set`, ExitCode.USAGE);
    const existing = cur[k];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (UNSAFE_KEYS.has(leaf)) throw new CliError(`Unsafe key "${leaf}" in --set`, ExitCode.USAGE);
  cur[leaf] = value;
}

function loadJsonObject(raw: string, source: string): Record<string, unknown> {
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
}

export async function buildRequestBody(
  global: GlobalOptions,
  stdinText: () => Promise<string>,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let base: Record<string, unknown> = {};

  if (global.dataFile) {
    base = { ...base, ...loadJsonObject(readFileSync(global.dataFile, "utf-8"), global.dataFile) };
  }

  if (global.data !== undefined) {
    if (global.data === "@-") {
      const content = await stdinText();
      if (content.trim()) base = { ...base, ...loadJsonObject(content, "stdin") };
    } else if (global.data.startsWith("@")) {
      const filePath = global.data.slice(1);
      base = { ...base, ...loadJsonObject(readFileSync(filePath, "utf-8"), filePath) };
    } else {
      base = { ...base, ...loadJsonObject(global.data, "--data") };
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
    setNestedValue(base, pair.slice(0, eq).trim(), parseSetValue(pair.slice(eq + 1)));
  }

  return base;
}
