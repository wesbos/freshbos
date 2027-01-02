import { readFileSync } from "node:fs";
import { formatSafeJsonParseError } from "./security";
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

export function assertNoBodyFlags(global: GlobalOptions, command: string): void {
  if (global.data === undefined && global.dataFile === undefined && global.set.length === 0) return;
  throw new CliError(
    `"${command}" does not take --set, --data or --data-file. See its own flags with "bosbooks ${command} --help"`,
    ExitCode.USAGE,
  );
}

export function assertNoFields(global: GlobalOptions): void {
  if (!global.fields) return;
  throw new CliError("--fields can't be used with a file download", ExitCode.USAGE);
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

function isArrayIndex(part: string): boolean {
  return ARRAY_INDEX_RE.test(part);
}

/**
 * Set a dotted path inside a JSON body object, preserving and indexing arrays when a segment
 * is a non-negative integer (e.g. `lines.0.unitCost=5`).
 */
export function setNestedValue(
  target: Record<string, unknown>,
  dottedPath: string,
  value: unknown,
): void {
  const parts = dottedPath.split(".").filter(Boolean);
  if (parts.length === 0) {
    throw new CliError(`Invalid --set key "${dottedPath}"`, ExitCode.USAGE);
  }
  for (const part of parts) {
    if (UNSAFE_KEYS.has(part)) {
      throw new CliError(`Unsafe key "${part}" in --set`, ExitCode.USAGE);
    }
  }

  let cur: Record<string, unknown> | unknown[] = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!;
    const nextIsIndex = isArrayIndex(parts[i + 1]!);

    if (Array.isArray(cur)) {
      if (!isArrayIndex(k)) {
        throw new CliError(
          `Cannot access non-numeric property "${k}" on an array in --set "${dottedPath}"`,
          ExitCode.USAGE,
        );
      }
      const idx = Number(k);
      const existing = cur[idx];
      if (!existing || typeof existing !== "object") {
        cur[idx] = nextIsIndex ? [] : {};
      }
      cur = cur[idx] as Record<string, unknown> | unknown[];
    } else {
      const existing = Object.hasOwn(cur, k) ? cur[k] : undefined;
      if (existing && typeof existing === "object") {
        if (Array.isArray(existing) && !nextIsIndex) {
          throw new CliError(
            `Cannot access non-numeric property "${parts[i + 1]}" on array "${k}" in --set "${dottedPath}"`,
            ExitCode.USAGE,
          );
        }
        cur = existing as Record<string, unknown> | unknown[];
      } else {
        const nextContainer: Record<string, unknown> | unknown[] = nextIsIndex ? [] : {};
        cur[k] = nextContainer;
        cur = nextContainer;
      }
    }
  }

  const leaf = parts[parts.length - 1]!;
  if (Array.isArray(cur)) {
    if (!isArrayIndex(leaf)) {
      throw new CliError(
        `Cannot set non-numeric property "${leaf}" on an array in --set "${dottedPath}"`,
        ExitCode.USAGE,
      );
    }
    cur[Number(leaf)] = value;
  } else {
    cur[leaf] = value;
  }
}

function readJsonFile(filePath: string): string {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new CliError(
      `Could not read JSON file "${filePath}": ${(err as Error).message}`,
      ExitCode.USAGE,
    );
  }
}

function loadJsonObject(raw: string, source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(formatSafeJsonParseError(err, source), ExitCode.USAGE);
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
    base = { ...base, ...loadJsonObject(readJsonFile(global.dataFile), global.dataFile) };
  }

  if (global.data !== undefined) {
    if (global.data === "@-") {
      const content = await stdinText();
      if (content.trim()) base = { ...base, ...loadJsonObject(content, "stdin") };
    } else if (global.data.startsWith("@")) {
      const filePath = global.data.slice(1);
      base = { ...base, ...loadJsonObject(readJsonFile(filePath), filePath) };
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
      throw new CliError("Invalid --set argument. Expected key=value", ExitCode.USAGE);
    }
    setNestedValue(base, pair.slice(0, eq).trim(), parseSetValue(pair.slice(eq + 1)));
  }

  return base;
}
