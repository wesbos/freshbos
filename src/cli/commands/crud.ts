import { CliError, ExitCode } from "../types";
import type {
  ArgSpec,
  CommandContext,
  CommandDef,
  EndpointRef,
  HttpMethod,
  OptionSpec,
} from "../types";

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
  { name: "visibility-state", type: "number", description: "Filter by visibilityState (0/1/2)" },
  { name: "limit", type: "number", description: "Maximum number of rows to return" },
  { name: "offset", type: "number", description: "Number of rows to skip" },
];

export const PAGE_LIST_OPTIONS: readonly OptionSpec[] = [
  { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
  { name: "status", type: "string", description: "Filter by status" },
  { name: "client", type: "string", description: "Filter by clientSourceId" },
  { name: "project", type: "string", description: "Filter by projectSourceId" },
  { name: "currency", type: "string", description: "Filter by currency code" },
  { name: "from", type: "string", description: "Start date (YYYY-MM-DD)" },
  { name: "to", type: "string", description: "End date (YYYY-MM-DD)" },
  { name: "tab", type: "string", description: "List tab (e.g. active, archived, deleted)" },
  { name: "sort", type: "string", description: "Sort column" },
  { name: "dir", type: "string", choices: ["asc", "desc"], description: "Sort direction" },
  { name: "page", type: "number", description: "Page number (1-indexed)" },
  { name: "page-size", type: "number", description: "Rows per page" },
  { name: "limit", type: "number", description: "Maximum number of rows" },
  { name: "offset", type: "number", description: "Row offset" },
  { name: "include-archived", type: "boolean", description: "Include archived records" },
  { name: "include-deleted", type: "boolean", description: "Include deleted records" },
];

export function requireArg(ctx: CommandContext, name: string): string {
  const val = ctx.args[name];
  if (typeof val !== "string" || !val.trim()) {
    throw new CliError(`Missing required argument <${name}>`, ExitCode.USAGE);
  }
  return val.trim();
}

export function resourceListQuery(
  options: Record<string, unknown>,
): Record<string, string | number | boolean | undefined> {
  return {
    q: options.query as string | undefined,
    status: options.status as string | undefined,
    clientSourceId: options.client as string | undefined,
    projectSourceId: options.project as string | undefined,
    invoiceSourceId: options.invoice as string | undefined,
    entitySourceId: options.entity as string | undefined,
    connection: options.connection as string | undefined,
    currency: options.currency as string | undefined,
    from: options.from as string | undefined,
    to: options.to as string | undefined,
    includeArchived: options["include-archived"] ? "true" : undefined,
    includeDeleted: options["include-deleted"] ? "true" : undefined,
    visibilityState: options["visibility-state"] as number | undefined,
    limit: options.limit as number | undefined,
    offset: options.offset as number | undefined,
    tab: options.tab as string | undefined,
    sort: options.sort as string | undefined,
    dir: options.dir as string | undefined,
    page: options.page as number | undefined,
    pageSize: options["page-size"] as number | undefined,
  };
}

export function optStrings(
  options: Record<string, unknown>,
  mapping: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [optName, bodyKey] of Object.entries(mapping)) {
    if (options[optName] !== undefined) out[bodyKey] = options[optName];
  }
  return out;
}

