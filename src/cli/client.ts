import { randomBytes } from "node:crypto";
import diagnosticsChannel from "node:diagnostics_channel";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import {
  redactBody,
  redactHeaders,
  redactUrl,
  sanitizeDownloadFilename,
  validateHeaderValue,
  validateServerUrl,
  withRetryWarning,
} from "./security";
import type { BinaryPayload, ExitCodeValue, HttpMethod } from "./types";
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
  /** Explicit user-specified timeout (overrides per-command defaults when set). */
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
  /** Default timeout for long-running requests (honored only when the user did not set --timeout). */
  timeoutMs?: number;
  readOnly?: boolean;
  allowText?: boolean;
  allowHtml?: boolean;
};

export const DEFAULT_TIMEOUT_MS = 30_000;
export const LONG_OPERATION_TIMEOUT_MS = 300_000;
const UNDICI_HEADERS_TIMEOUT_GUARD_MS = 290_000;
const MAX_ERROR_READ_BYTES = 65_536;
const UPLOAD_CHUNK_BYTES = 65_536;
const MAX_ERROR_DETAILS_CHARS = 2_048;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const UNKNOWN_OUTCOME_STATUSES = new Set([502, 504, 520, 524]);
const GATEWAY_TIMEOUT_STATUSES = new Set([504, 524]);
const UNDICI_HEADERS_SENT = "undici:client:sendHeaders";
export const MISSING_URL_MESSAGE =
  'No BosBooks server URL configured. Pass --url <url>, set BOSBOOKS_URL, or run "bosbooks config set url <url>".';
const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
]);

function networkErrorCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const cause = err.cause as { code?: unknown } | undefined;
  return [cause?.code, (err as NodeJS.ErrnoException).code].find((c) => typeof c === "string") as
    | string
    | undefined;
}

function isRetryableNetworkError(err: unknown): boolean {
  return RETRYABLE_NETWORK_CODES.has(networkErrorCode(err) ?? "");
}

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
 * (empty value, Max-Age<=0, or past Expires date).
 */
export function extractCookies(headers: Headers): string | undefined {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(headers)
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];
  const now = Date.now();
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
        if (Number.isFinite(ts) && ts <= now) {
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
    return Math.ceil(Number(trimmed) * 1000);
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.max(0, ts - Date.now());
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

type UploadFile = {
  size: number;
  read: () => AsyncGenerator<Buffer>;
  close: () => void;
};

function unreadable(filePath: string, err: unknown, exitCode?: ExitCodeValue): CliError {
  return new CliError(`Cannot read upload file "${filePath}": ${(err as Error).message}`, exitCode);
}

async function openUploadFile(filePath: string): Promise<UploadFile> {
  const { O_RDONLY, O_NONBLOCK } = constants;
  const usage = (err: unknown) => {
    throw unreadable(filePath, err, ExitCode.USAGE);
  };
  const file = await open(filePath, O_RDONLY | O_NONBLOCK).catch(usage);
  const close = () => void file.close().catch(() => undefined);
  const st = await file.stat().catch((err: unknown) => {
    close();
    return usage(err);
  });
  if (!st.isFile()) {
    close();
    throw new CliError(`Upload path "${filePath}" is not a regular file`, ExitCode.USAGE);
  }
  const { size } = st;
  async function* read(): AsyncGenerator<Buffer> {
    for (let sent = 0; sent < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(UPLOAD_CHUNK_BYTES, size - sent));
      const { bytesRead } = await file
        .read(chunk, 0, chunk.byteLength, sent)
        .catch((err: unknown) => {
          throw unreadable(filePath, err);
        });
      if (bytesRead === 0) {
        throw new CliError(`"${filePath}" got smaller while it was being uploaded`);
      }
      sent += bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
  }
  return { size, read, close };
}

function escapeMultipartParam(value: string): string {
  return value
    .replaceAll(/[\r\n]/g, "_")
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`);
}

/**
 * Build a true streaming `multipart/form-data` body with exact `Content-Length`.
 * Avoids Node's `FormData` + `openAsBlob` + `redirect: "error"` `ERR_INVALID_STATE` crash on
 * redirects, dropped connections, and early 413 responses, while keeping peak RAM constant.
 */
function buildMultipartUpload(
  file: UploadFile,
  fieldName: string,
  filename: string,
  extraFields?: Record<string, string | number | boolean | undefined>,
): { contentType: string; contentLength: number; stream: ReadableStream<Uint8Array> } {
  const boundary = `----BosBooksFormBoundary${randomBytes(16).toString("hex")}`;
  const parts: Buffer[] = [];
  if (extraFields) {
    for (const [k, v] of Object.entries(extraFields)) {
      if (v === undefined) continue;
      const safeVal = String(v).replaceAll(/[\r\n]/g, " ");
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartParam(k)}"\r\n\r\n${safeVal}\r\n`,
          "utf-8",
        ),
      );
    }
  }
  const fileHeader = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartParam(fieldName)}"; filename="${escapeMultipartParam(filename)}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    "utf-8",
  );
  const preamble = Buffer.concat([...parts, fileHeader]);
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8");
  const contentLength = preamble.byteLength + file.size + epilogue.byteLength;

  async function* generateChunks(): AsyncGenerator<Buffer> {
    yield preamble;
    yield* file.read();
    yield epilogue;
  }

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    stream: Readable.toWeb(Readable.from(generateChunks())) as ReadableStream<Uint8Array>,
  };
}

