import { assertNoFields } from "../body";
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
import { fetchList, PAGING_OPTIONS } from "./paging";
import type { EveryRow, ListPaging, Query, Row } from "./paging";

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
    choices: ["0", "1", "2", "all", "active", "archived", "deleted"],
    description: "Filter by visibilityState (0 or active, 1 or deleted, 2 or archived, all)",
  },
];

type ResourceFilter = "status" | "client" | "invoice" | "currency" | "dates" | "visibility";

export function resourceFilters(...filters: ResourceFilter[]): OptionSpec[] {
  const names = [
    "query",
    ...filters.flatMap((filter) => {
      if (filter === "dates") return ["from", "to"];
      if (filter === "visibility")
        return ["include-archived", "include-deleted", "visibility-state"];
      return [filter];
    }),
  ];
  return RESOURCE_LIST_OPTIONS.filter((o) => names.includes(o.name));
}

export const COMMON_LIST_OPTIONS: readonly OptionSpec[] = [
  {
    name: "view",
    type: "string",
    choices: ["active", "archived", "deleted"],
    description: "Record lifecycle view (active, archived, deleted)",
  },
  { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
  { name: "sort", type: "string", description: "Sort column" },
  { name: "dir", type: "string", choices: ["asc", "desc"], description: "Sort direction" },
];

export function requireArg(ctx: CommandContext, name: string): string {
  const val = ctx.args[name];
  if (typeof val !== "string" || !val.trim()) {
    throw new CliError(`Missing required argument <${name}>`, ExitCode.USAGE);
  }
  return val.trim();
}

export function resourceListQuery(options: Record<string, unknown>): Query {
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
    visibilityState: options["visibility-state"] as string | undefined,
  };
}

export async function getOrNull<T>(
  ctx: CommandContext,
  path: string,
  query?: Query,
  timeoutMs?: number,
): Promise<T | null> {
  try {
    return (await ctx.client.requestJson<{ data: T }>("GET", path, { query, timeoutMs })).data;
  } catch (err) {
    if (
      err instanceof CliError &&
      (err.exitCode === ExitCode.NOT_FOUND || err.exitCode === ExitCode.FORBIDDEN)
    ) {
      return null;
    }
    throw err;
  }
}

export function onlyLookup(
  options: Record<string, unknown>,
  lookup: string,
  allowed: readonly string[] = [],
): void {
  if (options[lookup] === undefined) return;
  const other = Object.keys(options).find((n) => ![lookup, "all", ...allowed].includes(n));
  if (other) throw new CliError(`--${lookup} can't be used with --${other}`, ExitCode.USAGE);
}

export function onlyInActiveView(options: Record<string, unknown>, names: readonly string[]): void {
  const view = options.view;
  if (view === undefined || view === "active") return;
  const ignored = names.find((name) => options[name] !== undefined);
  if (ignored) {
    throw new CliError(`--${ignored} doesn't work with --view ${view}`, ExitCode.USAGE);
  }
}

