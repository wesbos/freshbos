import { readFileSync } from "node:fs";
import path from "node:path";
import { CliError, ExitCode } from "./types";
import type { HttpMethod } from "./types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ClientOptions = {
  baseUrl: string;
  token?: string;
  cookie?: string;
  business?: string;
  dryRun?: boolean;
  verbose?: boolean;
  fetchImpl?: FetchLike;
  onLog?: (line: string) => void;
};

export type RequestOpts = {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Override base auth (for example, raw token or unauthenticated public endpoints). */
  skipAuth?: boolean;
};

export type BinaryResponse = {
  bytes: Uint8Array;
  contentType?: string;
  filename?: string;
};

export function statusToExitCode(status: number): (typeof ExitCode)[keyof typeof ExitCode] {
  if (status === 400 || status === 422) return ExitCode.USAGE;
  if (status === 401) return ExitCode.AUTH;
  if (status === 403) return ExitCode.FORBIDDEN;
  if (status === 404) return ExitCode.NOT_FOUND;
  if (status === 409) return ExitCode.CONFLICT;
  if (status === 429) return ExitCode.RATE_LIMIT;
  return ExitCode.ERROR;
}

function parseFilename(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const utf8 = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = /filename="?([^";\r\n]+)"?/i.exec(disposition);
  return plain?.[1]?.trim() || undefined;
}

