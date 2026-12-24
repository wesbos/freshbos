import { createReadStream, openAsBlob, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  redactBody,
  redactHeaders,
  redactUrl,
  sanitizeDownloadFilename,
  validateHeaderValue,
  validateServerUrl,
} from "./security";
import type { BinaryPayload, HttpMethod } from "./types";
import { CliError, ExitCode } from "./types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ClientOptions = {
  baseUrl: string;
  token?: string;
  cookie?: string;
  business?: string;
  dryRun?: boolean;
  verbose?: boolean;
  allowInsecureHttp?: boolean;
  timeoutMs?: number;
  retry?: boolean;
  maxRetries?: number;
  retryDelayMs?: (attempt: number, retryAfterMs?: number) => number;
  fetchImpl?: FetchLike;
  onLog?: (line: string) => void;
};

export type RequestOpts = {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Override base auth (for example, raw token or unauthenticated public endpoints). */
  skipAuth?: boolean;
  /** Override timeout in milliseconds for long-running requests (backups, uploads, imports). */
  timeoutMs?: number;
};

export const DEFAULT_TIMEOUT_MS = 30_000;
export const LONG_OPERATION_TIMEOUT_MS = 300_000;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_ERROR_DETAILS_CHARS = 2_048;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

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
    let decoded = utf8[1];
    try {
      decoded = decodeURIComponent(utf8[1]);
    } catch {
      // Fall back to raw segment.
    }
    return sanitizeDownloadFilename(decoded);
  }
  const plain = /filename="?([^";\r\n]+)"?/i.exec(disposition);
  return plain?.[1]?.trim() ? sanitizeDownloadFilename(plain[1].trim()) : undefined;
}

/**
 * Extract active `name=value` pairs from Set-Cookie headers, ignoring cleared/expired cookies
 * (empty value or Max-Age<=0, SEC-15).
 */
export function extractCookies(headers: Headers): string | undefined {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(headers)
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];
  const pairs: string[] = [];
  for (const line of rawList) {
    const segments = line.split(";").map((s) => s.trim());
    const pair = segments[0];
    if (!pair || !pair.includes("=")) continue;
    const eqIdx = pair.indexOf("=");
    const cookieVal = pair.slice(eqIdx + 1).trim();
    if (!cookieVal) continue;
    let deleted = false;
    for (const attr of segments.slice(1)) {
      const m = /^max-age\s*=\s*(-?\d+)/i.exec(attr);
      if (m && Number(m[1]) <= 0) {
        deleted = true;
        break;
      }
      const exp = /^expires\s*=\s*(.+)$/i.exec(attr);
      if (exp) {
        const ts = Date.parse(exp[1]!);
        if (Number.isFinite(ts) && ts <= 0) {
          deleted = true;
          break;
        }
      }
    }
    if (!deleted) pairs.push(pair);
  }
  return pairs.length > 0 ? pairs.join("; ") : undefined;
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(Number(trimmed) * 1000)));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ts - Date.now()));
  }
  return undefined;
}

function defaultRetryDelay(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  const base = Math.min(2000, 200 * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 150);
  return base + jitter;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertUploadFile(filePath: string): number {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      throw new CliError(`Upload path "${filePath}" is not a regular file`, ExitCode.USAGE);
    }
    return st.size;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(
      `Cannot read upload file "${filePath}": ${(err as Error).message}`,
      ExitCode.USAGE,
    );
  }
}

function formatNetworkError(err: unknown, url: string): string {
  const safeUrl = redactUrl(url);
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `Request timed out reaching ${safeUrl}`;
    }
    const cause = err.cause as { code?: string; message?: string } | undefined;
    const code = typeof cause?.code === "string" ? cause.code : undefined;
    const detail = code ? `${err.message} (${code})` : err.message;
    return `Network error reaching ${safeUrl}: ${detail}`;
  }
  return `Network error reaching ${safeUrl}: ${String(err)}`;
}

