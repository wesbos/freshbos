export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type OutputFormat = "table" | "json" | "jsonl" | "csv" | "ids" | "raw";

/**
 * Stable, script-friendly exit codes shared across all commands.
 * Agents and shell pipelines can branch on these without parsing stderr text.
 */
export const ExitCode = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  CONFLICT: 6,
  RATE_LIMIT: 7,
  NETWORK: 8,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export class CliError extends Error {
  readonly exitCode: ExitCodeValue;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    message: string,
    exitCode: ExitCodeValue = ExitCode.ERROR,
    opts?: { status?: number; details?: unknown },
  ) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.status = opts?.status;
    this.details = opts?.details;
  }
}

export type OptionType = "string" | "boolean" | "number" | "json" | "array";

export type OptionSpec = {
  name: string;
  alias?: string;
  type: OptionType;
  description: string;
  required?: boolean;
  default?: string | boolean | number;
  choices?: readonly string[];
  valueName?: string;
  integer?: boolean;
  min?: number;
  clearable?: boolean;
};

export type ArgSpec = {
  name: string;
  description: string;
  required?: boolean;
  variadic?: boolean;
};

export type EndpointRef = {
  method: HttpMethod;
  path: string;
};

export type GlobalOptions = {
  url?: string;
  token?: string;
  tokenStdin: boolean;
  cookie?: string;
  business?: string;
  profile?: string;
  format?: OutputFormat;
  fields?: string[];
  includeRaw: boolean;
  dryRun: boolean;
  quiet: boolean;
  output?: string;
  data?: string;
  dataFile?: string;
  set: string[];
  timeout?: number;
  retry: boolean;
  allowInsecureHttp: boolean;
  help: boolean;
  version: boolean;
  verbose: boolean;
  noColor: boolean;
};

export type BinaryPayload = {
  bytes?: Uint8Array;
  stream?: ReadableStream<Uint8Array>;
  contentType?: string;
  filename?: string;
  sourceUrl?: string;
};

export type CommandResult = {
  data?: unknown;
  columns?: readonly string[];
  bulkKeys?: readonly string[];
  table?: { headings: string[]; keys: string[]; rows: Record<string, unknown>[] };
  message?: string;
  binary?: BinaryPayload;
  idField?: string;
  idsNote?: string;
  rowsNote?: string;
};

export type IoStreams = {
  stdout: (chunk: string | Uint8Array) => void;
  /** Optional Node Writable for backpressure-aware binary streaming (defaults to process.stdout in defaultIo). */
  stdoutStream?: import("node:stream").Writable;
  stderr: (chunk: string) => void;
  stdinText: () => Promise<string>;
  promptSecret?: (prompt: string) => Promise<string>;
  isStdoutTty: boolean;
  isStdinTty?: boolean;
};

export type CommandContext = {
  args: Record<string, string | string[] | undefined>;
  positionals: string[];
  /** Options explicitly passed on the CLI (plus non-body command defaults where appropriate). */
  options: Record<string, unknown>;
  /** Exact set of option names explicitly supplied on the command line. */
  explicitOptions: ReadonlySet<string>;
  global: GlobalOptions;
  client: import("./client").BosBooksClient;
  configPath: string;
  env: NodeJS.ProcessEnv;
  io: IoStreams;
  registry: CommandGroup[];
  commandPath: string[];
  resolveBody: (extra?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

export type CommandDef = {
  name: string;
  summary: string;
  description?: string;
  aliases?: readonly string[];
  args?: readonly ArgSpec[];
  options?: readonly OptionSpec[];
  examples?: readonly string[];
  endpoints?: readonly EndpointRef[];
  takesBody?: boolean;
  defaultColumns?: readonly string[];
  bulkKeys?: readonly string[];
  mutating?: boolean;
  run: (ctx: CommandContext) => Promise<CommandResult | void>;
};

export type CommandGroup = {
  name: string;
  summary: string;
  description?: string;
  aliases?: readonly string[];
  commands: readonly CommandDef[];
  subgroups?: readonly CommandGroup[];
};