/**
 * Public Node stdlib `http`/`https` transport used for long-timeout (>290s) and streamed-upload
 * requests so Node undici's hardcoded 300s `headersTimeout` never defeats `--timeout 900000`
 * and streamed uploads never buffer or crash on early responses.
 */
function nodeHttpFetch(
  inputUrl: string,
  init: RequestInit = {},
  onSent?: () => void,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(inputUrl);
    const mod = parsed.protocol === "https:" ? https : http;
    const reqHeaders: Record<string, string> = {};
    if (init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        reqHeaders[k] = v;
      }
    }

    let settled = false;
    let response: http.IncomingMessage | undefined;
    const signal = init.signal ?? undefined;
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = mod.request(
      parsed,
      {
        method: init.method ?? "GET",
        headers: reqHeaders,
        // Disable Node's socket inactivity timeout so AbortSignal is the single timeout authority.
        timeout: 0,
      },
      (res) => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        response = res;
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i];
          const v = res.rawHeaders[i + 1];
          if (k !== undefined && v !== undefined) {
            try {
              headers.append(k, v);
            } catch {
              // Skip invalid header lines.
            }
          }
        }
        const status = res.statusCode ?? 200;
        const statusText = res.statusMessage ?? "";
        const nullBodyStatus = status === 204 || status === 205 || status === 304;
        if (nullBodyStatus) {
          res.resume();
          signal?.removeEventListener("abort", onAbort);
          resolve(new Response(null, { status, statusText, headers }));
          return;
        }
        res.once("end", () => signal?.removeEventListener("abort", onAbort));
        res.once("close", () => signal?.removeEventListener("abort", onAbort));
        const webBody = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(webBody, { status, statusText, headers }));
      },
    );

    const onAbort = () => {
      const reason = signal?.reason ?? new DOMException("Timed out", "TimeoutError");
      response?.destroy(reason);
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      finishReject(reason);
    };

    req.on("error", (err) => {
      finishReject(err);
    });
    if (onSent) {
      req.once("socket", (socket) => {
        const { secureConnecting } = socket as { secureConnecting?: boolean };
        if (secureConnecting) socket.once("secureConnect", onSent);
        else if (socket.connecting) socket.once("connect", onSent);
        else onSent();
      });
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const body = init.body;
    if (body === undefined || body === null) {
      req.end();
    } else if (typeof body === "string") {
      req.end(body, "utf-8");
    } else if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
      req.end(body);
    } else if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
      const nodeIn = Readable.fromWeb(body as unknown as import("node:stream/web").ReadableStream);
      nodeIn.on("error", (err) => {
        req.destroy(err);
        finishReject(err);
      });
      // Stop pumping cleanly if the server sends an early response (e.g. 413 or 302) before EOF.
      req.on("response", () => {
        nodeIn.unpipe(req);
        nodeIn.destroy();
      });
      nodeIn.pipe(req);
    } else {
      req.end();
    }
  });
}

