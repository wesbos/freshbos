import { isDeepStrictEqual } from "node:util";
import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import type { CommandContext, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";

export type Query = Record<string, string | number | boolean | undefined>;

const DEFAULT_PAGE_SIZE = 30;
const PAGE_MAX = 500;
const WHOLE_LIST_MAX = 1_000_000;
const JOIN_COST_IN_PAGES = 4;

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

const hasFilter = (only: Query) => Object.values(only).some((value) => value !== undefined);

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
  first: Page,
): Promise<Page | undefined> {
  const readListed = async () =>
    (await readTotalPage(ctx, endpoint, { ...query, all: 1, ...every.query })).rows;
  if (!every.resource) return { ...first, rows: await readListed() };
  const readWhole = async () => {
    const path = `/api/resources/${every.resource}`;
    const { data } = await ctx.client.requestJson<Envelope>("GET", path, {
      query: { ...VISIBILITY_OF_VIEW[String(query.view ?? "active")], ...only },
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    });
    return rowsOf(data);
  };
  const filtered = hasFilter(only);
  const [readSmall, readLarge] = filtered ? [readWhole, readListed] : [readListed, readWhole];
  let small = await readSmall();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (small.length === 0) return { ...first, rows: [] };
    const [large, page] = await Promise.all([
      readLarge(),
      readTotalPage(ctx, endpoint, { ...query, limit: 1 }),
    ]);
    const [whole, listed] = filtered ? [small, large] : [large, small];
    const records = new Map(whole.map((row) => [row.sourceId, row]));
    const kept = listed.filter((row) => matches(row, only));
    const now = await readSmall();
    if (isDeepStrictEqual(now, small) && kept.every((row) => records.has(row.sourceId))) {
      const rows = kept.map((row) => ({
        ...records.get(row.sourceId),
        ...Object.fromEntries((every.fields ?? []).map((field) => [field, row[field]])),
      }));
      const complete = every.complete ? await every.complete(ctx, rows) : rows;
      return complete && { ...page, rows: complete };
    }
    small = now;
  }
  throw listMoved();
}

async function readPages(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  { start = 0, wanted = Number.POSITIVE_INFINITY, checkIds = false },
): Promise<Page> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await readTotalPage(ctx, endpoint, { ...query, limit: PAGE_MAX, offset: start });
    const rows = [...first.rows];
    const expected = Math.max(0, Math.min(wanted, first.total - start));
    let moved = rows.length === 0 && expected > 0;
    while (!moved && rows.length < expected) {
      const page = await readTotalPage(ctx, endpoint, {
        ...query,
        limit: Math.min(PAGE_MAX, expected - rows.length + 1),
        offset: start + rows.length - 1,
      });
      moved =
        page.total !== first.total ||
        page.rows.length < 2 ||
        rowId(page.rows[0]) !== rowId(rows.at(-1));
      rows.push(...page.rows.slice(1));
    }
    const ids = rows.map(rowId);
    moved ||= rows.length !== expected || new Set(ids).size !== rows.length;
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
    return readPages(ctx, endpoint, query, { checkIds: every === "ids" });
  }
  const first = await readTotalPage(ctx, endpoint, { ...query, limit: PAGE_MAX, offset: 0 });
  if (first.rows.length >= first.total) return first;
  return (
    (await readJoined(ctx, endpoint, query, every, only, first)) ??
    readPages(ctx, endpoint, query, { checkIds: true })
  );
}

async function readUpTo(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  max: number,
  start: number,
  wanted: number,
): Promise<{ envelope: Envelope; rows: Row[]; end: number }> {
  const read = async (offset: number, limit: number) => {
    const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
      query: { ...query, limit, offset },
    });
    const next = envelope.nextOffset;
    return {
      envelope,
      rows: rowsOf(envelope.data),
      offset,
      limit,
      more: typeof next === "number",
      end: typeof next === "number" ? next : offset + limit,
    };
  };
  const idsOf = (rows: Row[]) => rows.map(rowId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await read(start, Math.min(max, wanted));
    const rows = [...first.rows];
    let last = first;
    let moved = false;
    while (!moved && last.more && rows.length < wanted) {
      const page = await read(last.end - 1, Math.min(max, wanted - rows.length + 1));
      if (page.rows.length > 0 && rowId(page.rows[0]) === rowId(last.rows.at(-1))) {
        rows.push(...page.rows.slice(1));
      } else {
        const again = await read(last.offset, last.limit);
        moved = !isDeepStrictEqual(idsOf(again.rows), idsOf(last.rows));
        rows.push(...page.rows);
      }
      last = page;
    }
    const ids = rows.map((row, i) => rowId(row) ?? `#${i}`);
    if (!moved && new Set(ids).size === rows.length) {
      return { envelope: first.envelope, rows, end: last.end };
    }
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
    const bounded = paging.limit < WHOLE_LIST_MAX;
    const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, {
      query: { ...query, limit: bounded ? paging.limit + 1 : undefined, offset: paging.offset },
      timeoutMs: bounded ? undefined : LONG_OPERATION_TIMEOUT_MS,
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

  const filtered = hasFilter(only);
  let page: Page;
  const joined = typeof how.every === "object";
  if (paging.all || filtered || (joined && paging.limit > JOIN_COST_IN_PAGES * PAGE_MAX)) {
    page = await readEveryRow(ctx, endpoint, query, how.every, only);
    const kept = page.rows.filter((row) => matches(row, only));
    const rows = paging.all ? kept : kept.slice(paging.offset, paging.offset + paging.limit);
    page = { ...page, rows, total: kept.length };
  } else if (paging.limit > PAGE_MAX) {
    page = await readPages(ctx, endpoint, query, { start: paging.offset, wanted: paging.limit });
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
