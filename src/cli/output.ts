import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createWriteStream,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { csvCell } from "../shared/csv";
import { sanitizeDownloadFilename, sanitizeTerminalText } from "./security";
import type { BinaryPayload, CommandResult, GlobalOptions, IoStreams, OutputFormat } from "./types";
import { CliError, ExitCode } from "./types";

const RAW_KEYS = new Set(["rawJson", "raw_json"]);

const ROW_CONTAINER_KEYS = [
  "rows",
  "items",
  "entries",
  "results",
  "deliveries",
  "tokens",
  "backups",
  "businesses",
  "members",
  "roles",
  "taxPayments",
  "reconciliations",
  "accounts",
  "connections",
  "agreements",
  "templates",
  "notifications",
  "files",
  "emails",
  "webhooks",
  "teamMembers",
  "contacts",
  "transactions",
  "projects",
  "clients",
  "invoices",
  "estimates",
  "payments",
  "expenses",
  "bills",
  "vendors",
  "retainers",
  "taxes",
] as const;

const SINGLE_WRAPPER_KEYS = [
  "data",
  "reconciliation",
  "taxPayment",
  "webhook",
  "agreement",
  "template",
  "client",
  "invoice",
  "estimate",
  "expense",
  "payment",
  "project",
  "connection",
  "account",
  "business",
] as const;

/** Recursively strip duplicated `rawJson` / `raw_json` payloads so agent/script outputs stay compact. */
export function stripRawJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripRawJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (RAW_KEYS.has(k)) continue;
      out[k] = stripRawJson(v);
    }
    return out;
  }
  return value;
}

export function getNestedField(obj: unknown, fieldPath: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const parts = fieldPath.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return undefined;
    const rec = cur as Record<string, unknown>;
    cur = Object.hasOwn(rec, part) ? rec[part] : undefined;
  }
  return cur;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function projectFields(value: unknown, fields: readonly string[]): unknown {
  if (fields.length === 0) return value;
  const projectOne = (item: unknown): unknown => {
    if (!isPlainRecord(item)) return item;
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      out[f] = getNestedField(item, f);
    }
    return out;
  };
  if (Array.isArray(value)) return value.map(projectOne);
  if (isPlainRecord(value)) {
    if (Array.isArray(value.data)) {
      return { ...value, data: value.data.map(projectOne) };
    }
    if (isPlainRecord(value.data)) {
      const inner = value.data;
      if (!isSingleRecord(inner)) {
        for (const key of ROW_CONTAINER_KEYS) {
          if (Array.isArray(inner[key])) {
            return {
              ...value,
              data: { ...inner, [key]: (inner[key] as unknown[]).map(projectOne) },
            };
          }
        }
      }
      // Single-record `{ data: { ... } }` envelope (F-02): project inside `data`.
      return { ...value, data: projectOne(inner) };
    }
    if (!isSingleRecord(value)) {
      for (const key of ROW_CONTAINER_KEYS) {
        if (Array.isArray(value[key])) {
          return { ...value, [key]: (value[key] as unknown[]).map(projectOne) };
        }
      }
    }
    return projectOne(value);
  }
  return value;
}

function isSingleRecord(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.sourceId === "string" ||
    typeof obj.source_id === "string" ||
    typeof obj.id === "string" ||
    typeof obj.id === "number"
  );
}

function hasSingleWrapper(obj: Record<string, unknown>): boolean {
  for (const key of SINGLE_WRAPPER_KEYS) {
    if (key === "data") continue;
    const inner = obj[key];
    if (isPlainRecord(inner) && isSingleRecord(inner)) return true;
  }
  return false;
}