function networkError(err: unknown, url: string, write: boolean, sent = true): CliError {
  const local = err instanceof CliError;
  const message = local ? err.message : formatNetworkError(err, url);
  return new CliError(
    write && sent ? withRetryWarning(message) : message,
    local ? err.exitCode : ExitCode.NETWORK,
  );
}

const isWrite = (method: string, opts?: { readOnly?: boolean }) =>
  method !== "GET" && !opts?.readOnly;

function formatNetworkError(err: unknown, url: string): string {
  const safeUrl = redactUrl(url);
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `Request timed out reaching ${safeUrl}`;
    }
    const code = networkErrorCode(err);
    let root: Error = err;
    while (!code && root.cause instanceof Error) root = root.cause;
    const detail =
      code && !root.message.includes(code) ? `${root.message} (${code})`.trimStart() : root.message;
    const refusedBody =
      [err, err.cause].some((e) => (e as NodeJS.ErrnoException)?.syscall === "write") &&
      (code === "EPIPE" || code === "ECONNRESET");
    const hint = refusedBody
      ? ". The server closed the connection while data was being sent. The file or data may be too large"
      : "";
    return `Network error reaching ${safeUrl}: ${detail}${hint}`;
  }
  return `Network error reaching ${safeUrl}: ${String(err)}`;
}

