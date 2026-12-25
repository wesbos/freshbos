import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import type { CommandContext, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";

export type Query = Record<string, string | number | boolean | undefined>;

const DEFAULT_PAGE_SIZE = 30;
const PAGE_MAX = 500;

export const PAGING_OPTIONS: readonly OptionSpec[] = [
  {
    name: "limit",
    type: "number",
    integer: true,
    min: 1,
    description: `Maximum number of rows (default ${DEFAULT_PAGE_SIZE})`,
  },
  {
    name: "offset",
    type: "number",
    integer: true,
    min: 0,
    description: "Rows to skip before the first one",
  },
  {
    name: "page",
    type: "number",
    integer: true,
    min: 1,
    description: "1-indexed page number (instead of --offset)",
  },
  {
    name: "page-size",
    type: "number",
    integer: true,
    min: 1,
    description: `Rows per page (default ${DEFAULT_PAGE_SIZE})`,
  },
  {
    name: "all",
    type: "boolean",
    description: "Return every matching row (instead of the paging options)",
  },
];

export const PAGING_OPTION_NAMES = PAGING_OPTIONS.map((o) => o.name);

export type EveryRow =
  | "ids"
  | {
      query?: Query;
      resource?: string;
      fields?: readonly string[];
      complete?: (ctx: CommandContext, rows: Row[]) => Promise<Row[] | undefined>;
    };

export type ListPaging =
  | { kind: "whole" }
  | { kind: "total"; every?: EveryRow }
  | { kind: "next"; max: number };

type Paging = { all: true } | { all: false; limit: number; offset: number };
export type Row = Record<string, unknown>;
type Envelope = Record<string, unknown>;
type Page = { envelope: Envelope; rows: Row[]; total: number };

export function resolvePaging(options: Record<string, unknown>): Paging {
  const given = (name: string) => options[name] !== undefined;
  if (options.all === true) {
    const clash = PAGING_OPTION_NAMES.find((name) => name !== "all" && given(name));
    if (clash) {
      throw new CliError(
        `--all returns every row, so it can't be used with --${clash}`,
        ExitCode.USAGE,
      );
    }
    return { all: true };
  }
  for (const [a, b] of [
    ["page", "offset"],
    ["page-size", "limit"],
  ] as const) {
    if (given(a) && given(b)) {
      throw new CliError(`Pass --${a} or --${b}, not both`, ExitCode.USAGE);
    }
  }
  const limit = (options.limit ?? options["page-size"] ?? DEFAULT_PAGE_SIZE) as number;
  const page = (options.page ?? 1) as number;
  return {
    all: false,
    limit,
    offset: (options.offset as number | undefined) ?? (page - 1) * limit,
  };
}

function rowId(row: unknown): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  const r = row as Row;
  const id = r.sourceId ?? r.source_id ?? r.id;
  return id === undefined || id === null ? undefined : String(id);
}

function rowsOf(value: unknown): Row[] {
  if (Array.isArray(value)) return value;
  throw new CliError("The server's answer holds no list. Is this a BosBooks server?");
}

function listMoved(): CliError {
  return new CliError(
    "The list changed while it was being read, so the result would be incomplete. Try again.",
    ExitCode.CONFLICT,
  );
}

async function readTotalPage(ctx: CommandContext, endpoint: string, query: Query): Promise<Page> {
  const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
    query,
    timeoutMs: query.all || query.limit === PAGE_MAX ? LONG_OPERATION_TIMEOUT_MS : undefined,
  });
  const data = envelope.data as { rows?: unknown; total?: number } | undefined;
  const rows = rowsOf(data?.rows);
  return { envelope, rows, total: data?.total ?? rows.length };
}

const matches = (row: Row, only: Query) =>
  Object.entries(only).every(([field, value]) => value === undefined || row[field] === value);

const VISIBILITY_OF_VIEW: Record<string, Query> = {
  active: { includeArchived: "1" },
  archived: { visibilityState: "archived" },
  deleted: { visibilityState: "deleted" },
};

async function readJoined(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  every: Exclude<EveryRow, "ids">,
  only: Query,
): Promise<Row[] | "moved" | undefined> {
  let whole: Map<unknown, Row> | undefined;
  if (every.resource) {
    const { data } = await ctx.client.requestJson<Envelope>(
      "GET",
      `/api/resources/${every.resource}`,
      {
        query: { ...VISIBILITY_OF_VIEW[String(query.view ?? "active")], ...only },
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
      },
    );
    whole = new Map(rowsOf(data).map((row) => [row.sourceId, row]));
    if (whole.size === 0) return [];
  }
  const { rows: listed } = await readTotalPage(ctx, endpoint, { ...query, all: 1, ...every.query });
  if (!whole) return listed;
  const rows: Row[] = [];
  for (const row of listed) {
    if (!matches(row, only)) continue;
    const record = whole.get(row.sourceId);
    if (!record) return "moved";
    if (
      row.visibilityState !== undefined &&
      Number(row.visibilityState ?? 0) !== Number(record.visibilityState ?? 0)
    ) {
      return "moved";
    }
    rows.push({
      ...record,
      ...Object.fromEntries((every.fields ?? []).map((field) => [field, row[field]])),
    });
  }
  return every.complete ? every.complete(ctx, rows) : rows;
}

