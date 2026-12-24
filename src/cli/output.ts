import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createWriteStream,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { csvCell } from "../shared/csv";
import {
  escapeControlCharsForTtyJson,
  sanitizeDownloadFilename,
  sanitizeTerminalText,
} from "./security";
import type { BinaryPayload, CommandResult, GlobalOptions, IoStreams, OutputFormat } from "./types";
import { CliError, ExitCode } from "./types";

/** Duplicated raw payloads stripped by default unless `--include-raw` is passed (N-21). */
const RAW_KEYS = new Set(["rawJson", "raw_json", "raw"]);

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
  "candidates",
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
] as const;

/** Recursively strip duplicated `rawJson` / `raw_json` / `raw` payloads so agent/script outputs stay compact. */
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

function isSingleRecord(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.sourceId === "string" ||
    typeof obj.source_id === "string" ||
    typeof obj.id === "string" ||
    typeof obj.id === "number" ||
    typeof obj.authenticated === "boolean"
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
      // Handle nested single-record envelopes such as `{ data: { expense: { ... }, category, taxes } }` (R3-4).
      for (const key of SINGLE_WRAPPER_KEYS) {
        if (key === "data") continue;
        if (isPlainRecord(inner[key]) && isSingleRecord(inner[key] as Record<string, unknown>)) {
          return { ...value, data: { ...inner, [key]: projectOne(inner[key]) } };
        }
      }
      if (!isSingleRecord(inner) && !hasSingleWrapper(inner)) {
        for (const key of ROW_CONTAINER_KEYS) {
          if (Array.isArray(inner[key])) {
            return {
              ...value,
              data: { ...inner, [key]: (inner[key] as unknown[]).map(projectOne) },
            };
          }
        }
      }
      return { ...value, data: projectOne(inner) };
    }
    // Project wrapped single records such as `{ reconciliation: { ... } }` (N-21).
    for (const key of SINGLE_WRAPPER_KEYS) {
      if (key === "data") continue;
      if (isPlainRecord(value[key]) && isSingleRecord(value[key] as Record<string, unknown>)) {
        return { ...value, [key]: projectOne(value[key]) };
      }
    }
    if (!isSingleRecord(value) && !fields.some((f) => getNestedField(value, f) !== undefined)) {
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
  opts?: { sanitizeForTty?: boolean },
): string {
  const cols = inferColumns(rows, columns);
  const sanitizeVal = (v: unknown) => {
    if (!opts?.sanitizeForTty) return v;
    if (typeof v === "string") return sanitizeTerminalText(v);
    if (v && typeof v === "object") return sanitizeTerminalText(JSON.stringify(v));
    return v;
  };
  const headerCols = opts?.sanitizeForTty ? cols.map(sanitizeTerminalText) : cols;
  const lines = [headerCols.map((c) => csvCell(c)).join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => csvCell(sanitizeVal(getNestedField(row, c)))).join(","));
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
  if (isPlainRecord(value.data)) {
    const inner = value.data;
    // Unwrap nested single records inside `data` (e.g. `expenses get` -> `{ data: { expense: { ... } } }`, R3-4).
    for (const key of SINGLE_WRAPPER_KEYS) {
      if (key === "data") continue;
      if (isPlainRecord(inner[key]) && isSingleRecord(inner[key] as Record<string, unknown>)) {
        return inner[key] as Record<string, unknown>;
      }
    }
    return inner;
  }
  for (const key of SINGLE_WRAPPER_KEYS) {
    if (key === "data") continue;
    if (isPlainRecord(value[key]) && isSingleRecord(value[key] as Record<string, unknown>)) {
      return value[key] as Record<string, unknown>;
    }
  }
  return value;
}

function isNetworkStreamError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EPIPE") return false;
  if (
    err.name === "TimeoutError" ||
    err.name === "AbortError" ||
    err.name === "TypeError" ||
    err.message === "terminated" ||
    code === "UND_ERR_SOCKET" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "ECONNRESET" ||
    code === "ERR_STREAM_PREMATURE_CLOSE"
  ) {
    return true;
  }
  return false;
}

