import { CliError, ExitCode } from "./types";

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "grant",
  "code",
  "secret",
  "password",
  "key",
  "sig",
  "signature",
  "session_token",
  "access_token",
  "refresh_token",
  "reset_token",
  "magic_token",
  "verify_token",
  "api_key",
  "apikey",
]);

/** Matches secret body keys by suffix (mirroring server `isSecretKey`), excluding `*Set` booleans. */
const SECRET_KEY_SUFFIX_RE =
  /(pass|password|passphrase|secret|secretkey|accesskey|apikey|token|accessurl|privatekey|webhooksecret|setupcode|cookie|authorization)$/i;

const SECRET_KEYS = new Set(["grant", "code", "auth"]);

/** Reject prototype-polluting or empty profile names. */
export function validateProfileName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || UNSAFE_OBJECT_KEYS.has(trimmed)) {
    throw new CliError(`Invalid profile name "${name}"`, ExitCode.USAGE);
  }
  return trimmed;
}

/** Check whether a hostname refers to the local loopback interface. */
export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  if (lower.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  return false;
}

/**
 * Validate a BosBooks server URL:
 * - Only `https:` and `http:` are allowed (rejects `file:`, `data:`, `javascript:`, etc.).
 * - URL userinfo (`user:pass@host`) is rejected without echoing the credentials.
 * - Cleartext `http:` is restricted to loopback hosts unless `allowInsecureHttp` is explicitly enabled.
 */
export function validateServerUrl(rawUrl: string, opts?: { allowInsecureHttp?: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CliError("Invalid BosBooks server URL. Expected an https:// URL.", ExitCode.USAGE);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CliError(
      `Unsupported URL scheme "${parsed.protocol}". Only https:// (or http:// on localhost) is allowed.`,
      ExitCode.USAGE,
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError(
      "Server URL must not contain embedded credentials (user:pass@host). Use --token, BOSBOOKS_TOKEN, or `bosbooks auth login`.",
      ExitCode.USAGE,
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !opts?.allowInsecureHttp) {
    throw new CliError(
      `Refusing to send requests over cleartext http:// to non-loopback host "${parsed.hostname}". Use https:// or pass --allow-insecure-http (or BOSBOOKS_ALLOW_INSECURE_HTTP=1) for trusted private networks.`,
      ExitCode.USAGE,
    );
  }
  return parsed;
}

/** Return the normalized origin of a URL string, or null if missing/invalid. */
export function urlOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Encode a single URL path segment safely, blocking dot-segments (`.` / `..`) and separators
 * that could traverse into a different API endpoint after URL normalization.
 */
export function encodePathSegment(segment: string, label = "parameter"): string {
  const trimmed = segment.trim();
  if (!trimmed) {
    throw new CliError(`Missing required ${label}`, ExitCode.USAGE);
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    // Keep raw segment if not valid percent-encoding.
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    decoded === "." ||
    decoded === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    throw new CliError(
      `Invalid ${label} "${sanitizeTerminalText(trimmed)}": path traversal segments are not allowed`,
      ExitCode.USAGE,
    );
  }
  return encodeURIComponent(trimmed);
}

/**
 * Encode a multi-segment storage object key (such as for `admin seed-r2`), validating every segment
 * against dot-segment traversal.
 */
export function encodePathKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("\\")) {
    throw new CliError(
      `Invalid object key "${sanitizeTerminalText(key)}": must be a relative slash-separated key without traversal segments`,
      ExitCode.USAGE,
    );
  }
  const parts = trimmed.split("/");
  if (parts.some((p) => !p)) {
    throw new CliError(
      `Invalid object key "${sanitizeTerminalText(key)}": empty path segments are not allowed`,
      ExitCode.USAGE,
    );
  }
  return parts.map((p) => encodePathSegment(p, "key segment")).join("/");
}

const MAX_FILENAME_BYTES = 255;

function truncateFilename(name: string): string {
  if (Buffer.byteLength(name) <= MAX_FILENAME_BYTES) return name;
  const ext = /\.[^.\s]{1,16}$/u.exec(name)?.[0] ?? "";
  let room = MAX_FILENAME_BYTES - Buffer.byteLength(ext);
  let stem = "";
  for (const { segment } of new Intl.Segmenter().segment(name.slice(0, name.length - ext.length))) {
    room -= Buffer.byteLength(segment);
    if (room < 0) break;
    stem += segment;
  }
  return `${stem.trimEnd() || "output"}${ext}`;
}

/**
 * Sanitize a server-supplied download filename (from `Content-Disposition`) so it can never
 * escape the current directory, create a dotfile (even via interleaved spaces/dots like
 * `" . .zshenv"`), spoof extensions via bidi overrides, or contain control characters.
 */
export function sanitizeDownloadFilename(raw: string | undefined): string {
  if (!raw) return "output.bin";
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  let base = (parts[parts.length - 1] ?? "").normalize("NFC");
  // Strip C0, DEL, C1 controls, invisible formatting chars, and Unicode bidi characters.
  base = base.replaceAll(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
    "",
  );
  // Strip all leading dots, joiners and whitespace together in one loop-free pass so `. .zshenv` cannot survive.
  base = base.replace(/^(?:[.\s]|\u200c|\u200d)+/, "").replace(/(?:\s|\u200c|\u200d)+$/, "");
  if (!base || base === "." || base === "..") return "output.bin";
  return truncateFilename(base);
}

