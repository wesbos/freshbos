import { writeFileSync } from "node:fs";
import type { CommandResult, GlobalOptions, IoStreams, OutputFormat } from "./types";

const RAW_KEYS = new Set(["rawJson", "raw_json"]);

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
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function projectFields(value: unknown, fields: readonly string[]): unknown {
  if (fields.length === 0) return value;
  const projectOne = (item: unknown): unknown => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      out[f] = getNestedField(item, f);
    }
    return out;
  };
  if (Array.isArray(value)) return value.map(projectOne);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.data)) return { ...obj, data: obj.data.map(projectOne) };
    if (
      obj.data &&
      typeof obj.data === "object" &&
      !Array.isArray(obj.data) &&
      Array.isArray((obj.data as Record<string, unknown>).rows)
    ) {
      const inner = obj.data as Record<string, unknown>;
      return { ...obj, data: { ...inner, rows: (inner.rows as unknown[]).map(projectOne) } };
    }
    if (Array.isArray(obj.rows)) return { ...obj, rows: obj.rows.map(projectOne) };
    return projectOne(obj);
  }
  return value;
}

/** Extract tabular rows from common BosBooks API response shapes. */
export function extractRows(value: unknown): Record<string, unknown>[] | null {
  const unwrap = (v: unknown): unknown => {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      if (Array.isArray(obj.data)) return obj.data;
      if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
        const inner = obj.data as Record<string, unknown>;
        if (Array.isArray(inner.rows)) return inner.rows;
        if (Array.isArray(inner.items)) return inner.items;
        if (Array.isArray(inner.entries)) return inner.entries;
        if (Array.isArray(inner.results)) return inner.results;
        if (Array.isArray(inner.deliveries)) return inner.deliveries;
        if (Array.isArray(inner.tokens)) return inner.tokens;
        if (Array.isArray(inner.backups)) return inner.backups;
      }
      if (Array.isArray(obj.rows)) return obj.rows;
      if (Array.isArray(obj.items)) return obj.items;
      if (Array.isArray(obj.deliveries)) return obj.deliveries;
      if (Array.isArray(obj.tokens)) return obj.tokens;
      if (Array.isArray(obj.backups)) return obj.backups;
      if (Array.isArray(obj.businesses)) return obj.businesses;
      if (Array.isArray(obj.members)) return obj.members;
      if (Array.isArray(obj.roles)) return obj.roles;
    }
    return null;
  };

  const arr = unwrap(value);
  if (!Array.isArray(arr)) return null;
  return arr.map((item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : { value: item },
  );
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
  const escape = (s: string) => {
    if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
      return `"${s.replaceAll('"', '""')}"`;
    }
    return s;
  };
  const lines = [cols.map(escape).join(",")];
  for (const row of rows) {
    lines.push(cols.map((c) => escape(cellText(getNestedField(row, c)))).join(","));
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
  const trunc = (s: string) => {
    const clean = s.replaceAll(/\s+/g, " ").trim();
    return clean.length > maxWidth ? `${clean.slice(0, maxWidth - 1)}…` : clean;
  };
  const matrix = rows.map((row) => cols.map((c) => trunc(cellText(getNestedField(row, c)))));
  const widths = cols.map((c, idx) =>
    Math.max(c.length, ...matrix.map((r) => r[idx]?.length ?? 0)),
  );
  const header = cols.map((c, idx) => c.padEnd(widths[idx]!)).join("  ");
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  const body = matrix.map((r) => r.map((cell, idx) => cell.padEnd(widths[idx]!)).join("  "));
  return `${[header, rule, ...body].join("\n")}\n`;
}

function formatKeyValueTable(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj).filter(([k]) => !RAW_KEYS.has(k));
  if (entries.length === 0) return "(empty)\n";
  const keyWidth = Math.max(...entries.map(([k]) => k.length));
  const lines = entries.map(([k, v]) => {
    const val = cellText(v);
    return `${k.padEnd(keyWidth)}  ${val}`;
  });
  return `${lines.join("\n")}\n`;
}

function extractId(item: unknown, preferredField?: string): string | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const obj = item as Record<string, unknown>;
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
    const v = obj[key];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number") return String(v);
  }
  return undefined;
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

export function renderResult(
  result: CommandResult,
  format: OutputFormat,
  global: GlobalOptions,
  io: IoStreams,
): void {
  if (result.binary) {
    const outPath = global.output;
    if (outPath === "-") {
      io.stdout(result.binary.bytes);
      return;
    }
    if (outPath) {
      writeFileSync(outPath, result.binary.bytes);
      const meta = {
        ok: true,
        output: outPath,
        bytes: result.binary.bytes.byteLength,
        contentType: result.binary.contentType ?? null,
        filename: result.binary.filename ?? null,
      };
      if (format === "json" || format === "jsonl" || format === "raw") {
        io.stdout(`${JSON.stringify(meta)}\n`);
      } else {
        io.stdout(`Saved ${meta.bytes} bytes to ${outPath}\n`);
      }
      return;
    }
    // No --output given for binary payload: write raw bytes when piped, else inform stderr + stdout metadata.
    if (!io.isStdoutTty) {
      io.stdout(result.binary.bytes);
      return;
    }
    const target = result.binary.filename || "output.bin";
    writeFileSync(target, result.binary.bytes);
    io.stdout(`Saved ${result.binary.bytes.byteLength} bytes to ${target}\n`);
    return;
  }

  if (result.data === undefined) {
    if (result.message) io.stdout(`${result.message}\n`);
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
      } else if (projected && typeof projected === "object" && !Array.isArray(projected)) {
        const inner =
          (projected as Record<string, unknown>).data &&
          typeof (projected as Record<string, unknown>).data === "object" &&
          !Array.isArray((projected as Record<string, unknown>).data)
            ? ((projected as Record<string, unknown>).data as Record<string, unknown>)
            : (projected as Record<string, unknown>);
        io.stdout(formatCsv([inner], cols));
      } else {
        io.stdout(`${cellText(projected)}\n`);
      }
      return;
    }
    case "ids": {
      const rows = extractRows(projected);
      if (rows) {
        const ids = rows
          .map((r) => extractId(r, result.idField))
          .filter((id): id is string => Boolean(id));
        if (ids.length > 0) io.stdout(`${ids.join("\n")}\n`);
        return;
      }
      const root =
        projected &&
        typeof projected === "object" &&
        !Array.isArray(projected) &&
        (projected as Record<string, unknown>).data &&
        typeof (projected as Record<string, unknown>).data === "object"
          ? (projected as Record<string, unknown>).data
          : projected;
      const single = extractId(root, result.idField);
      if (single) {
        io.stdout(`${single}\n`);
      } else if (result.message) {
        io.stdout(`${result.message}\n`);
      } else if (typeof projected === "string") {
        io.stdout(`${projected}\n`);
      }
      return;
    }
    case "table": {
      const rows = extractRows(projected);
      if (rows) {
        io.stdout(formatTable(rows, cols));
        return;
      }
      if (projected && typeof projected === "object" && !Array.isArray(projected)) {
        const obj = projected as Record<string, unknown>;
        const target =
          obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
            ? (obj.data as Record<string, unknown>)
            : obj;
        io.stdout(formatKeyValueTable(target));
        return;
      }
      io.stdout(`${cellText(projected)}\n`);
      return;
    }
  }
}