export function resourceCrudCommands(cfg: {
  resource: string;
  singular: string;
  plural: string;
  columns?: readonly string[];
  listPath?: string;
  listOptions?: readonly OptionSpec[];
  createOptions?: readonly OptionSpec[];
  createOptionMap?: Record<string, string>;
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

  const cmds: CommandDef[] = [
    {
      name: "list",
      summary: `List ${cfg.plural}`,
      options: cfg.listOptions ?? (cfg.listPath ? PAGE_LIST_OPTIONS : RESOURCE_LIST_OPTIONS),
      endpoints: endpointsList,
      defaultColumns: cfg.columns,
      async run(ctx) {
        const data = await ctx.client.requestJson("GET", listEndpoint, {
          query: resourceListQuery(ctx.options),
        });
        return { data, columns: cfg.columns ? [...cfg.columns] : undefined };
      },
    },
    {
      name: "get",
      summary: `Get a single ${cfg.singular} by sourceId`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      endpoints: [{ method: "GET", path: "/api/resources/:resource/:sourceId" }],
      async run(ctx) {
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson("GET", `${basePath}/${encodeURIComponent(id)}`);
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
        const mapped = cfg.createOptionMap ? optStrings(ctx.options, cfg.createOptionMap) : {};
        const body = await ctx.resolveBody(mapped);
        const data = await ctx.client.requestJson("POST", basePath, { body });
        return { data };
      },
    },
    {
      name: "update",
      summary: `Update an existing ${cfg.singular}`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      options: [
        ...(cfg.updateOptions ?? cfg.createOptions ?? []),
        {
          name: "expected-version",
          type: "string",
          description: "Optimistic concurrency version token (expectedVersion)",
        },
      ],
      endpoints: [{ method: "PUT", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const id = requireArg(ctx, "id");
        const map = cfg.updateOptionMap ?? cfg.createOptionMap ?? {};
        const mapped = optStrings(ctx.options, {
          ...map,
          "expected-version": "expectedVersion",
        });
        const body = await ctx.resolveBody(mapped);
        const data = await ctx.client.requestJson("PUT", `${basePath}/${encodeURIComponent(id)}`, {
          body,
        });
        return { data };
      },
    },
    {
      name: "delete",
      summary: `Delete a ${cfg.singular}`,
      args: [{ name: "id", description: `${cfg.singular} sourceId`, required: true }],
      endpoints: [{ method: "DELETE", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson(
          "DELETE",
          `${basePath}/${encodeURIComponent(id)}`,
        );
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
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson(
          "GET",
          `${basePath}/${encodeURIComponent(id)}/history`,
        );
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
        const id = act.idOptional
          ? typeof ctx.args.id === "string" && ctx.args.id.trim()
            ? ctx.args.id.trim()
            : (act.defaultId ?? "all")
          : requireArg(ctx, "id");
        const mapped = act.optionMap ? optStrings(ctx.options, act.optionMap) : {};
        const body = await ctx.resolveBody(mapped);
        const data = await ctx.client.requestJson(
          "POST",
          `${basePath}/${encodeURIComponent(id)}/actions/${encodeURIComponent(act.action)}`,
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
  method: HttpMethod;
  path: string;
  args?: readonly ArgSpec[];
  options?: readonly OptionSpec[];
  queryMap?: Record<string, string>;
  bodyMap?: Record<string, string>;
  columns?: readonly string[];
  examples?: readonly string[];
  skipAuth?: boolean;
  /** Resolve the concrete URL path from args/options; defaults to replacing `:param` from args. */
  resolvePath?: (ctx: CommandContext) => string;
  binary?: boolean;
  sendEmptyObject?: boolean;
}): CommandDef {
  return {
    name: spec.name,
    summary: spec.summary,
    description: spec.description,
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
            return encodeURIComponent(direct.trim());
          });

      const query: Record<string, string | number | boolean | undefined> = {};
      if (spec.queryMap) {
        for (const [optName, qName] of Object.entries(spec.queryMap)) {
          const val = ctx.options[optName];
          if (val !== undefined) query[qName] = val as string | number | boolean;
        }
      }

      let body: Record<string, unknown> | undefined;
      if (spec.method !== "GET") {
        const mapped = spec.bodyMap ? optStrings(ctx.options, spec.bodyMap) : {};
        const built = await ctx.resolveBody(mapped);
        if (Object.keys(built).length > 0 || spec.sendEmptyObject) {
          body = built;
        }
      }

      if (spec.binary) {
        const binary = await ctx.client.requestBinary(spec.method, concretePath, {
          query,
          body,
          skipAuth: spec.skipAuth,
        });
        return { binary };
      }

      const data = await ctx.client.requestJson(spec.method, concretePath, {
        query,
        body,
        skipAuth: spec.skipAuth,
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
            encodeURIComponent(requireArg(ctx, param)),
          );
      const extraFields: Record<string, string | number | boolean | undefined> = {};
      if (spec.extraFieldsMap) {
        for (const [optName, fieldKey] of Object.entries(spec.extraFieldsMap)) {
          const val = ctx.options[optName];
          if (val !== undefined) extraFields[fieldKey] = val as string | number | boolean;
        }
      }
      const query: Record<string, string | number | boolean | undefined> = {};
      if (spec.queryMap) {
        for (const [optName, qKey] of Object.entries(spec.queryMap)) {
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