export function buildMappedQuery(
  options: Record<string, unknown>,
  queryMap: Record<string, string>,
  booleanStyle: "1" | "true" = "1",
): Query {
  const query: Query = {};
  for (const [optName, qName] of Object.entries(queryMap)) {
    const val = options[optName];
    if (val === undefined || val === false) continue;
    query[qName] = val === true ? booleanStyle : (val as string | number);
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

export const withoutClearing = (options: readonly OptionSpec[]): OptionSpec[] =>
  options.map((o) => ({ ...o, clearable: false }));

export function resourceCrudCommands(cfg: {
  resource: string;
  singular: string;
  plural: string;
  columns?: readonly string[];
  listPath?: string;
  listOptions?: readonly OptionSpec[];
  listQueryMap?: Record<string, string>;
  listQueryBuilder?: (ctx: CommandContext) => Query | Promise<Query>;
  listOnly?: (options: Record<string, unknown>) => Query;
  listEvery?: EveryRow;
  listColumns?: (options: Record<string, unknown>) => string[] | undefined;
  listBulkKeys?: readonly string[];
  itemQueryOptions?: readonly OptionSpec[];
  itemQueryMap?: Record<string, string>;
  createOptions?: readonly OptionSpec[];
  createOptionMap?: Record<string, string>;
  bodyTransform?: (ctx: CommandContext, body: Record<string, unknown>) => Record<string, unknown>;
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
    readOnly?: true | ((body: Record<string, unknown>) => boolean);
  }[];
}): CommandDef[] {
  const basePath = `/api/resources/${cfg.resource}`;
  const listEndpoint = cfg.listPath ?? basePath;
  const endpointsList: EndpointRef[] = [{ method: "GET", path: listEndpoint }];
  if (cfg.listPath && cfg.listPath !== basePath) {
    endpointsList.push({ method: "GET", path: "/api/resources/:resource" });
  }

  const itemQueryOf = (ctx: CommandContext) =>
    cfg.itemQueryMap ? buildMappedQuery(ctx.options, cfg.itemQueryMap) : undefined;

  const updateBaseOptions = cfg.updateOptions ?? cfg.createOptions ?? [];
  const updateBaseNames = new Set(updateBaseOptions.map((o) => o.name));
  const extraItemQueryOptions = (cfg.itemQueryOptions ?? []).filter(
    (o) => !updateBaseNames.has(o.name),
  );

  const cmds: CommandDef[] = [
    {
      name: "list",
      summary: `List ${cfg.plural}`,
      options: [...(cfg.listOptions ?? resourceFilters()), ...PAGING_OPTIONS],
      endpoints: endpointsList,
      defaultColumns: cfg.columns,
      bulkKeys: cfg.listBulkKeys,
      async run(ctx) {
        const query = cfg.listQueryBuilder
          ? await cfg.listQueryBuilder(ctx)
          : cfg.listQueryMap
            ? buildMappedQuery(ctx.options, cfg.listQueryMap)
            : resourceListQuery(ctx.options);
        const data = await fetchList(
          ctx,
          listEndpoint,
          query,
          cfg.listPath ? { kind: "total", every: cfg.listEvery } : { kind: "whole" },
          cfg.listOnly?.(ctx.options),
        );
        return { data, columns: cfg.listColumns?.(ctx.options) };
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
      options: cfg.createOptions && withoutClearing(cfg.createOptions),
      endpoints: [{ method: "POST", path: "/api/resources/:resource" }],
      mutating: true,
      async run(ctx) {
        const mapped = cfg.createOptionMap
          ? optStrings(ctx.options, cfg.createOptionMap, ctx.explicitOptions)
          : {};
        let body = await ctx.resolveBody(mapped);
        if (cfg.bodyTransform) body = cfg.bodyTransform(ctx, body);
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
        let body = await ctx.resolveBody(mapped);
        if (cfg.bodyTransform) body = cfg.bodyTransform(ctx, body);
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
      takesBody: false,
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
      mutating: act.readOnly !== true,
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
          {
            body,
            readOnly: typeof act.readOnly === "function" ? act.readOnly(body) : act.readOnly,
          },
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
  queryTransform?: (ctx: CommandContext, query: Query) => Query;
  bodyMap?: Record<string, string>;
  bodyTransform?: (
    ctx: CommandContext,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  columns?: readonly string[];
  bulkKeys?: readonly string[];
  paging?: ListPaging;
  responseTransform?: (data: unknown) => unknown;
  rowsNote?: (data: unknown) => string | undefined;
  examples?: readonly string[];
  skipAuth?: boolean;
  /** Resolve the concrete URL path from args/options; defaults to replacing `:param` from args. */
  resolvePath?: (ctx: CommandContext) => string;
  binary?: boolean;
  allowHtml?: boolean;
  /** Compute dynamically whether the response should be handled as binary (e.g. --pdf on client statement). */
  isBinary?: (ctx: CommandContext) => boolean;
  sendEmptyObject?: boolean;
  readOnly?: boolean;
  booleanQueryStyle?: "1" | "true";
  timeoutMs?: number;
}): CommandDef {
  return {
    name: spec.name,
    summary: spec.summary,
    description: spec.description,
    aliases: spec.aliases,
    args: spec.args,
    options: spec.paging ? [...(spec.options ?? []), ...PAGING_OPTIONS] : spec.options,
    examples: spec.examples,
    endpoints: [{ method: spec.method, path: spec.path }],
    defaultColumns: spec.columns,
    bulkKeys: spec.bulkKeys,
    mutating: spec.method !== "GET" && !spec.readOnly,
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

      let query: Query = {
        ...(spec.staticQuery ?? {}),
        ...buildMappedQuery(ctx.options, spec.queryMap ?? {}, spec.booleanQueryStyle ?? "true"),
      };
      if (spec.queryTransform) {
        query = spec.queryTransform(ctx, query);
      }
      const respond = spec.responseTransform ?? ((data: unknown) => data);
      if (spec.paging) {
        return { data: respond(await fetchList(ctx, concretePath, query, spec.paging)) };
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
        assertNoFields(ctx.global);
        const binary = await ctx.client.requestBinary(spec.method, concretePath, {
          query,
          body,
          allowHtml: spec.allowHtml && !ctx.options.pdf,
          skipAuth: spec.skipAuth,
          readOnly: spec.readOnly,
          timeoutMs: spec.timeoutMs,
        });
        return { binary };
      }

      const data = await ctx.client.requestJson(spec.method, concretePath, {
        query,
        body,
        skipAuth: spec.skipAuth,
        readOnly: spec.readOnly,
        timeoutMs: spec.timeoutMs,
      });
      return { data: respond(data), rowsNote: spec.rowsNote?.(data) };
    },
  };
}

export function liftIntoRecord(
  command: CommandDef,
  lift: {
    fields: readonly string[];
    idField?: string;
    idsNote?: (record: Row) => string | undefined;
  },
): CommandDef {
  return {
    ...command,
    async run(ctx) {
      const result = await command.run(ctx);
      if (!result || ctx.global.dryRun) return result;
      const answer = result.data as Row;
      const lifted = Object.fromEntries(
        lift.fields.flatMap((field) =>
          answer[field] === undefined ? [] : [[field, answer[field]]],
        ),
      );
      const record = { ...lifted, ...(answer.data as Row | undefined) };
      return { data: record, idField: lift.idField, idsNote: lift.idsNote?.(record) };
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
  readOnly?: boolean;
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
    mutating: !spec.readOnly,
    takesBody: false,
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
      const query: Query = {};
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
        readOnly: spec.readOnly,
      });
      return { data };
    },
  };
}
