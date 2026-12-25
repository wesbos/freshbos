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

export type ListPaging = { kind: "total" | "whole" } | { kind: "next"; max: number };

type Paging = { all: true } | { all: false; limit: number; offset: number };
type Row = Record<string, unknown>;
type Envelope = Record<string, unknown>;
type Page = { envelope: Envelope; rows: unknown[]; total?: number; next?: number };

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

function rowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  throw new CliError("The server's answer holds no list. Is this a BosBooks server?");
}

async function readPage(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  kind: "total" | "next",
): Promise<Page> {
  const envelope = await ctx.client.requestJson<Envelope>("GET", endpoint, { query });
  if (kind === "next") {
    return {
      envelope,
      rows: rowsOf(envelope.data),
      next: (envelope.nextOffset as number | null) ?? undefined,
    };
  }
  const data = envelope.data as { rows?: unknown; total?: number } | undefined;
  const rows = rowsOf(data?.rows);
  return { envelope, rows, total: data?.total ?? rows.length };
}

async function readEveryPage(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  paging: { kind: "total" | "next"; max: number },
): Promise<Page> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows: unknown[] = [];
    const seen = new Set<string>();
    let first: Page | undefined;
    let offset: number | undefined = 0;
    let moved = false;
    while (offset !== undefined && !moved) {
      const page: Page = await readPage(
        ctx,
        endpoint,
        { ...query, limit: paging.max, offset },
        paging.kind,
      );
      first ??= page;
      moved = page.total !== first.total;
      for (const row of page.rows) {
        const id = rowId(row);
        if (id !== undefined && seen.has(id)) moved = true;
        if (id !== undefined) seen.add(id);
        rows.push(row);
      }
      if (paging.kind === "next") {
        offset = page.next;
      } else {
        const after: number = offset + paging.max;
        offset = rows.length < page.total! && after < page.total! ? after : undefined;
        if (offset === undefined && rows.length !== page.total) moved = true;
      }
    }
    if (first && !moved) return { envelope: first.envelope, rows, total: first.total };
  }
  throw new CliError(
    "The list changed while it was being read, so the result would be incomplete. Try again.",
    ExitCode.CONFLICT,
  );
}

function hintMore(
  ctx: CommandContext,
  offset: number,
  shown: number,
  rest: { total: number } | { note: string },
): void {
  const range = offset > 0 ? `rows ${offset + 1}-${offset + shown}` : String(shown);
  const of =
    "total" in rest
      ? ` of ${rest.total}.`
      : `${offset > 0 ? "" : shown === 1 ? " row" : " rows"}. ${rest.note}`;
  ctx.io.stderr(`Showing ${range}${of} Use --all for every row.\n`);
}

export async function fetchList(
  ctx: CommandContext,
  endpoint: string,
  query: Query,
  how: ListPaging,
  keep?: (row: Row) => boolean,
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
    hintMore(ctx, paging.offset, paging.limit, { note: "More exist." });
    return { ...envelope, data: rows.slice(0, paging.limit) };
  }

  const max = how.kind === "next" ? how.max : PAGE_MAX;
  let page: Page;
  if (paging.all || keep) {
    page = await readEveryPage(ctx, endpoint, query, { kind: how.kind, max });
    if (keep) {
      const kept = (page.rows as Row[]).filter(keep);
      const rows = paging.all ? kept : kept.slice(paging.offset, paging.offset + paging.limit);
      page = { ...page, rows, total: kept.length };
    }
  } else {
    page = await readPage(
      ctx,
      endpoint,
      { ...query, limit: paging.limit, offset: paging.offset },
      how.kind,
    );
  }

  const shown = page.rows.length;
  if (!paging.all && how.kind === "next" && page.next !== undefined) {
    hintMore(ctx, paging.offset, shown, { note: "There may be more." });
  } else if (!paging.all && shown > 0 && paging.offset + shown < (page.total ?? 0)) {
    hintMore(ctx, paging.offset, shown, { total: page.total! });
  }

  if (how.kind === "next") {
    if (!paging.all) return page.envelope;
    const { hasMore, ...rest } = page.envelope;
    return {
      ...rest,
      ...(hasMore === undefined ? {} : { hasMore: false }),
      nextOffset: null,
      data: page.rows,
    };
  }
  return {
    ...page.envelope,
    data: { ...(page.envelope.data as Envelope), rows: page.rows, total: page.total },
  };
}