export class BosBooksClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly cookie?: string;
  private readonly business?: string;
  readonly dryRun: boolean;
  private readonly verbose: boolean;
  readonly allowInsecureHttp: boolean;
  readonly timeoutMs: number;
  private readonly retry: boolean;
  private readonly maxRetries: number;
  private readonly retryDelayMs: (attempt: number, retryAfterMs?: number) => number;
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
    this.allowInsecureHttp = Boolean(opts.allowInsecureHttp);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = opts.retry !== false;
    this.maxRetries = opts.maxRetries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? defaultRetryDelay;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onLog = opts.onLog;
  }

  private requireValidatedBaseUrl(): URL {
    if (!this.baseUrl) {
      throw new CliError(
        'No BosBooks server URL configured. Pass --url <url>, set BOSBOOKS_URL, or run "bosbooks config set url <url>".',
        ExitCode.USAGE,
      );
    }
    return validateServerUrl(this.baseUrl, { allowInsecureHttp: this.allowInsecureHttp });
  }

  buildUrl(endpointPath: string, query?: RequestOpts["query"]): string {
    const base = this.requireValidatedBaseUrl();
    const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    // Preserve any base path prefix (e.g. https://host/subpath) and any query already in endpointPath (F-34).
    const baseHref = `${base.origin}${base.pathname.replace(/\/+$/, "")}`;
    const full = new URL(`${baseHref}${cleanPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === "") continue;
        full.searchParams.set(k, String(v));
      }
    }
    return full.toString();
  }

  private buildHeaders(
    method: HttpMethod,
    opts?: RequestOpts,
    contentType?: string,
  ): Record<string, string> {
    const base = this.requireValidatedBaseUrl();
    const headers: Record<string, string> = {
      Accept: "application/json, */*",
    };
    if (contentType) headers["Content-Type"] = contentType;
    if (method !== "GET") {
      headers.Origin = base.origin;
    }
    if (!opts?.skipAuth) {
      if (this.token) {
        validateHeaderValue(this.token, "Bearer token");
        headers.Authorization = `Bearer ${this.token}`;
      }
      if (this.cookie) {
        validateHeaderValue(this.cookie, "Cookie header");
        headers.Cookie = this.cookie;
      }
    }
    if (this.business) {
      validateHeaderValue(this.business, "business header");
      headers["X-BosBooks-Business"] = this.business;
    }
    if (opts?.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        validateHeaderValue(v, `header "${k}"`);
        headers[k] = v;
      }
    }
    return headers;
  }

  private async execute(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const canRetry = this.retry && method === "GET" && this.maxRetries > 0;
    const totalAttempts = canRetry ? this.maxRetries + 1 : 1;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      const safeUrl = redactUrl(url);
      if (this.verbose && this.onLog) {
        this.onLog(`> ${method} ${safeUrl}${attempt > 0 ? ` (retry ${attempt})` : ""}`);
      }

      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          redirect: "manual",
          signal,
        });
      } catch (err) {
        throw new CliError(formatNetworkError(err, url), ExitCode.NETWORK);
      }

      if (this.verbose && this.onLog) {
        this.onLog(`< ${res.status} ${res.statusText}`);
      }

      // Refuse to follow redirects automatically (prevents leaking credentials/passwords cross-origin, SEC-04).
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get("location");
        let targetHint = "another location";
        if (loc) {
          try {
            const targetUrl = new URL(loc, url);
            targetHint = `${targetUrl.origin}${targetUrl.pathname}`;
          } catch {
            targetHint = redactUrl(loc);
          }
        }
        throw new CliError(
          `Refusing to follow HTTP ${res.status} redirect to ${targetHint}. Update --url to point directly to the canonical BosBooks server URL.`,
          ExitCode.NETWORK,
          { status: res.status },
        );
      }

      const setCookie = extractCookies(res.headers);
      if (setCookie) this.lastSetCookie = setCookie;

      if (!res.ok) {
        if (canRetry && RETRYABLE_STATUSES.has(res.status) && attempt < totalAttempts - 1) {
          const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
          await res.body?.cancel().catch(() => undefined);
          await sleep(this.retryDelayMs(attempt, retryAfterMs));
          continue;
        }

        const text = await res.text().catch(() => "");
        let details: unknown;
        let message = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          details = parsed;
          const errMsg = parsed.error ?? parsed.message;
          if (typeof errMsg === "string" && errMsg.trim()) {
            message = errMsg.trim();
          }
        } catch {
          // Non-JSON error (e.g. HTML 503 page): keep short status message and cap details (P-07).
          if (text) {
            details =
              text.length > MAX_ERROR_DETAILS_CHARS
                ? `${text.slice(0, MAX_ERROR_DETAILS_CHARS)}… [truncated ${text.length - MAX_ERROR_DETAILS_CHARS} bytes]`
                : text;
          }
        }
        throw new CliError(message, statusToExitCode(res.status), { status: res.status, details });
      }
      return res;
    }

    throw new CliError(`Request failed reaching ${redactUrl(url)}`, ExitCode.NETWORK);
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
        url: redactUrl(url),
        headers: redactHeaders(headers),
        body: opts?.body !== undefined ? redactBody(opts.body) : null,
      } as T;
    }

    const res = await this.execute(
      url,
      {
        method,
        headers,
        body: hasBody ? JSON.stringify(opts.body) : undefined,
      },
      opts?.timeoutMs ?? this.timeoutMs,
    );
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new CliError(formatNetworkError(err, url), ExitCode.NETWORK);
    }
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
  ): Promise<BinaryPayload> {
    const url = this.buildUrl(endpointPath, opts?.query);
    const hasBody = opts?.body !== undefined && method !== "GET";
    const headers = this.buildHeaders(method, opts, hasBody ? "application/json" : undefined);

    if (this.dryRun && method !== "GET") {
      const payload = JSON.stringify(
        {
          dryRun: true,
          method,
          url: redactUrl(url),
          headers: redactHeaders(headers),
          body: opts?.body !== undefined ? redactBody(opts.body) : null,
        },
        null,
        2,
      );
      return {
        bytes: new TextEncoder().encode(payload),
        contentType: "application/json",
      };
    }

    const effectiveTimeout = opts?.timeoutMs ?? Math.max(this.timeoutMs, LONG_OPERATION_TIMEOUT_MS);
    const res = await this.execute(
      url,
      {
        method,
        headers,
        body: hasBody ? JSON.stringify(opts.body) : undefined,
      },
      effectiveTimeout,
    );

    const contentType = res.headers.get("content-type") ?? undefined;
    const filename = parseFilename(res.headers.get("content-disposition"));

    // Stream response body directly to disk/stdout when available (O(1) RAM for large backups, P-09).
    if (res.body) {
      return {
        stream: res.body,
        contentType,
        filename,
      };
    }

    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw new CliError(formatNetworkError(err, url), ExitCode.NETWORK);
    }
    return {
      bytes: buf,
      contentType,
      filename,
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
      timeoutMs?: number;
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
        url: redactUrl(url),
        headers: redactHeaders(headers),
        multipart: {
          field: opts?.fieldName ?? "file",
          file: filePath,
          filename,
          fields: redactBody(opts?.extraFields ?? {}),
        },
      } as T;
    }

    assertUploadFile(filePath);
    const blob = await openAsBlob(filePath);
    const form = new FormData();
    form.append(opts?.fieldName ?? "file", blob, filename);
    if (opts?.extraFields) {
      for (const [k, v] of Object.entries(opts.extraFields)) {
        if (v !== undefined) form.append(k, String(v));
      }
    }

    const res = await this.execute(
      url,
      {
        method,
        headers,
        body: form,
      },
      opts?.timeoutMs ?? Math.max(this.timeoutMs, LONG_OPERATION_TIMEOUT_MS),
    );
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
      timeoutMs?: number;
    },
  ): Promise<T> {
    const url = this.buildUrl(endpointPath, opts?.query);
    const filename = path.basename(filePath);
    const extraHeaders: Record<string, string> = {};
    // URI-encode non-ASCII filenames so Headers never fails with a ByteString error (F-27).
    if (opts?.filenameHeader) extraHeaders[opts.filenameHeader] = encodeURIComponent(filename);
    const headers = this.buildHeaders(
      method,
      { headers: extraHeaders },
      opts?.contentType ?? "application/octet-stream",
    );

    if (this.dryRun) {
      return {
        dryRun: true,
        method,
        url: redactUrl(url),
        headers: redactHeaders(headers),
        rawFile: filePath,
      } as T;
    }

    const fileSize = assertUploadFile(filePath);
    headers["Content-Length"] = String(fileSize);
    const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
    const init: RequestInit & { duplex: "half" } = {
      method,
      headers,
      body: stream,
      duplex: "half",
    };

    const res = await this.execute(
      url,
      init,
      opts?.timeoutMs ?? Math.max(this.timeoutMs, LONG_OPERATION_TIMEOUT_MS),
    );
    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }
}