async function readEveryPage(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  checkIds: boolean,
): Promise<Page> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await readTotalPage(ctx, endpoint, { ...query, limit: PAGE_MAX, offset: 0 });
    const rows = [...first.rows];
    let moved = false;
    while (!moved && rows.length < first.total) {
      const page = await readTotalPage(ctx, endpoint, {
        ...query,
        limit: PAGE_MAX,
        offset: rows.length,
      });
      moved = page.total !== first.total || page.rows.length === 0;
      rows.push(...page.rows);
    }
    const ids = rows.map(rowId);
    moved ||= rows.length !== first.total || new Set(ids).size !== rows.length;
    if (!moved && checkIds && first.rows.length < first.total) {
      const now = await readTotalPage(ctx, endpoint, { ...query, all: 1 });
      moved = now.rows.length !== rows.length || now.rows.some((row, i) => rowId(row) !== ids[i]);
    }
    if (!moved) return { ...first, rows };
  }
  throw listMoved();
}

async function readEveryRow(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  every: EveryRow | undefined,
  only: Query,
): Promise<Page> {
  if (every === undefined || every === "ids") {
    return readEveryPage(ctx, endpoint, query, every === "ids");
  }
  const first = await readTotalPage(ctx, endpoint, { ...query, limit: PAGE_MAX, offset: 0 });
  if (first.rows.length >= first.total) return first;
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows = await readJoined(ctx, endpoint, query, every, only);
    if (rows === undefined) return readEveryPage(ctx, endpoint, query, true);
    if (rows !== "moved") return { ...first, rows };
  }
  throw listMoved();
}

async function readUpTo(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  max: number,
  start: number,
  wanted: number,
): Promise<{ envelope: Envelope; rows: Row[]; end: number }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    let first: Envelope | undefined;
    let offset = start;
    let more = true;
    while (more && rows.length < wanted) {
      const limit = Math.min(max, wanted - rows.length);
      const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
        query: { ...query, limit, offset },
      });
      first ??= envelope;
      for (const row of rowsOf(envelope.data)) {
        seen.add(rowId(row) ?? `#${rows.length}`);
        rows.push(row);
      }
      more = typeof envelope.nextOffset === "number";
      offset = (envelope.nextOffset as number | null) ?? offset + limit;
    }
    if (seen.size === rows.length) return { envelope: first ?? {}, rows, end: offset };
  }
  throw listMoved();
}

function hintMore(ctx: CommandContext, offset: number, shown: number, total?: number): void {
  const range = offset > 0 ? `rows ${offset + 1}-${offset + shown}` : String(shown);
  const rest =
    total === undefined
      ? `${offset > 0 ? "" : shown === 1 ? " row" : " rows"}. More exist.`
      : ` of ${total}.`;
  ctx.io.stderr(`Showing ${range}${rest} Use --all for every row.\n`);
}

export async function fetchList(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  how: ListPaging,
  only: Query = {},
): Promise<Envelope> {
  const paging = resolvePaging(ctx.options);

  if (how.kind === "whole") {
    if (paging.all) {
      const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
        query,
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
      });
      rowsOf(envelope.data);
      return envelope;
    }
    const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
      query: { ...query, limit: paging.limit + 1, offset: paging.offset },
    });
    const rows = rowsOf(envelope.data);
    if (rows.length <= paging.limit) return envelope;
    hintMore(ctx, paging.offset, paging.limit);
    return { ...envelope, data: rows.slice(0, paging.limit) };
  }

  if (how.kind === "next") {
    const start = paging.all ? 0 : paging.offset;
    const wanted = paging.all ? Number.POSITIVE_INFINITY : paging.limit + 1;
    const { envelope, rows, end } = await readUpTo(ctx, endpoint, query, how.max, start, wanted);
    const more = rows.length === wanted;
    if (more) hintMore(ctx, start, wanted - 1);
    return {
      ...envelope,
      ...(envelope.hasMore === undefined ? {} : { hasMore: more }),
      nextOffset: more ? end - 1 : null,
      data: more ? rows.slice(0, -1) : rows,
    };
  }

  const filtered = Object.values(only).some((value) => value !== undefined);
  let page: Page;
  if (paging.all || filtered || paging.limit > PAGE_MAX) {
    page = await readEveryRow(ctx, endpoint, query, how.every, only);
    const kept = page.rows.filter((row) => matches(row, only));
    const rows = paging.all ? kept : kept.slice(paging.offset, paging.offset + paging.limit);
    page = { ...page, rows, total: kept.length };
  } else {
    page = await readTotalPage(ctx, endpoint, {
      ...query,
      limit: paging.limit,
      offset: paging.offset,
    });
  }
  const shown = page.rows.length;
  if (!paging.all && shown > 0 && paging.offset + shown < page.total) {
    hintMore(ctx, paging.offset, shown, page.total);
  }
  return {
    ...page.envelope,
    data: { ...(page.envelope.data as Envelope), rows: page.rows, total: page.total },
  };
}