/**
 * Strip terminal escape sequences (CSI, OSC, ESC), non-printable C0/DEL/C1 control characters and
 * bidi embeddings, overrides and isolates from untrusted server data before writing to human-readable tables or TTY output.
 */
export function sanitizeTerminalText(str: string): string {
  return (
    str
      // OSC sequences: ESC ] ... BEL or ESC \
      .replaceAll(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      // CSI sequences: ESC [ ... final byte
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      // Other 2-byte ESC sequences
      .replaceAll(/\u001b[@-Z\\-_]/g, "")
      // Remaining C0 (except tab/LF which callers may normalize), DEL, and C1 controls
      .replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
      .replaceAll(/[\u202a-\u202e\u2066-\u2069]/g, "")
  );
}

/** Escape DEL, C1 control characters and bidi controls inside JSON text destined for a TTY. */
export function escapeControlCharsForTtyJson(jsonText: string): string {
  return jsonText.replaceAll(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, (ch) => {
    const hex = ch.codePointAt(0)!.toString(16).padStart(4, "0");
    return `\\u${hex}`;
  });
}

export function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function shellQuote(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

export function withRetryWarning(message: string): string {
  const sentence = /[.?!]$/.test(message) ? message : `${message}.`;
  return `${sentence} The change may have been made. Check before you retry.`;
}

/** Pre-validate header values against control characters so errors never echo secret tokens or cookies. */
export function validateHeaderValue(value: string, label: string): void {
  if (hasControlChars(value)) {
    throw new CliError(`Invalid ${label}: must not contain control characters`, ExitCode.USAGE);
  }
  if (/[^\u0000-\u00ff]/.test(value)) {
    throw new CliError(`Invalid ${label}: must contain only Latin-1 characters`, ExitCode.USAGE);
  }
}

/**
 * Format a JSON parse error without leaking quoted secret tokens/passwords from the input.
 */
export function formatSafeJsonParseError(err: unknown, source: string): string {
  const raw = err instanceof Error ? err.message : "";
  const posMatch = /\b(?:at position|position)\s+(\d+)/i.exec(raw);
  const lineColMatch = /\((line\s+\d+\s+column\s+\d+)\)/i.exec(raw);
  const loc = lineColMatch?.[1] ?? (posMatch ? `at position ${posMatch[1]}` : "");
  return loc ? `Invalid JSON in ${source} (${loc})` : `Invalid JSON in ${source}`;
}

/** Redact userinfo, public share tokens in URLs, and sensitive query parameters before printing/logging. */
export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("non-http scheme");
    }
    if (parsed.username || parsed.password) {
      parsed.username = "REDACTED";
      parsed.password = "REDACTED";
    }
    // Redact public document share tokens anywhere in path (works with base prefixes too).
    parsed.pathname = parsed.pathname.replace(
      /(\/api\/public\/(?:invoices|estimates|agreements)\/)([^/]+)/i,
      "$1[REDACTED]",
    );
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    // Safe fallback for malformed/non-http URLs: strip query and redact everything before the last `@`.
    const noQuery = rawUrl.split("?", 1)[0] ?? rawUrl;
    const lastAt = noQuery.lastIndexOf("@");
    if (lastAt !== -1) {
      const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)/.exec(noQuery);
      const prefix = schemeMatch ? schemeMatch[1]! : "";
      return `${prefix}[REDACTED]${noQuery.slice(lastAt)}`;
    }
    return noQuery.replace(
      /(\/api\/public\/(?:invoices|estimates|agreements)\/)([^/]+)/i,
      "$1[REDACTED]",
    );
  }
}

/** Redact Authorization, Cookie, and other secret HTTP headers. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

function isSensitiveBodyKey(key: string): boolean {
  if (/Set$/i.test(key)) return false;
  const normalized = key.toLowerCase().replaceAll(/[_-]/g, "");
  return SECRET_KEYS.has(normalized) || SECRET_KEY_SUFFIX_RE.test(normalized);
}

/** Recursively redact sensitive body fields (passwords, tokens, API/webhook secrets, SimpleFIN URLs). */
export function redactBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactBody);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveBodyKey(k)) {
        out[k] = v === null || v === undefined ? v : "[REDACTED]";
      } else {
        out[k] = redactBody(v);
      }
    }
    return out;
  }
  return value;
}

export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Validate a positive integer millisecond timeout within Node's 32-bit timer limit. */
export function parseTimeoutMs(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      `Invalid ${label} "${raw}". Expected a whole number of milliseconds between 1 and ${MAX_TIMEOUT_MS}.`,
      ExitCode.USAGE,
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_TIMEOUT_MS) {
    throw new CliError(
      `Invalid ${label} "${raw}". Expected a whole number of milliseconds between 1 and ${MAX_TIMEOUT_MS}.`,
      ExitCode.USAGE,
    );
  }
  return n;
}
