import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  createWriteStream,
  existsSync,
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
import { isatty } from "node:tty";
import { csvCell } from "../shared/csv";
import {
  escapeControlCharsForTtyJson,
  sanitizeDownloadFilename,
  sanitizeTerminalText,
  withRetryWarning,
} from "./security";
import type { BinaryPayload, CommandResult, GlobalOptions, IoStreams, OutputFormat } from "./types";
import { CliError, ExitCode } from "./types";

/** Duplicated raw payloads stripped by default unless `--include-raw` is passed. */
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
  "file",
] as const;

const MAX_CELL_WIDTH = 60;
const MAX_INFERRED_COLUMNS = 10;

/** Recursively strip duplicated `rawJson` / `raw_json` / `raw` payloads so agent/script outputs stay compact. */
export function stripRawJson(
  value: unknown,
  isRaw: (key: string) => boolean = (key) => RAW_KEYS.has(key),
): unknown {
  if (Array.isArray(value)) return value.map((item) => stripRawJson(item, isRaw));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isRaw(k)) continue;
      out[k] = stripRawJson(v, isRaw);
    }
    return out;
  }
  return value;
}

export function getNestedField(obj: unknown, fieldPath: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const parts = fieldPath.split(".");
  let cur: unknown = obj;
  if (Object.hasOwn(obj, fieldPath)) return (obj as Record<string, unknown>)[fieldPath];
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

type Row = Record<string, unknown>;

type Target = { path: string[] } & ({ rows: unknown[] } | { record: Row });

function locateInside(obj: Row, path: string[]): Target | null {
  if (isSingleRecord(obj)) return { path, record: obj };
  for (const key of SINGLE_WRAPPER_KEYS) {
    const inner = obj[key];
    if (isPlainRecord(inner) && isSingleRecord(inner)) {
      return { path: [...path, key], record: inner };
    }
  }
  for (const key of ROW_CONTAINER_KEYS) {
    const rows = obj[key];
    if (Array.isArray(rows)) return { path: [...path, key], rows };
  }
  return null;
}

function hasField(target: Target, field: string): boolean {
  return "rows" in target
    ? target.rows.some((row) => getNestedField(row, field) !== undefined)
    : getNestedField(target.record, field) !== undefined;
}

function locate(value: unknown, fields: readonly string[]): Target | null {
  if (Array.isArray(value)) return { path: [], rows: value };
  if (!isPlainRecord(value)) return null;
  const candidates: Target[] = [{ path: [], record: value }];
  if (Array.isArray(value.data)) {
    candidates.unshift({ path: ["data"], rows: value.data });
  } else if (isPlainRecord(value.data)) {
    candidates.unshift({ path: ["data"], record: value.data });
    const inner = locateInside(value.data, ["data"]);
    if (inner) candidates.unshift(inner);
  } else {
    const inner = locateInside(value, []);
    if (inner) candidates.unshift(inner);
  }
  const score = (t: Target) => fields.filter((f) => hasField(t, f)).length;
  return candidates.reduce((best, t) => (score(t) > score(best) ? t : best));
}

function projectOne(item: unknown, fields: readonly string[]): unknown {
  if (!isPlainRecord(item)) return item;
  return Object.fromEntries(fields.map((f) => [f, getNestedField(item, f)]));
}

type Picked = { record: Row; tree: unknown; missing: string[] };

function pickFields(root: unknown, target: readonly string[], fields: readonly string[]): Picked {
  const at = (path: readonly string[]) =>
    path.reduce<unknown>((value, key) => (value as Row)[key], root) as Row;
  const wrappers = Array.from({ length: target.length + 1 }, (_, up) =>
    target.slice(0, target.length - up),
  );
  const blocks = wrappers.flatMap((path) =>
    Object.keys(at(path)).flatMap((key) => (isPlainRecord(at(path)[key]) ? [[...path, key]] : [])),
  );
  const places = [...wrappers, ...blocks];
  const picked: Picked = { record: {}, tree: {}, missing: [] };
  for (const field of fields) {
    const place = places.find((path) => getNestedField(at(path), field) !== undefined);
    const value = place && getNestedField(at(place), field);
    picked.record[field] = value;
    if (place) picked.tree = replaceAt(picked.tree, [...place, field], value);
    else picked.missing.push(field);
  }
  return picked;
}

function replaceAt(value: unknown, path: readonly string[], part: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return part;
  const obj = value as Row | undefined;
  return { ...obj, [key]: replaceAt(obj?.[key], rest, part) };
}

function tableRows(rows: readonly unknown[]): Row[] {
  return rows.map((item) => (isPlainRecord(item) ? item : { value: item }));
}

function dropKeys(value: unknown, keys: readonly string[]): unknown {
  if (!isPlainRecord(value) || keys.length === 0) return value;
  const kept = Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));
  return isPlainRecord(kept.data) ? { ...kept, data: dropKeys(kept.data, keys) } : kept;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

