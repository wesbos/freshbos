import { encodePathSegment } from "../security";
import type {
  ArgSpec,
  CommandContext,
  CommandDef,
  EndpointRef,
  HttpMethod,
  OptionSpec,
} from "../types";
import { CliError, ExitCode } from "../types";

export const RESOURCE_LIST_OPTIONS: readonly OptionSpec[] = [
  { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
  { name: "status", type: "string", description: "Filter by status" },
  { name: "client", type: "string", description: "Filter by clientSourceId" },
  { name: "project", type: "string", description: "Filter by projectSourceId" },
  { name: "invoice", type: "string", description: "Filter by invoiceSourceId" },
  { name: "entity", type: "string", description: "Filter by entitySourceId" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  { name: "from", type: "string", description: "Start date filter (YYYY-MM-DD)" },
  { name: "to", type: "string", description: "End date filter (YYYY-MM-DD)" },
  { name: "include-archived", type: "boolean", description: "Include archived records" },
  { name: "include-deleted", type: "boolean", description: "Include deleted records" },
  {
    name: "visibility-state",
    type: "string",
    description: "Filter by visibilityState (0/1/2/all)",
  },
  {
    name: "page",
    type: "number",
    description: "1-indexed page number (converted to offset/limit)",
  },
  { name: "page-size", type: "number", description: "Rows per page (used with --page)" },
  { name: "limit", type: "number", description: "Maximum number of rows to return" },
  { name: "offset", type: "number", description: "Number of rows to skip" },
  { name: "all", type: "boolean", description: "Fetch all pages automatically" },
];

export const COMMON_PAGED_LIST_OPTIONS: readonly OptionSpec[] = [
  {
    name: "view",
    type: "string",
    choices: ["active", "archived", "deleted"],
    description: "Record lifecycle view (active, archived, deleted)",
  },
  { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
  { name: "sort", type: "string", description: "Sort column" },
  { name: "dir", type: "string", choices: ["asc", "desc"], description: "Sort direction" },
  {
    name: "page",
    type: "number",
    description: "1-indexed page number (converted to offset/limit)",
  },
  { name: "page-size", type: "number", description: "Rows per page (used with --page)" },
  { name: "limit", type: "number", description: "Maximum number of rows" },
  { name: "offset", type: "number", description: "Row offset" },
  { name: "all", type: "boolean", description: "Return all matching rows without pagination" },
];

export function requireArg(ctx: CommandContext, name: string): string {
  const val = ctx.args[name];
  if (typeof val !== "string" || !val.trim()) {
    throw new CliError(`Missing required argument <${name}>`, ExitCode.USAGE);
  }
  return val.trim();
}

/** Convert `--page` / `--page-size` into server-supported `limit` / `offset` parameters (F-01). */
export function resolvePaginationQuery(options: Record<string, unknown>): {
  limit?: number;
  offset?: number;
} {
  const page = options.page as number | undefined;
  const pageSize = options["page-size"] as number | undefined;
  let limit = options.limit as number | undefined;
  let offset = options.offset as number | undefined;

  if (pageSize !== undefined) {
    if (!Number.isInteger(pageSize) || pageSize <= 0) {
      throw new CliError("--page-size must be a positive integer", ExitCode.USAGE);
    }
    if (limit === undefined) limit = pageSize;
  }
  if (page !== undefined) {
    if (!Number.isInteger(page) || page < 1) {
      throw new CliError("--page must be an integer >= 1", ExitCode.USAGE);
    }
    const perPage = limit ?? 50;
    limit = perPage;
    if (offset === undefined) offset = (page - 1) * perPage;
  }
  return { limit, offset };
}

export function resourceListQuery(
  options: Record<string, unknown>,
): Record<string, string | number | boolean | undefined> {
  const { limit, offset } = resolvePaginationQuery(options);
  return {
    q: options.query as string | undefined,
    status: options.status as string | undefined,
    clientSourceId: options.client as string | undefined,
    projectSourceId: options.project as string | undefined,
    invoiceSourceId: options.invoice as string | undefined,
    entitySourceId: options.entity as string | undefined,
    currency: options.currency as string | undefined,
    from: options.from as string | undefined,
    to: options.to as string | undefined,
    includeArchived: options["include-archived"] ? "1" : undefined,
    includeDeleted: options["include-deleted"] ? "1" : undefined,
    visibilityState: options["visibility-state"] as string | number | undefined,
    limit,
    offset,
  };
}

/**
 * Build a query dictionary from options using an explicit mapping, handling `--page`/`--page-size`
 * conversion to `offset`/`limit` and converting boolean `true` flags to `"1"` where server `queryFlag` expects it.
 */
export function buildMappedQuery(
  options: Record<string, unknown>,
  queryMap: Record<string, string>,
  opts?: { supportPagination?: boolean; booleanStyle?: "1" | "true" },
): Record<string, string | number | boolean | undefined> {
  const query: Record<string, string | number | boolean | undefined> = {};
  const boolStyle = opts?.booleanStyle ?? "1";
  for (const [optName, qName] of Object.entries(queryMap)) {
    const val = options[optName];
    if (val === undefined) continue;
    if (typeof val === "boolean") {
      if (val) query[qName] = boolStyle;
    } else {
      query[qName] = val as string | number;
    }
  }
  if (opts?.supportPagination !== false) {
    const { limit, offset } = resolvePaginationQuery(options);
    if (limit !== undefined) query.limit = limit;
    if (offset !== undefined) query.offset = offset;
  }
  return query;
}

export function optStrings(
  options: Record<string, unknown>,
  mapping: Record<string, string>,
  explicitOptions?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [optName, bodyKey] of Object.entries(mapping)) {
    if (explicitOptions && !explicitOptions.has(optName)) continue;
    if (options[optName] !== undefined) out[bodyKey] = options[optName];
  }
  return out;
}

/** Auto-paginate `/api/resources/:resource` when `--all` is requested (N-17). */
export async function fetchAllResourcePages(
  ctx: CommandContext,
  endpoint: string,
  baseQuery: Record<string, string | number | boolean | undefined>,
): Promise<unknown> {
  const pageSize =
    typeof baseQuery.limit === "number" && baseQuery.limit > 0 ? baseQuery.limit : 200;
  let offset = typeof baseQuery.offset === "number" && baseQuery.offset >= 0 ? baseQuery.offset : 0;
  const allRows: unknown[] = [];
  let lastEnvelope: Record<string, unknown> | null = null;
  let stillHasMore = false;
  const maxPages = 10_000;

  for (let page = 0; page < maxPages; page++) {
    const res = await ctx.client.requestJson<Record<string, unknown>>("GET", endpoint, {
      query: { ...baseQuery, limit: pageSize, offset },
    });
    const rows = Array.isArray(res.data) ? res.data : Array.isArray(res.rows) ? res.rows : null;
    if (!rows) return res;
    allRows.push(...rows);
    lastEnvelope = res;
    const hasMore = res.hasMore === true || (res.hasMore !== false && rows.length >= pageSize);
    if (!hasMore || rows.length === 0) {
      stillHasMore = false;
      break;
    }
    stillHasMore = true;
    offset += rows.length;
  }

  if (lastEnvelope && Array.isArray(lastEnvelope.data)) {
    return { ...lastEnvelope, data: allRows, total: allRows.length, hasMore: stillHasMore };
  }
  return { data: allRows, total: allRows.length, hasMore: stillHasMore };
}

export function resourceCrudCommands(cfg: {
  resource: string;
  singular: string;
  plural: string;
  columns?: readonly string[];
  listPath?: string;
  listOptions?: readonly OptionSpec[];
  listQueryMap?: Record<string, string>;
  listQueryBuilder?: (
    options: Record<string, unknown>,
  ) => Record<string, string | number | boolean | undefined>;
  itemQueryOptions?: readonly OptionSpec[];
  itemQueryMap?: Record<string, string>;
  createOptions?: readonly OptionSpec[];
  createOptionMap?: Record<string, string>;
  createTransform?: (
    ctx: CommandContext,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  updateOptions?: readonly OptionSpec[];
  updateOptionMap?: Record<string, string>;
  includeHistory?: boolean;
  actions?: readonly {
    name: string;
    action: string;
    summary: string;
    options?: readonly OptionSpec[];
    optionMap?: Record<string, string>;
    idOptional?: boolean;
    defaultId?: string;
  }[];
}): CommandDef[] {
  const basePath = `/api/resources/${cfg.resource}`;
  const listEndpoint = cfg.listPath ?? basePath;
  const endpointsList: EndpointRef[] = [{ method: "GET", path: listEndpoint }];
  if (cfg.listPath && cfg.listPath !== basePath) {
    endpointsList.push({ method: "GET", path: "/api/resources/:resource" });
  }

  const itemQueryOf = (ctx: CommandContext) =>
    cfg.itemQueryMap
      ? buildMappedQuery(ctx.options, cfg.itemQueryMap, { supportPagination: false })
      : undefined;

  const updateBaseOptions = cfg.updateOptions ?? cfg.createOptions ?? [];
  const updateBaseNames = new Set(updateBaseOptions.map((o) => o.name));
  const extraItemQueryOptions = (cfg.itemQueryOptions ?? []).filter(
    (o) => !updateBaseNames.has(o.name),
  );

  const cmds: CommandDef[] = [
    {
      name: "list",
      summary: `List ${cfg.plural}`,
      options: cfg.listOptions ?? RESOURCE_LIST_OPTIONS,
      endpoints: endpointsList,
      defaultColumns: cfg.columns,
      async run(ctx) {
        const query = cfg.listQueryBuilder
          ? cfg.listQueryBuilder(ctx.options)
          : cfg.listQueryMap
            ? buildMappedQuery(ctx.options, cfg.listQueryMap)
            : resourceListQuery(ctx.options);

        // Auto-paginate `/api/resources/*` collections when `--all` is given and no native `?all=1` listPath exists.
        if (!cfg.listPath && ctx.options.all === true) {
          const data = await fetchAllResourcePages(ctx, listEndpoint, query);
          return { data, columns: cfg.columns ? [...cfg.columns] : undefined };
        }

        const data = await ctx.client.requestJson("GET", listEndpoint, { query });
        return { data, columns: cfg.columns ? [...cfg.columns] : undefined };
      },
    },
    {
      name: "get",
      summary: `Get a single ${cfg.singular} by sourceId`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      options: cfg.itemQueryOptions,
      endpoints: [{ method: "GET", path: "/api/resources/:resource/:sourceId" }],
      async run(ctx) {
        const id = encodePathSegment(requireArg(ctx, "id"), "id");
        const data = await ctx.client.requestJson("GET", `${basePath}/${id}`, {
          query: itemQueryOf(ctx),
        });
        return { data };
      },
    },
    {
      name: "create",
      summary: `Create a new ${cfg.singular}`,
      options: cfg.createOptions,
      endpoints: [{ method: "POST", path: "/api/resources/:resource" }],
      mutating: true,
      async run(ctx) {
        const mapped = cfg.createOptionMap
          ? optStrings(ctx.options, cfg.createOptionMap, ctx.explicitOptions)
          : {};
        let body = await ctx.resolveBody(mapped);
        if (cfg.createTransform) body = await cfg.createTransform(ctx, body);
        const data = await ctx.client.requestJson("POST", basePath, { body });
        return { data };
      },
    },
    {
      name: "update",
      summary: `Update an existing ${cfg.singular}`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      options: [
        ...updateBaseOptions,
        ...extraItemQueryOptions,
        {
          name: "expected-version",
          type: "string",
          description: "Optimistic concurrency version token (expectedVersion)",
        },
      ],
      endpoints: [{ method: "PUT", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const id = encodePathSegment(requireArg(ctx, "id"), "id");
        const map = cfg.updateOptionMap ?? cfg.createOptionMap ?? {};
        const mapped = optStrings(
          ctx.options,
          { ...map, "expected-version": "expectedVersion" },
          ctx.explicitOptions,
        );
        const body = await ctx.resolveBody(mapped);
        const data = await ctx.client.requestJson("PUT", `${basePath}/${id}`, {
          query: itemQueryOf(ctx),
          body,
        });
        return { data };
      },
    },
    {
      name: "delete",
      summary: `Delete a ${cfg.singular}`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      options: cfg.itemQueryOptions,
      endpoints: [{ method: "DELETE", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const id = encodePathSegment(requireArg(ctx, "id"), "id");
        const data = await ctx.client.requestJson("DELETE", `${basePath}/${id}`, {
          query: itemQueryOf(ctx),
        });
        return { data };
      },
    },
  ];

  if (cfg.includeHistory) {
    cmds.push({
      name: "history",
      summary: `Show audit history for a ${cfg.singular}`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      endpoints: [{ method: "GET", path: "/api/resources/:resource/:sourceId/history" }],
      async run(ctx) {
        const id = encodePathSegment(requireArg(ctx, "id"), "id");
        const data = await ctx.client.requestJson("GET", `${basePath}/${id}/history`);
        return { data };
      },
    });
  }

  for (const act of cfg.actions ?? []) {
    cmds.push({
      name: act.name,
      summary: act.summary,
      args: act.idOptional
        ? [{ name: "id", description: `${cfg.singular} sourceId (optional)` }]
        : [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      options: act.options,
      endpoints: [{ method: "POST", path: "/api/resources/:resource/:sourceId/actions/:action" }],
      mutating: true,
      async run(ctx) {
        const rawId = act.idOptional
          ? typeof ctx.args.id === "string" && ctx.args.id.trim()
            ? ctx.args.id.trim()
            : (act.defaultId ?? "all")
          : requireArg(ctx, "id");
        const id = encodePathSegment(rawId, "id");
        const actionSeg = encodePathSegment(act.action, "action");
        const mapped = act.optionMap
          ? optStrings(ctx.options, act.optionMap, ctx.explicitOptions)
          : {};
        const body = await ctx.resolveBody(mapped);
        const data = await ctx.client.requestJson(
          "POST",
          `${basePath}/${id}/actions/${actionSeg}`,
          { body: Object.keys(body).length > 0 ? body : {} },
        );
        return { data };
      },
    });
  }

  return cmds;
}

export function archiveLifecycleActions(singular: string) {
  return [
    { name: "archive", action: "archive", summary: `Archive a ${singular}` },
    { name: "restore", action: "restore", summary: `Restore an archived ${singular}` },
    { name: "undelete", action: "undelete", summary: `Restore a soft-deleted ${singular}` },
  ] as const;
}

export function endpointCommand(spec: {
  name: string;
  summary: string;
  description?: string;
  aliases?: readonly string[];
  method: HttpMethod;
  path: string;
  args?: readonly ArgSpec[];
  options?: readonly OptionSpec[];
  queryMap?: Record<string, string>;
  staticQuery?: Record<string, string | number | boolean>;
  queryTransform?: (
    ctx: CommandContext,
    query: Record<string, string | number | boolean | undefined>,
  ) => Record<string, string | number | boolean | undefined>;
  bodyMap?: Record<string, string>;
  bodyTransform?: (
    ctx: CommandContext,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  columns?: readonly string[];
  examples?: readonly string[];
  skipAuth?: boolean;
  /** Resolve the concrete URL path from args/options; defaults to replacing `:param` from args. */
  resolvePath?: (ctx: CommandContext) => string;
  binary?: boolean;
  /** Compute dynamically whether the response should be handled as binary (e.g. --pdf on client statement). */
  isBinary?: (ctx: CommandContext) => boolean;
  sendEmptyObject?: boolean;
  booleanQueryStyle?: "1" | "true";
  timeoutMs?: number;
}): CommandDef {
  return {
    name: spec.name,
    summary: spec.summary,
    description: spec.description,
    aliases: spec.aliases,
    args: spec.args,
    options: spec.options,
    examples: spec.examples,
    endpoints: [{ method: spec.method, path: spec.path }],
    defaultColumns: spec.columns,
    mutating: spec.method !== "GET",
    async run(ctx) {
      const concretePath = spec.resolvePath
        ? spec.resolvePath(ctx)
        : spec.path.replaceAll(/:([A-Za-z0-9_]+)/g, (_m, param: string) => {
            const direct = ctx.args[param] ?? ctx.args.id;
            if (typeof direct !== "string" || !direct.trim()) {
              throw new CliError(`Missing required path argument <${param}>`, ExitCode.USAGE);
            }
            return encodePathSegment(direct.trim(), param);
          });

      let query: Record<string, string | number | boolean | undefined> = {
        ...(spec.staticQuery ?? {}),
      };
      if (spec.queryMap) {
        const mapped = buildMappedQuery(ctx.options, spec.queryMap, {
          supportPagination: "page" in ctx.options || "page-size" in ctx.options,
          booleanStyle: spec.booleanQueryStyle ?? "true",
        });
        query = { ...query, ...mapped };
      }
      if (spec.queryTransform) {
        query = spec.queryTransform(ctx, query);
      }

      let body: Record<string, unknown> | undefined;
      if (spec.method !== "GET") {
        const mapped = spec.bodyMap
          ? optStrings(ctx.options, spec.bodyMap, ctx.explicitOptions)
          : {};
        let built = await ctx.resolveBody(mapped);
        if (spec.bodyTransform) {
          built = await spec.bodyTransform(ctx, built);
        }
        if (Object.keys(built).length > 0 || spec.sendEmptyObject) {
          body = built;
        }
      }

      const wantBinary = spec.isBinary ? spec.isBinary(ctx) : Boolean(spec.binary);
      if (wantBinary) {
        const binary = await ctx.client.requestBinary(spec.method, concretePath, {
          query,
          body,
          skipAuth: spec.skipAuth,
          timeoutMs: spec.timeoutMs,
        });
        return { binary };
      }

      const data = await ctx.client.requestJson(spec.method, concretePath, {
        query,
        body,
        skipAuth: spec.skipAuth,
        timeoutMs: spec.timeoutMs,
      });
      return { data, columns: spec.columns ? [...spec.columns] : undefined };
    },
  };
}

export function multipartUploadCommand(spec: {
  name: string;
  summary: string;
  path: string;
  method?: "POST" | "PUT";
  args?: readonly ArgSpec[];
  fileArg?: string;
  fieldName?: string;
  options?: readonly OptionSpec[];
  extraFieldsMap?: Record<string, string>;
  queryMap?: Record<string, string>;
  resolvePath?: (ctx: CommandContext) => string;
}): CommandDef {
  const fileArg = spec.fileArg ?? "file";
  const args: ArgSpec[] = spec.args
    ? [...spec.args]
    : [{ name: fileArg, description: "Local file path to upload", required: true }];
  return {
    name: spec.name,
    summary: spec.summary,
    args,
    options: spec.options,
    endpoints: [{ method: spec.method ?? "POST", path: spec.path }],
    mutating: true,
    async run(ctx) {
      const filePath = requireArg(ctx, fileArg);
      const concretePath = spec.resolvePath
        ? spec.resolvePath(ctx)
        : spec.path.replaceAll(/:([A-Za-z0-9_]+)/g, (_m, param: string) =>
            encodePathSegment(requireArg(ctx, param), param),
          );
      const extraFields: Record<string, string | number | boolean | undefined> = {};
      if (spec.extraFieldsMap) {
        for (const [optName, fieldKey] of Object.entries(spec.extraFieldsMap)) {
          if (!ctx.explicitOptions.has(optName)) continue;
          const val = ctx.options[optName];
          if (val !== undefined) extraFields[fieldKey] = val as string | number | boolean;
        }
      }
      const query: Record<string, string | number | boolean | undefined> = {};
      if (spec.queryMap) {
        for (const [optName, qKey] of Object.entries(spec.queryMap)) {
          if (!ctx.explicitOptions.has(optName)) continue;
          const val = ctx.options[optName];
          if (val !== undefined) query[qKey] = val as string | number | boolean;
        }
      }
      const data = await ctx.client.uploadMultipart(concretePath, filePath, {
        fieldName: spec.fieldName ?? "file",
        extraFields,
        query,
        method: spec.method ?? "POST",
      });
      return { data };
    },
  };
}