/** Read at most `maxBytes` from a Response error body so giant HTML error pages never spike RAM. */
async function readLimitedText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const full = await res.text().catch(() => "");
    return full.length > maxBytes
      ? { text: full.slice(0, maxBytes), truncated: true }
      : { text: full, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Best-effort read of error body.
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(chunks.reduce((acc, c) => acc + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(combined), truncated };
}

function capString(text: string): string {
  return text.length > MAX_ERROR_DETAILS_CHARS
    ? `${text.slice(0, MAX_ERROR_DETAILS_CHARS)}… [truncated]`
    : text;
}

function capDetails(details: unknown): unknown {
  if (typeof details === "string") return capString(details);
  try {
    const serialized = JSON.stringify(details);
    if (serialized.length <= MAX_ERROR_DETAILS_CHARS) return details;
    return `${serialized.slice(0, MAX_ERROR_DETAILS_CHARS)}… [truncated]`;
  } catch {
    return undefined;
  }
}

export class BosBooksClient {
  readonly baseUrl: string;
  readonly token?: string;
  readonly cookie?: string;
  readonly business?: string;
  readonly dryRun: boolean;
  private readonly verbose: boolean;
  readonly allowInsecureHttp: boolean;
  /** User's explicit --timeout / BOSBOOKS_TIMEOUT if set; undefined means use per-operation defaults. */
  readonly userTimeoutMs?: number;
  private readonly retry: boolean;
  private readonly maxRetries: number;
  private readonly retryDelayMs: (attempt: number, retryAfterMs?: number) => number;
  private readonly customFetch?: FetchLike;
  private readonly onLog?: (line: string) => void;
  lastSetCookie?: string;
  changeMade = false;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.cookie = opts.cookie;
    this.business = opts.business;
    this.dryRun = Boolean(opts.dryRun);
    this.verbose = Boolean(opts.verbose);
    this.allowInsecureHttp = Boolean(opts.allowInsecureHttp);
    this.userTimeoutMs = opts.timeoutMs;
    this.retry = opts.retry !== false;
    this.maxRetries = opts.maxRetries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? defaultRetryDelay;
    this.customFetch = opts.fetchImpl;
    this.onLog = opts.onLog;
  }

  private resolveTimeoutMs(commandDefaultMs: number): number {
    return this.userTimeoutMs ?? commandDefaultMs;
  }

  private logLine(line: string): void {
    if (this.verbose && this.onLog) {
      this.onLog(line);
    }
  }

  private requireValidatedBaseUrl(): URL {
    if (!this.baseUrl) {
      throw new CliError(MISSING_URL_MESSAGE, ExitCode.USAGE);
    }
    return validateServerUrl(this.baseUrl, { allowInsecureHttp: this.allowInsecureHttp });
  }

  buildUrl(endpointPath: string, query?: RequestOpts["query"]): string {
    const base = this.requireValidatedBaseUrl();
    const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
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

  private async execute(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    opts?: { streamingBody?: boolean; readOnly?: boolean },
  ): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const write = isWrite(method, opts);
    const canRetry = this.retry && method === "GET" && this.maxRetries > 0;
    const totalAttempts = canRetry ? this.maxRetries + 1 : 1;

    let sent = Boolean(this.customFetch);
    const onSent = () => {
      sent = true;
    };
    const onHeadersSent = (message: unknown) => {
      if ((message as { request: { method: string } }).request.method !== "CONNECT") onSent();
    };

    // Use public Node stdlib http/https when no custom fetchImpl is injected AND either:
    // - timeout exceeds undici's 300s headersTimeout, OR
    // - body is a streamed upload (prevents undici FormData/stream buffering & crashes).
    const transport: FetchLike = this.customFetch
      ? this.customFetch
      : opts?.streamingBody || timeoutMs > UNDICI_HEADERS_TIMEOUT_GUARD_MS
        ? (input, reqInit) => nodeHttpFetch(input, reqInit, onSent)
        : (input, reqInit) => fetch(input, reqInit);

    const deadline = Date.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const fitsDeadline = (delayMs: number) => Date.now() + delayMs < deadline;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      const safeUrl = redactUrl(url);
      this.logLine(`> ${method} ${safeUrl}${attempt > 0 ? ` (retry ${attempt})` : ""}`);

      let res: Response;
      diagnosticsChannel.subscribe(UNDICI_HEADERS_SENT, onHeadersSent);
      try {
        res = await transport(url, {
          ...init,
          redirect: "manual",
          signal,
        });
      } catch (err) {
        if (
          canRetry &&
          !signal.aborted &&
          isRetryableNetworkError(err) &&
          attempt < totalAttempts - 1
        ) {
          const delayMs = this.retryDelayMs(attempt);
          if (fitsDeadline(delayMs)) {
            await sleep(delayMs);
            continue;
          }
        }
        throw networkError(err, url, write, sent);
      } finally {
        diagnosticsChannel.unsubscribe(UNDICI_HEADERS_SENT, onHeadersSent);
      }

      this.logLine(`< ${res.status} ${res.statusText}`);

      // Refuse to follow redirects automatically (prevents leaking credentials/passwords cross-origin).
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get("location");
        let targetHint = "another location";
        if (loc) {
          try {
            const targetUrl = new URL(loc, url);
            // Redact public share tokens & query secrets in redirect target too.
            const safeTarget = new URL(redactUrl(targetUrl.toString()));
            targetHint = `${safeTarget.origin}${safeTarget.pathname}`;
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

      this.lastSetCookie = extractCookies(res.headers);

      if (!res.ok) {
        if (canRetry && RETRYABLE_STATUSES.has(res.status) && attempt < totalAttempts - 1) {
          const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
          const delayMs = this.retryDelayMs(attempt, retryAfterMs);
          if (fitsDeadline(delayMs)) {
            await res.body?.cancel().catch(() => undefined);
            await sleep(delayMs);
            continue;
          }
        }

        const { text, truncated } = await readLimitedText(res, MAX_ERROR_READ_BYTES);
        let details: unknown;
        const fallback = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
        let message = fallback;
        if (!truncated) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            const errMsg = parsed.error ?? parsed.message;
            if (typeof errMsg === "string" && errMsg.trim()) {
              // Cap server error message length too.
              message = capString(errMsg.trim());
            }
            const extraKeys = Object.keys(parsed).filter(
              (k) => k !== "error" && k !== "message" && k !== "ok",
            );
            if (extraKeys.length > 0 || typeof errMsg !== "string") {
              const detailsSource =
                typeof errMsg === "string" && extraKeys.length > 0
                  ? Object.fromEntries(extraKeys.map((k) => [k, parsed[k]]))
                  : parsed;
              details = capDetails(detailsSource);
            }
          } catch {
            if (text) details = capDetails(text);
          }
        } else if (text) {
          details = capDetails(text);
        }
        const unknownOutcome =
          message === fallback ? UNKNOWN_OUTCOME_STATUSES : GATEWAY_TIMEOUT_STATUSES;
        if (write && unknownOutcome.has(res.status)) {
          message = withRetryWarning(message);
        }
        throw new CliError(message, statusToExitCode(res.status), { status: res.status, details });
      }
      if (write) this.changeMade = true;
      return res;
    }

    throw new CliError(`Request failed reaching ${redactUrl(url)}`, ExitCode.NETWORK);
  }

  private async readJsonResponse<T>(
    res: Response,
    url: string,
    method: HttpMethod,
    opts?: Pick<RequestOpts, "readOnly" | "allowText">,
  ): Promise<T> {
    const write = isWrite(method, opts);
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw networkError(err, url, write);
    }
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      if (opts?.allowText) return { text } as T;
      const message = `The answer from ${redactUrl(url)} is not valid JSON. Is this a BosBooks server?`;
      throw new CliError(write ? withRetryWarning(message) : message);
    }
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
      this.resolveTimeoutMs(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      { readOnly: opts?.readOnly },
    );
    return this.readJsonResponse<T>(res, url, method, opts);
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

    const res = await this.execute(
      url,
      {
        method,
        headers,
        body: hasBody ? JSON.stringify(opts.body) : undefined,
      },
      this.resolveTimeoutMs(opts?.timeoutMs ?? LONG_OPERATION_TIMEOUT_MS),
      { readOnly: opts?.readOnly },
    );

    const contentType = res.headers.get("content-type") ?? undefined;
    if (!opts?.allowHtml && /^\s*text\/html/i.test(contentType ?? "")) {
      await res.body?.cancel().catch(() => undefined);
      const message = `The answer from ${redactUrl(url)} is a web page, not a file. Is this a BosBooks server?`;
      throw new CliError(isWrite(method, opts) ? withRetryWarning(message) : message);
    }
    const filename = parseFilename(res.headers.get("content-disposition"));

    if (res.body) {
      return {
        stream: res.body,
        contentType,
        filename,
        sourceUrl: redactUrl(url),
      };
    }

    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw networkError(err, url, isWrite(method, opts));
    }
    return {
      bytes: buf,
      contentType,
      filename,
      sourceUrl: redactUrl(url),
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
      readOnly?: boolean;
    },
  ): Promise<T> {
    const method = opts?.method ?? "POST";
    const url = this.buildUrl(endpointPath, opts?.query);
    const filename = path.basename(filePath);

    if (this.dryRun) {
      const headers = this.buildHeaders(method, undefined);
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

    const file = await openUploadFile(filePath);
    try {
      const { contentType, contentLength, stream } = buildMultipartUpload(
        file,
        opts?.fieldName ?? "file",
        filename,
        opts?.extraFields,
      );
      const headers = this.buildHeaders(
        method,
        { headers: { "Content-Length": String(contentLength) } },
        contentType,
      );
      const init: RequestInit & { duplex: "half" } = {
        method,
        headers,
        body: stream,
        duplex: "half",
      };
      const res = await this.execute(
        url,
        init,
        this.resolveTimeoutMs(opts?.timeoutMs ?? LONG_OPERATION_TIMEOUT_MS),
        { streamingBody: true, readOnly: opts?.readOnly },
      );
      return await this.readJsonResponse<T>(res, url, method, opts);
    } finally {
      file.close();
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

    const file = await openUploadFile(filePath);
    try {
      headers["Content-Length"] = String(file.size);
      const init: RequestInit & { duplex: "half" } = {
        method,
        headers,
        body: Readable.toWeb(Readable.from(file.read())) as ReadableStream<Uint8Array>,
        duplex: "half",
      };
      const res = await this.execute(
        url,
        init,
        this.resolveTimeoutMs(opts?.timeoutMs ?? LONG_OPERATION_TIMEOUT_MS),
        { streamingBody: true },
      );
      return await this.readJsonResponse<T>(res, url, method);
    } finally {
      file.close();
    }
  }
}