function inferColumns(rows: readonly Row[]): string[] {
  const cols = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) cols.add(key);
  return [...cols].filter((key) => !RAW_KEYS.has(key));
}

export function formatCsv(
  rows: readonly Row[],
  columns?: readonly string[],
  opts?: { sanitizeForTty?: boolean; headings?: readonly string[] },
): string {
  const cols = columns?.length ? columns : inferColumns(rows);
  const sanitizeVal = (v: unknown) => {
    if (!opts?.sanitizeForTty) return v;
    if (typeof v === "string") return sanitizeTerminalText(v);
    if (v && typeof v === "object") return sanitizeTerminalText(JSON.stringify(v));
    return v;
  };
  const lines = [(opts?.headings ?? cols).map((c) => csvCell(sanitizeVal(c))).join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => csvCell(sanitizeVal(getNestedField(row, c)))).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function formatTable(
  rows: readonly Row[],
  columns?: readonly string[],
  opts?: { headings?: readonly string[] },
): string {
  if (rows.length === 0) return "(empty)\n";
  const cols = columns?.length ? columns : inferColumns(rows);
  const headings = (opts?.headings ?? cols).map((c) => sanitizeTerminalText(c));
  const trunc = (s: string) => {
    const clean = sanitizeTerminalText(s).replaceAll(/\s+/g, " ").trim();
    return clean.length > MAX_CELL_WIDTH ? `${clean.slice(0, MAX_CELL_WIDTH - 1)}…` : clean;
  };
  const matrix = rows.map((row) => cols.map((c) => trunc(cellText(getNestedField(row, c)))));

  const widths = headings.map((c) => c.length);
  for (const r of matrix) {
    for (let idx = 0; idx < cols.length; idx++) {
      const len = r[idx]?.length ?? 0;
      if (len > widths[idx]!) widths[idx] = len;
    }
  }

  const header = headings.map((c, idx) => c.padEnd(widths[idx]!)).join("  ");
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
    "fileSourceId",
    "expenseSourceId",
    "incomeSourceId",
  ];
  for (const key of candidates) {
    const v = item[key];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number") return String(v);
  }
  return undefined;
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
    // Use real backpressure-aware Node pipeline when streaming to process.stdout.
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

function isTerminal(targetPath: string): boolean {
  try {
    if (!statSync(targetPath).isCharacterDevice()) return false;
    const fd = openSync(targetPath, constants.O_WRONLY | constants.O_NOCTTY);
    try {
      return isatty(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function assertOutputWritable(output: string): void {
  if (output === "-") return;
  const refuse = (reason: string) =>
    new CliError(`Can't write to --output "${output}": ${reason}`, ExitCode.USAGE);
  const resolved = path.resolve(output);
  let dir = path.dirname(resolved);
  let statError: string | undefined;
  try {
    const target = statSync(output);
    if (target.isDirectory()) throw refuse("it is a folder");
    if (!target.isFile()) {
      try {
        if (target.isCharacterDevice()) {
          closeSync(openSync(output, constants.O_WRONLY | constants.O_NOCTTY));
        } else {
          accessSync(output, constants.W_OK);
        }
      } catch {
        throw refuse("it is not writable");
      }
      return;
    }
    dir = path.dirname(realpathSync(output));
  } catch (err) {
    if (err instanceof CliError) throw err;
    statError = (err as NodeJS.ErrnoException).code;
    if (output.endsWith("/") || output.endsWith(path.sep)) dir = resolved;
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw refuse(`the folder "${dir}" does not exist`);
  }
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    throw refuse(`the folder "${dir}" is not writable`);
  }
  if (statError && statError !== "ENOENT") throw refuse(statError);
}

async function saveToFile(
  targetPath: string,
  binary: BinaryPayload,
  opts: { overwrite: boolean },
): Promise<number> {
  try {
    return await writeBinaryFile(targetPath, binary, opts);
  } catch (err) {
    if (err instanceof CliError) throw err;
    const reason = (err as Error).message.split(", ")[0];
    throw new CliError(`Could not write to "${targetPath}": ${reason}`, ExitCode.ERROR);
  }
}

async function writeBinaryFile(
  rawTargetPath: string,
  binary: BinaryPayload,
  opts: { overwrite: boolean },
): Promise<number> {
  // Support non-regular targets like /dev/null or named pipes directly without temp+rename.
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

  // Follow symlinks when overwriting an explicit --output symlink.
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

  // Always stream into a 0600 temp file in the target dir and clean up on SIGINT/SIGTERM/SIGHUP.
  const dir = path.dirname(path.resolve(targetPath));
  const tmpPath = path.join(dir, `.bosbooks.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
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
      // Atomic no-overwrite commit via hard link; fall back to O_EXCL sentinel + rename on exFAT/non-link FS.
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
  changeMade = false,
): Promise<void> {
  const write = (output: () => void) => {
    try {
      output();
    } catch (err) {
      if (!changeMade) throw err;
      throw new CliError(
        `${(err as Error).message}. The change was made. Don't run the command again.`,
        ExitCode.ERROR,
      );
    }
  };
  if (result.binary) {
    const fail = (err: unknown): never => {
      throw changeMade && err instanceof CliError
        ? new CliError(withRetryWarning(err.message), err.exitCode)
        : err;
    };
    const outPath = global.output;
    if (outPath === "-") {
      await writeBinaryToStdout(result.binary, io).catch(fail);
      return;
    }
    if (outPath) {
      const byteLength = await saveToFile(outPath, result.binary, { overwrite: true }).catch(fail);
      const meta = {
        ok: true,
        output: outPath,
        bytes: byteLength,
        contentType: result.binary.contentType ?? null,
        filename: result.binary.filename ?? null,
      };
      if (format === "json" || format === "jsonl" || format === "raw") {
        const json = JSON.stringify(meta);
        write(() => io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(json) : json}\n`));
      } else {
        write(() => io.stdout(`Saved ${meta.bytes} bytes to ${sanitizeTerminalText(outPath)}\n`));
      }
      return;
    }
    if (!io.isStdoutTty) {
      await writeBinaryToStdout(result.binary, io).catch(fail);
      return;
    }
    const target = sanitizeDownloadFilename(result.binary.filename);
    const byteLength = await saveToFile(target, result.binary, { overwrite: false }).catch(fail);
    write(() => io.stdout(`Saved ${byteLength} bytes to ${sanitizeTerminalText(target)}\n`));
    return;
  }

  if (result.data === undefined) {
    if (result.message) {
      const msg = io.isStdoutTty ? sanitizeTerminalText(result.message) : result.message;
      write(() => io.stdout(`${msg}\n`));
    }
    return;
  }

  const print = (target: IoStreams) => write(() => renderData(result, format, global, target));
  const isDryRun = isPlainRecord(result.data) && result.data.dryRun === true;
  if (global.output && global.output !== "-" && !isDryRun) {
    let text = "";
    const fileIo: IoStreams = {
      ...io,
      stdout: (chunk) => (text += chunk),
      isStdoutTty: isTerminal(global.output),
    };
    renderData(result, format, global, fileIo);
    const bytes = new TextEncoder().encode(text);
    try {
      await saveToFile(global.output, { bytes }, { overwrite: true });
    } catch (err) {
      if (!changeMade) throw err;
      print({ ...io, stderr: () => undefined });
      throw new CliError(
        `${(err as Error).message}. The change was made and its result is on stdout. Don't run the command again.`,
        ExitCode.ERROR,
      );
    }
    io.stderr(`Saved ${bytes.byteLength} bytes to ${global.output}\n`);
    return;
  }
  print(io);
}

function renderData(
  result: CommandResult,
  format: OutputFormat,
  global: GlobalOptions,
  io: IoStreams,
): void {
  const writeText = (text: string) =>
    io.stdout(`${io.isStdoutTty ? sanitizeTerminalText(text) : text}\n`);
  const writeJson = (value: unknown, indent?: number) => {
    const json = JSON.stringify(value, null, indent);
    io.stdout(`${io.isStdoutTty ? escapeControlCharsForTtyJson(json) : json}\n`);
  };

  if (format === "raw") {
    writeJson(result.data, 2);
    return;
  }

  const isDryRun = isPlainRecord(result.data) && result.data.dryRun === true;
  const fields = isDryRun || format === "ids" ? [] : (global.fields ?? []);
  const bulk = (result.bulkKeys ?? []).filter(
    (key) => !fields.some((f) => f === key || f.startsWith(`${key}.`)),
  );
  const cleaned = global.includeRaw ? result.data : stripRawJson(dropKeys(result.data, bulk));
  const located = locate(cleaned, fields);
  const picked =
    located && "record" in located && fields.length > 0
      ? pickFields(cleaned, located.path, fields)
      : null;
  const record = picked?.record ?? (located && "record" in located ? located.record : null);
  let list = located && "rows" in located ? located.rows : null;
  if (list && fields.length > 0) list = list.map((row) => projectOne(row, fields));
  else if (list && !global.includeRaw) {
    list = stripRawJson(list, (key) => key.endsWith("Json")) as unknown[];
  }
  const rows = list && tableRows(list);

  const missing =
    picked?.missing ??
    (located && list?.length ? fields.filter((field) => !hasField(located, field)) : []);
  if (missing.length > 0) {
    io.stderr(`No such field in the output: ${missing.join(", ")}\n`);
  }
  if (rows && result.rowsNote && ["table", "csv", "jsonl"].includes(format)) {
    io.stderr(`${result.rowsNote}\n`);
  }

  switch (format) {
    case "json":
    case "jsonl": {
      if (format === "jsonl" && rows) {
        for (const r of rows) writeJson(r);
        return;
      }
      const shown = list && located ? replaceAt(cleaned, located.path, list) : cleaned;
      writeJson(picked?.tree ?? shown, format === "json" && io.isStdoutTty ? 2 : undefined);
      return;
    }
    case "csv":
    case "table": {
      const sanitizeForTty = io.isStdoutTty;
      if (result.table && fields.length === 0) {
        const { headings, keys, rows: lines } = result.table;
        io.stdout(
          format === "csv"
            ? formatCsv(lines, keys, { sanitizeForTty, headings })
            : formatTable(lines, keys, { headings }),
        );
        return;
      }
      if (rows) {
        let cols = fields.length > 0 ? fields : result.columns;
        if (format === "csv") {
          io.stdout(formatCsv(rows, cols, { sanitizeForTty }));
          return;
        }
        if (!cols?.length) {
          const every = inferColumns(rows);
          cols = every.slice(0, MAX_INFERRED_COLUMNS);
          if (every.length > cols.length) {
            io.stderr(
              `Showing ${cols.length} of ${every.length} columns. Use --fields or --format json for the rest.\n`,
            );
          }
        }
        io.stdout(formatTable(rows, cols));
        return;
      }
      if (record) {
        io.stdout(
          format === "csv"
            ? formatCsv([record], fields, { sanitizeForTty })
            : formatKeyValueTable(record),
        );
        return;
      }
      if (format === "csv") writeText(csvCell(cleaned));
      else writeText(cellText(cleaned));
      return;
    }
    case "ids": {
      if (isDryRun) {
        const { method, url } = result.data as Row;
        writeText(`${String(method ?? "")} ${String(url ?? "")}`.trim());
        return;
      }
      if (rows) {
        const ids = rows.flatMap((r) => extractId(r, result.idField) ?? []);
        if (ids.length > 0) writeText(ids.join("\n"));
        else if (rows.length > 0) {
          io.stderr("These rows have no id to print. Use --format json to see them.\n");
        }
        return;
      }
      if (result.idsNote) io.stderr(`${result.idsNote}\n`);
      const id = extractId(record, result.idField) ?? result.message;
      if (id) writeText(id);
      else if (typeof cleaned === "string") writeText(cleaned);
      return;
    }
  }
}