function extractCookies(headers: Headers): string | undefined {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(headers)
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];
  const pairs = rawList
    .map((line) => line.split(";", 1)[0]?.trim())
    .filter((pair): pair is string => Boolean(pair && pair.includes("=")));
  return pairs.length > 0 ? pairs.join("; ") : undefined;
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie") {
      out[k] = "[REDACTED]";
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class BosBooksClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly cookie?: string;
  private readonly business?: string;
  readonly dryRun: boolean;
  private readonly verbose: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly onLog?: (line: string) => void;
  lastSetCookie?: string;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.cookie = opts.cookie;
    this.business = opts.business;
    this.dryRun = Boolean(opts.dryRun);
    this.verbose = Boolean(opts.verbose);
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onLog = opts.onLog;
  }

  private requireBaseUrl(): string {
    if (!this.baseUrl) {
      throw new CliError(
        'No BosBooks server URL configured. Pass --url <url>, set BOSBOOKS_URL, or run "bosbooks config set url <url>".',
        ExitCode.USAGE,
      );
    }
    return this.baseUrl;
  }

  buildUrl(endpointPath: string, query?: RequestOpts["query"]): string {
    const root = this.requireBaseUrl();
    const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    const qs = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === "") continue;
        qs.set(k, String(v));
      }
    }
    const suffix = qs.toString();
    return `${root}${cleanPath}${suffix ? `?${suffix}` : ""}`;
  }

  private buildHeaders(
    method: HttpMethod,
    opts?: RequestOpts,
    contentType?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json, */*",
    };
    if (contentType) headers["Content-Type"] = contentType;
    if (method !== "GET" && this.baseUrl) {
      try {
        headers.Origin = new URL(this.baseUrl).origin;
      } catch {
        // Ignore malformed URL; buildUrl/fetch will report it cleanly.
      }
    }
    if (!opts?.skipAuth) {
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      if (this.cookie) headers.Cookie = this.cookie;
    }
    if (this.business) headers["X-BosBooks-Business"] = this.business;
    if (opts?.headers) {
      for (const [k, v] of Object.entries(opts.headers)) headers[k] = v;
    }
    return headers;
  }

  private async execute(url: string, init: RequestInit): Promise<Response> {
    if (this.verbose && this.onLog) {
      this.onLog(`> ${init.method ?? "GET"} ${url}`);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, init);
    } catch (err) {
      throw new CliError(
        `Network error reaching ${url}: ${(err as Error).message}`,
        ExitCode.NETWORK,
      );
    }
    if (this.verbose && this.onLog) {
      this.onLog(`< ${res.status} ${res.statusText}`);
    }
    const setCookie = extractCookies(res.headers);
    if (setCookie) this.lastSetCookie = setCookie;

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let details: unknown = text;
      let message = text || `${res.status} ${res.statusText}`;
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        details = parsed;
        const errMsg = parsed.error ?? parsed.message;
        if (typeof errMsg === "string" && errMsg.trim()) message = errMsg.trim();
      } catch {
        // Keep raw text when response isn't JSON.
      }
      throw new CliError(message, statusToExitCode(res.status), { status: res.status, details });
    }
    return res;
  }

  async requestJson<T = unknown>(
    method: HttpMethod,
    endpointPath: string,
    opts?: RequestOpts,
  ): Promise<T> {
    const url = this.buildUrl(endpointPath, opts?.query);
    const hasBody = opts?.body !== undefined && method !== "GET";
    const headers = this.buildHeaders(method, opts, hasBody ? "application/json" : undefined);

    if (this.dryRun && method !== "GET") {
      return {
        dryRun: true,
        method,
        url,
        headers: redactHeaders(headers),
        body: opts?.body ?? null,
      } as T;
    }

    const res = await this.execute(url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }

  async requestBinary(
    method: HttpMethod,
    endpointPath: string,
    opts?: RequestOpts,
  ): Promise<BinaryResponse> {
    const url = this.buildUrl(endpointPath, opts?.query);
    const hasBody = opts?.body !== undefined && method !== "GET";
    const headers = this.buildHeaders(method, opts, hasBody ? "application/json" : undefined);

    if (this.dryRun && method !== "GET") {
      const payload = JSON.stringify(
        {
          dryRun: true,
          method,
          url,
          headers: redactHeaders(headers),
          body: opts?.body ?? null,
        },
        null,
        2,
      );
      return {
        bytes: new TextEncoder().encode(payload),
        contentType: "application/json",
      };
    }

    const res = await this.execute(url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(opts.body) : undefined,
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    return {
      bytes: buf,
      contentType: res.headers.get("content-type") ?? undefined,
      filename: parseFilename(res.headers.get("content-disposition")),
    };
  }

  async uploadMultipart<T = unknown>(
    endpointPath: string,
    filePath: string,
    opts?: {
      fieldName?: string;
      extraFields?: Record<string, string | number | boolean | undefined>;
      query?: RequestOpts["query"];
      method?: "POST" | "PUT";
    },
  ): Promise<T> {
    const method = opts?.method ?? "POST";
    const url = this.buildUrl(endpointPath, opts?.query);
    const headers = this.buildHeaders(method, undefined);
    const filename = path.basename(filePath);

    if (this.dryRun) {
      return {
        dryRun: true,
        method,
        url,
        headers: redactHeaders(headers),
        multipart: {
          field: opts?.fieldName ?? "file",
          file: filePath,
          filename,
          fields: opts?.extraFields ?? {},
        },
      } as T;
    }

    const bytes = readFileSync(filePath);
    const form = new FormData();
    form.append(opts?.fieldName ?? "file", new Blob([bytes]), filename);
    if (opts?.extraFields) {
      for (const [k, v] of Object.entries(opts.extraFields)) {
        if (v !== undefined) form.append(k, String(v));
      }
    }

    const res = await this.execute(url, {
      method,
      headers,
      body: form,
    });
    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }

  async uploadRaw<T = unknown>(
    method: "POST" | "PUT",
    endpointPath: string,
    filePath: string,
    opts?: {
      filenameHeader?: string;
      contentType?: string;
      query?: RequestOpts["query"];
    },
  ): Promise<T> {
    const url = this.buildUrl(endpointPath, opts?.query);
    const filename = path.basename(filePath);
    const extraHeaders: Record<string, string> = {};
    if (opts?.filenameHeader) extraHeaders[opts.filenameHeader] = filename;
    const headers = this.buildHeaders(
      method,
      { headers: extraHeaders },
      opts?.contentType ?? "application/octet-stream",
    );

    if (this.dryRun) {
      return {
        dryRun: true,
        method,
        url,
        headers: redactHeaders(headers),
        rawFile: filePath,
      } as T;
    }

    const bytes = readFileSync(filePath);
    const res = await this.execute(url, {
      method,
      headers,
      body: bytes,
    });
    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }
}
