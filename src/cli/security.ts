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
  "access_token",
  "refresh_token",
  "reset_token",
  "magic_token",
  "verify_token",
  "api_key",
  "apikey",
]);

const SENSITIVE_BODY_KEYS = new Set([
  "password",
  "currentpassword",
  "newpassword",
  "token",
  "accesstoken",
  "refreshtoken",
  "resettoken",
  "magictoken",
  "verifytoken",
  "accessurl",
  "setuptoken",
  "secret",
  "secretaccesskey",
  "apikey",
  "smtppass",
  "passphrase",
  "privatekey",
  "clientsecret",
  "cookie",
  "authorization",
  "webhooksecret",
]);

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
  // IPv4 loopback range 127.0.0.0/8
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

/**
 * Sanitize a server-supplied download filename (from `Content-Disposition`) so it can never
 * escape the current directory, start with a dot, or contain terminal/path control characters.
 */
export function sanitizeDownloadFilename(raw: string | undefined): string {
  if (!raw) return "output.bin";
  // Split on both POSIX and Windows separators and take only the final basename component.
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  let base = parts[parts.length - 1] ?? "";
  // Strip C0, DEL, C1 control characters and NUL bytes.
  base = base.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, "");
  // Strip leading dots so dotfiles (.bashrc, ..) can never be created.
  base = base.replace(/^\.+/, "").trim();
  if (!base || base === "." || base === "..") return "output.bin";
  return base;
}

/**
 * Strip terminal escape sequences (CSI, OSC, ESC) and non-printable C0/DEL/C1 control characters
 * from untrusted server data before writing to human-readable tables or TTY output.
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
  );
}

/** Pre-validate header values against CR/LF/NUL so errors never echo secret tokens or cookies. */
export function validateHeaderValue(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new CliError(
      `Invalid ${label}: must not contain CR, LF, or NUL control characters`,
      ExitCode.USAGE,
    );
  }
}

/** Redact userinfo and sensitive query parameter values in a URL before printing or logging. */
export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "REDACTED";
      parsed.password = "REDACTED";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/\/\/[^/@\s]+@/, "//[REDACTED]@");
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

/** Recursively redact sensitive body fields (passwords, tokens, SimpleFIN URLs, secrets) in dry-run output. */
export function redactBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactBody);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalized = k.toLowerCase().replaceAll(/[_-]/g, "");
      if (SENSITIVE_BODY_KEYS.has(normalized)) {
        out[k] = v === null || v === undefined ? v : "[REDACTED]";
      } else {
        out[k] = redactBody(v);
      }
    }
    return out;
  }
  return value;
}