/** Extract tabular rows from common BosBooks API response shapes. */
export function extractRows(value: unknown): Record<string, unknown>[] | null {
  const unwrap = (v: unknown): unknown => {
    if (Array.isArray(v)) return v;
    if (isPlainRecord(v)) {
      if (Array.isArray(v.data)) return v.data;
      if (isPlainRecord(v.data) && !isSingleRecord(v.data) && !hasSingleWrapper(v.data)) {
        for (const key of ROW_CONTAINER_KEYS) {
          if (Array.isArray(v.data[key])) return v.data[key];
        }
      }
      if (!isSingleRecord(v) && !hasSingleWrapper(v)) {
        for (const key of ROW_CONTAINER_KEYS) {
          if (Array.isArray(v[key])) return v[key];
        }
      }
    }
    return null;
  };

  const arr = unwrap(value);
  if (!Array.isArray(arr)) return null;
  return arr.map((item) => (isPlainRecord(item) ? item : { value: item }));
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

function inferColumns(
  rows: readonly Record<string, unknown>[],
  preferred?: readonly string[],
): string[] {
  if (preferred && preferred.length > 0) return [...preferred];
  const seen = new Set<string>();
  const cols: string[] = [];
  for (const row of rows.slice(0, 20)) {
    for (const key of Object.keys(row)) {
      if (RAW_KEYS.has(key) || seen.has(key)) continue;
      seen.add(key);
      cols.push(key);
    }
  }
  return cols.slice(0, 10);
}

export function formatCsv(
  rows: readonly Record<string, unknown>[],
  columns?: readonly string[],
): string {
  const cols = inferColumns(rows, columns);
  // Reuse src/shared/csv.ts `csvCell` to neutralize spreadsheet formula injection (SEC-09).
  const lines = [cols.map((c) => csvCell(c)).join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => csvCell(getNestedField(row, c))).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function formatTable(
  rows: readonly Record<string, unknown>[],
  columns?: readonly string[],
  maxWidth = 60,
): string {
  if (rows.length === 0) return "(empty)\n";
  const cols = inferColumns(rows, columns);
  const safeCols = cols.map((c) => sanitizeTerminalText(c));
  const trunc = (s: string) => {
    const clean = sanitizeTerminalText(s).replaceAll(/\s+/g, " ").trim();
    return clean.length > maxWidth ? `${clean.slice(0, maxWidth - 1)}…` : clean;
  };
  const matrix = rows.map((row) => cols.map((c) => trunc(cellText(getNestedField(row, c)))));

  // Use explicit loops instead of Math.max(...array) to avoid stack overflow on 200k+ rows (P-11).
  const widths = safeCols.map((c) => c.length);
  for (const r of matrix) {
    for (let idx = 0; idx < cols.length; idx++) {
      const len = r[idx]?.length ?? 0;
      if (len > widths[idx]!) widths[idx] = len;
    }
  }

  const header = safeCols.map((c, idx) => c.padEnd(widths[idx]!)).join("  ");
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  const body = matrix.map((r) => r.map((cell, idx) => cell.padEnd(widths[idx]!)).join("  "));
  return `${[header, rule, ...body].join("\n")}\n`;
}

function formatKeyValueTable(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj).filter(([k]) => !RAW_KEYS.has(k));
  if (entries.length === 0) return "(empty)\n";
  let keyWidth = 0;
  for (const [k] of entries) {
    const safeLen = sanitizeTerminalText(k).length;
    if (safeLen > keyWidth) keyWidth = safeLen;
  }
  const lines = entries.map(([k, v]) => {
    const safeKey = sanitizeTerminalText(k);
    const val = sanitizeTerminalText(cellText(v)).replaceAll(/\r?\n/g, " ");
    return `${safeKey.padEnd(keyWidth)}  ${val}`;
  });
  return `${lines.join("\n")}\n`;
}

function extractId(item: unknown, preferredField?: string): string | undefined {
  if (!isPlainRecord(item)) return undefined;
  const candidates = [
    ...(preferredField ? [preferredField] : []),
    "sourceId",
    "source_id",
    "id",
    "businessId",
    "templateId",
    "grantId",
    "tokenId",
    "deliveryId",
  ];
  for (const key of candidates) {
    const v = item[key];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number") return String(v);
  }
  return undefined;
}

function unwrapSingleObject(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  for (const key of SINGLE_WRAPPER_KEYS) {
    if (isPlainRecord(value[key])) {
      return value[key] as Record<string, unknown>;
    }
  }
  return value;
}

async function writeBinaryToStdout(binary: BinaryPayload, io: IoStreams): Promise<void> {
  if (binary.stream) {
    const reader = binary.stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) io.stdout(value);
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (binary.bytes) {
    io.stdout(binary.bytes);
  }
}

async function streamBinaryToFd(binary: BinaryPayload, fd: number): Promise<number> {
  let totalBytes = 0;
  const ws = createWriteStream("", { fd, autoClose: false });
  if (binary.stream) {
    const nodeReadable = Readable.fromWeb(
      binary.stream as unknown as import("node:stream/web").ReadableStream,
    );
    nodeReadable.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
    });
    await pipeline(nodeReadable, ws);
  } else if (binary.bytes) {
    totalBytes = binary.bytes.byteLength;
    await pipeline(Readable.from([binary.bytes]), ws);
  }
  fsyncSync(fd);
  return totalBytes;
}

async function writeBinaryFile(
  targetPath: string,
  binary: BinaryPayload,
  opts: { overwrite: boolean },
): Promise<number> {
  if (!opts.overwrite) {
    // Exclusive creation with 0600 mode prevents path overwrite & TOCTOU races (SEC-01, SEC-12).
    let fd: number | undefined;
    try {
      fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        await binary.stream?.cancel().catch(() => undefined);
        throw new CliError(
          `Refusing to overwrite existing file "${targetPath}". Pass --output "${targetPath}" to overwrite.`,
          ExitCode.CONFLICT,
        );
      }
      throw new CliError(
        `Failed to create "${targetPath}": ${(err as Error).message}`,
        ExitCode.ERROR,
      );
    }
    try {
      const totalBytes = await streamBinaryToFd(binary, fd);
      closeSync(fd);
      fd = undefined;
      try {
        chmodSync(targetPath, 0o600);
      } catch {
        // Non-POSIX filesystems ignore chmod.
      }
      return totalBytes;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore.
        }
      }
      try {
        unlinkSync(targetPath);
      } catch {
        // Ignore.
      }
      throw err;
    }
  }

  // Explicit --output: stream to a 0600 temp file in the same dir and atomically rename (P-09, SEC-12).
  const dir = path.dirname(path.resolve(targetPath));
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const totalBytes = await streamBinaryToFd(binary, fd);
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
    renameSync(tmpPath, targetPath);
    return totalBytes;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore.
    }
    throw err;
  }
}