function wrapDownloadError(err: unknown, sourceUrl?: string): Error {
  if (err instanceof CliError) return err;
  if (isNetworkStreamError(err)) {
    const label = sourceUrl ? ` from ${sourceUrl}` : "";
    const msg =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? `Download timed out${label}`
        : `Network error during download${label}: ${err instanceof Error ? err.message : String(err)}`;
    return new CliError(msg, ExitCode.NETWORK);
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function writeBinaryToStdout(binary: BinaryPayload, io: IoStreams): Promise<void> {
  if (binary.stream) {
    // Use real backpressure-aware Node pipeline when streaming to process.stdout (R2-02).
    if (io.stdoutStream) {
      const nodeReadable = Readable.fromWeb(
        binary.stream as unknown as import("node:stream/web").ReadableStream,
      );
      try {
        await pipeline(nodeReadable, io.stdoutStream, { end: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EPIPE") return;
        throw wrapDownloadError(err, binary.sourceUrl);
      }
      return;
    }

    const reader = binary.stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) io.stdout(value);
      }
    } catch (err) {
      throw wrapDownloadError(err, binary.sourceUrl);
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (binary.bytes) {
    if (io.stdoutStream) {
      try {
        await pipeline(Readable.from([binary.bytes]), io.stdoutStream, { end: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EPIPE") return;
        throw err;
      }
    } else {
      io.stdout(binary.bytes);
    }
  }
}

async function streamBinaryToFd(
  binary: BinaryPayload,
  fd: number,
  targetPath: string,
  syncFd: boolean,
): Promise<number> {
  let totalBytes = 0;
  const ws = createWriteStream(targetPath, { fd, autoClose: false });
  try {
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
  } catch (err) {
    throw wrapDownloadError(err, binary.sourceUrl);
  }
  if (syncFd) {
    try {
      fsyncSync(fd);
    } catch {
      // Some special files / filesystems do not support fsync.
    }
  }
  return totalBytes;
}

function isNonRegularTarget(targetPath: string): boolean {
  try {
    const st = statSync(targetPath);
    return !st.isFile() && !st.isDirectory();
  } catch {
    return false;
  }
}

async function writeBinaryFile(
  rawTargetPath: string,
  binary: BinaryPayload,
  opts: { overwrite: boolean },
): Promise<number> {
  // Support non-regular targets like /dev/null or named pipes directly without temp+rename (R2-11, R2-14).
  if (opts.overwrite && isNonRegularTarget(rawTargetPath)) {
    const fd = openSync(rawTargetPath, constants.O_WRONLY);
    try {
      return await streamBinaryToFd(binary, fd, rawTargetPath, false);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }

  // Follow symlinks when overwriting an explicit --output symlink (R2-14).
  let targetPath = rawTargetPath;
  if (opts.overwrite) {
    try {
      if (lstatSync(rawTargetPath).isSymbolicLink()) {
        targetPath = realpathSync(rawTargetPath);
      }
    } catch {
      // Target does not exist yet.
    }
  } else {
    // Fast-fail if default download target already exists before streaming bytes.
    try {
      lstatSync(targetPath);
      await binary.stream?.cancel().catch(() => undefined);
      throw new CliError(
        `Refusing to overwrite existing file "${targetPath}". Pass --output "${targetPath}" to overwrite.`,
        ExitCode.CONFLICT,
      );
    } catch (err) {
      if (err instanceof CliError) throw err;
    }
  }

  // Always stream into a 0600 temp file in the target dir and clean up on SIGINT/SIGTERM/SIGHUP (R2-06, SEC-12).
  const dir = path.dirname(path.resolve(targetPath));
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  let fd: number | undefined;
  let committed = false;

  const cleanupTmp = () => {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
      fd = undefined;
    }
    if (!committed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore.
      }
    }
  };

  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const h = () => {
      cleanupTmp();
      process.removeAllListeners(sig);
      process.kill(process.pid, sig);
    };
    handlers.set(sig, h);
    process.on(sig, h);
  }

  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const totalBytes = await streamBinaryToFd(binary, fd, tmpPath, true);
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }

    if (opts.overwrite) {
      renameSync(tmpPath, targetPath);
      committed = true;
    } else {
      // Atomic no-overwrite commit via hard link; fall back to O_EXCL sentinel + rename on exFAT/non-link FS (R2-06, R3-05).
      try {
        linkSync(tmpPath, targetPath);
        committed = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          throw new CliError(
            `Refusing to overwrite existing file "${targetPath}". Pass --output "${targetPath}" to overwrite.`,
            ExitCode.CONFLICT,
          );
        }
        // Filesystem without hard-link support (e.g. exFAT / FAT32): claim target exclusively then rename over it.
        let claimFd: number | undefined;
        try {
          claimFd = openSync(
            targetPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
        } catch (claimErr) {
          if ((claimErr as NodeJS.ErrnoException)?.code === "EEXIST") {
            throw new CliError(
              `Refusing to overwrite existing file "${targetPath}". Pass --output "${targetPath}" to overwrite.`,
              ExitCode.CONFLICT,
            );
          }
          throw err;
        } finally {
          if (claimFd !== undefined) {
            try {
              closeSync(claimFd);
            } catch {
              // Ignore.
            }
          }
        }
        renameSync(tmpPath, targetPath);
        committed = true;
      } finally {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore.
        }
      }
    }
    return totalBytes;
  } catch (err) {
    cleanupTmp();
    throw err;
  } finally {
    for (const [sig, h] of handlers) {
      process.off(sig, h);
    }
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
    if (outPath === "-" || outPath === "/dev/stdout") {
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
        const json = JSON.stringify(meta);
        io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(json) : json}\n`);
      } else {
        io.stdout(`Saved ${meta.bytes} bytes to ${sanitizeTerminalText(outPath)}\n`);
      }
      return;
    }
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
    case "raw": {
      const json = JSON.stringify(result.data, null, 2);
      io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(json) : json}\n`);
      return;
    }
    case "json": {
      const json = JSON.stringify(projected, null, io.isStdoutTty ? 2 : undefined);
      io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(json) : json}\n`);
      return;
    }
    case "jsonl": {
      const rows = extractRows(projected);
      if (rows) {
        for (const r of rows) {
          const line = JSON.stringify(r);
          io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(line) : line}\n`);
        }
      } else {
        const line = JSON.stringify(projected);
        io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(line) : line}\n`);
      }
      return;
    }
    case "csv": {
      const csvOpts = { sanitizeForTty: io.isStdoutTty };
      const rows = extractRows(projected);
      if (rows) {
        io.stdout(formatCsv(rows, cols, csvOpts));
      } else if (isPlainRecord(projected)) {
        const inner = unwrapSingleObject(projected) ?? projected;
        io.stdout(formatCsv([inner], cols, csvOpts));
      } else {
        const val = io.isStdoutTty ? sanitizeTerminalText(cellText(projected)) : projected;
        io.stdout(`${csvCell(val)}\n`);
      }
      return;
    }
    case "ids": {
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