export function resolveOutputFormat(
  global: GlobalOptions,
  profileFormat: OutputFormat | undefined,
  isStdoutTty: boolean,
): OutputFormat {
  if (global.quiet) return "ids";
  if (global.format) return global.format;
  if (profileFormat) return profileFormat;
  return isStdoutTty ? "table" : "json";
}

export async function renderResult(
  result: CommandResult,
  format: OutputFormat,
  global: GlobalOptions,
  io: IoStreams,
): Promise<void> {
  if (result.binary) {
    const outPath = global.output;
    if (outPath === "-") {
      await writeBinaryToStdout(result.binary, io);
      return;
    }
    if (outPath) {
      const byteLength = await writeBinaryFile(outPath, result.binary, { overwrite: true });
      const meta = {
        ok: true,
        output: outPath,
        bytes: byteLength,
        contentType: result.binary.contentType ?? null,
        filename: result.binary.filename ?? null,
      };
      if (format === "json" || format === "jsonl" || format === "raw") {
        io.stdout(`${JSON.stringify(meta)}\n`);
      } else {
        io.stdout(`Saved ${meta.bytes} bytes to ${sanitizeTerminalText(outPath)}\n`);
      }
      return;
    }
    // No --output given for binary payload: stream raw bytes when piped, else save sanitized name exclusively.
    if (!io.isStdoutTty) {
      await writeBinaryToStdout(result.binary, io);
      return;
    }
    const target = sanitizeDownloadFilename(result.binary.filename);
    const byteLength = await writeBinaryFile(target, result.binary, { overwrite: false });
    io.stdout(`Saved ${byteLength} bytes to ${sanitizeTerminalText(target)}\n`);
    return;
  }

  if (result.data === undefined) {
    if (result.message) {
      const msg = io.isStdoutTty ? sanitizeTerminalText(result.message) : result.message;
      io.stdout(`${msg}\n`);
    }
    return;
  }

  const cleaned = global.includeRaw ? result.data : stripRawJson(result.data);
  const projected =
    global.fields && global.fields.length > 0 ? projectFields(cleaned, global.fields) : cleaned;
  const cols = global.fields && global.fields.length > 0 ? global.fields : result.columns;

  switch (format) {
    case "raw":
      io.stdout(`${JSON.stringify(result.data, null, 2)}\n`);
      return;
    case "json":
      io.stdout(`${JSON.stringify(projected, null, io.isStdoutTty ? 2 : undefined)}\n`);
      return;
    case "jsonl": {
      const rows = extractRows(projected);
      if (rows) {
        for (const r of rows) io.stdout(`${JSON.stringify(r)}\n`);
      } else {
        io.stdout(`${JSON.stringify(projected)}\n`);
      }
      return;
    }
    case "csv": {
      const rows = extractRows(projected);
      if (rows) {
        io.stdout(formatCsv(rows, cols));
      } else if (isPlainRecord(projected)) {
        const inner = unwrapSingleObject(projected) ?? projected;
        io.stdout(formatCsv([inner], cols));
      } else {
        io.stdout(`${csvCell(projected)}\n`);
      }
      return;
    }
    case "ids": {
      // Extract IDs from `cleaned` BEFORE `--fields` projection so `-q` works even with `--fields` (F-16).
      const formatId = (id: string) => (io.isStdoutTty ? sanitizeTerminalText(id) : id);
      if (isPlainRecord(cleaned) && cleaned.dryRun === true) {
        io.stdout(
          `${formatId(`${String(cleaned.method ?? "")} ${String(cleaned.url ?? "")}`.trim())}\n`,
        );
        return;
      }
      const rows = extractRows(cleaned);
      if (rows) {
        const ids = rows
          .map((r) => extractId(r, result.idField))
          .filter((id): id is string => Boolean(id));
        if (ids.length > 0) io.stdout(`${ids.map(formatId).join("\n")}\n`);
        return;
      }
      const root = unwrapSingleObject(cleaned) ?? cleaned;
      const single = extractId(root, result.idField);
      if (single) {
        io.stdout(`${formatId(single)}\n`);
      } else if (result.message) {
        io.stdout(`${formatId(result.message)}\n`);
      } else if (typeof cleaned === "string") {
        io.stdout(`${formatId(cleaned)}\n`);
      }
      return;
    }
    case "table": {
      const rows = extractRows(projected);
      if (rows) {
        io.stdout(formatTable(rows, cols));
        return;
      }
      if (isPlainRecord(projected)) {
        const target = unwrapSingleObject(projected) ?? projected;
        io.stdout(formatKeyValueTable(target));
        return;
      }
      const text = sanitizeTerminalText(cellText(projected));
      io.stdout(`${text}\n`);
      return;
    }
  }
}
