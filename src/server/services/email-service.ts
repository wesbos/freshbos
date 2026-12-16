import { desc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, estimates, invoices, sentEmails } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { readSettings } from "../settings-store";
import {
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
} from "./pdf-service";

export type SendEmailInput = {
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  toEmail?: string | string[] | null;
  to?: string | string[] | null;
  email?: string | string[] | null;
  ccEmail?: string | string[] | null;
  cc?: string | string[] | null;
  subject?: string | null;
  body?: string | null;
  bodyHtml?: string | null;
  bodyText?: string | null;
  message?: string | null;
  attachPdf?: boolean;
  /** Client statements: the period to cover (YYYY-MM-DD). */
  periodStart?: string | null;
  periodEnd?: string | null;
};

export type ListSentEmailsFilter = {
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  q?: string | null;
};

export type EmailProvider = "smtp" | "resend" | "postmark" | "nightmail";

export type SmtpConfig = {
  host: string | null;
  port: number;
  /** Implicit TLS (usually port 465). Otherwise STARTTLS is required. */
  secure: boolean;
  user: string | null;
  pass: string | null;
  /** Bare sender address, e.g. billing@example.com. */
  from: string | null;
  /** Display name for the From header (the business name). */
  fromName: string;
  /** Allow plaintext SMTP (no TLS). Only for local test servers. */
  allowInsecure: boolean;
};

/** Which transport delivers mail, and its settings. */
export type EmailTransportConfig = SmtpConfig & {
  provider: EmailProvider;
  /** API key / server token for HTTP providers (Resend, Postmark, Nightmail). */
  apiKey: string | null;
};

export type OutgoingEmail = {
  from: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
};

/**
 * Delivers one message. SMTP works on Node; the HTTP providers (Resend, Postmark, Nightmail) work on both Node
 * and Cloudflare Workers, where raw TCP sockets may be unavailable.
 */
export interface EmailTransport {
  readonly provider: EmailProvider;
  /** Short description for the sent-email log, never containing secrets. */
  readonly label: string;
  send(message: OutgoingEmail): Promise<{ response: string }>;
}

type PdfAttachment = {
  filename: string;
  buffer: Buffer;
};

export const EMAIL_NOT_CONFIGURED_MESSAGE = "Email is not configured. Set up SMTP in Settings → Email.";

/** Thrown when SMTP is not configured. Routes map it to HTTP 503. */
export class EmailNotConfiguredError extends Error {
  readonly status = 503;
  constructor() {
    super(EMAIL_NOT_CONFIGURED_MESSAGE);
    this.name = "EmailNotConfiguredError";
  }
}

/** Thrown for invalid input (no or bad recipient). Routes map it to HTTP 400. */
export class EmailValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "EmailValidationError";
  }
}

/** Thrown when the SMTP server rejected or could not take the message. Routes map it to HTTP 502. */
export class EmailDeliveryError extends Error {
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

function str(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const joined = value
      .map((v) => String(v ?? "").trim())
      .filter(Boolean)
      .join(", ");
    return joined.length > 0 ? joined : null;
  }
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ADDRESS_RE = /^[^\s@<>"',;\\()\[\]:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** Extracts the bare address from `Name <a@b.c>` or `a@b.c`. Returns null when invalid. */
export function parseAddress(input: string): string | null {
  const trimmed = input.replace(/[\r\n]/g, "").trim();
  const angle = trimmed.match(/<([^<>]+)>\s*$/);
  const addr = (angle ? angle[1] : trimmed).trim();
  return ADDRESS_RE.test(addr) && addr.length <= 254 ? addr : null;
}

/** Splits a comma/semicolon separated list into validated bare addresses. Throws on any invalid entry. */
export function parseAddressList(input: string | null): string[] {
  if (!input) return [];
  const parts = input
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const addr = parseAddress(part);
    if (!addr) throw new EmailValidationError(`Invalid email address: ${part.replace(/[\r\n]/g, "").slice(0, 100)}`);
    if (!out.includes(addr)) out.push(addr);
  }
  if (out.length > 50) throw new EmailValidationError("Too many recipients");
  return out;
}

function envFlag(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

let envOverrides: Record<string, string | undefined> | null = null;
let runtimeName: "node" | "worker" = "worker";

/**
 * A TCP socket in the shape of Cloudflare's `connect()` from `cloudflare:sockets`. The Worker passes
 * the real one through `configureSmtpConnector()`; tests can pass a fake.
 */
export type SmtpSocket = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
  startTls(options?: { expectedServerHostname?: string }): SmtpSocket;
};
export type SmtpConnector = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "off" | "starttls"; allowHalfOpen: boolean },
) => SmtpSocket;

let smtpConnector: SmtpConnector | null = null;

/** Sets how SMTP opens TCP connections (the Worker passes `connect` from `cloudflare:sockets`). */
export function configureSmtpConnector(connector: SmtpConnector | null): void {
  smtpConnector = connector;
}

/**
 * Passes the runtime's env vars/secrets (SMTP_*, EMAIL_PROVIDER, EMAIL_API_KEY, ...). The Worker has
 * no process environment: all configuration comes from its bindings.
 */
export function configureEmailRuntime(opts: { runtime: "node" | "worker"; env?: Record<string, unknown> }) {
  runtimeName = opts.runtime;
  if (!opts.env) {
    envOverrides = null;
    return;
  }
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(opts.env)) if (typeof v === "string") out[k] = v;
  envOverrides = out;
}

function readEnv(name: string): string | undefined {
  const value = envOverrides?.[name];
  return value !== undefined && value !== "" ? value : undefined;
}

function normalizeProvider(value: string | null): EmailProvider | null {
  const v = (value ?? "").trim().toLowerCase();
  return v === "smtp" || v === "resend" || v === "postmark" || v === "nightmail" ? v : null;
}

/** SMTP config from env (SMTP_*) first, then Settings → Email. Sender defaults to the business email. */
export function resolveSmtpConfig(db: DatabaseClient): SmtpConfig {
  const settings = readSettings(db) as Record<string, any>;
  const emails = isRecord(settings.emails) ? settings.emails : {};
  const business = isRecord(settings.business) ? settings.business : {};

  const host = str(readEnv("SMTP_HOST")) ?? str(emails.smtpHost);
  const port = Number(readEnv("SMTP_PORT") ?? emails.smtpPort ?? 587) || 587;
  const secureEnv = readEnv("SMTP_SECURE");
  const secure = secureEnv !== undefined ? envFlag(secureEnv) : Boolean(emails.smtpSecure) || port === 465;
  const user = str(readEnv("SMTP_USER")) ?? str(emails.smtpUser);
  const pass = str(readEnv("SMTP_PASS")) ?? str(emails.smtpPass);
  const fromRaw = str(readEnv("EMAIL_FROM")) ?? str(readEnv("SMTP_FROM")) ?? str(emails.smtpFrom) ?? str(business.email);
  const from = fromRaw ? parseAddress(fromRaw) : null;
  const fromName = str(business.name) ?? APP_NAME;
  const allowInsecure = envFlag(readEnv("SMTP_ALLOW_INSECURE")) || (host !== null && /^(localhost|127\.0\.0\.1|::1)$/i.test(host));

  return { host, port, secure, user, pass, from, fromName, allowInsecure };
}

/**
 * Full transport config. The provider comes from EMAIL_PROVIDER (env) or Settings → Email
 * (`provider`); it defaults to SMTP. HTTP providers take their key from EMAIL_API_KEY (or
 * RESEND_API_KEY / POSTMARK_SERVER_TOKEN) or the write-only `apiKey` setting. Nightmail uses EMAIL_API_KEY.
 */
export function resolveEmailTransportConfig(db: DatabaseClient): EmailTransportConfig {
  const smtp = resolveSmtpConfig(db);
  const settings = readSettings(db) as Record<string, any>;
  const emails = isRecord(settings.emails) ? settings.emails : {};
  const provider = normalizeProvider(str(readEnv("EMAIL_PROVIDER"))) ?? normalizeProvider(str(emails.provider)) ?? "smtp";
  let apiKey = str(readEnv("EMAIL_API_KEY"));
  if (!apiKey && provider === "resend") apiKey = str(readEnv("RESEND_API_KEY"));
  if (!apiKey && provider === "postmark") apiKey = str(readEnv("POSTMARK_SERVER_TOKEN"));
  if (!apiKey) apiKey = str(emails.apiKey);
  return { ...smtp, provider, apiKey };
}

export function isEmailConfigured(db: DatabaseClient): boolean {
  const cfg = resolveEmailTransportConfig(db);
  if (!cfg.from) return false;
  return cfg.provider === "smtp" ? Boolean(cfg.host) : Boolean(cfg.apiKey);
}

/** Builds the transport for a config. Returns null when the config is incomplete. */
export function createEmailTransport(cfg: EmailTransportConfig): EmailTransport | null {
  if (!cfg.from) return null;
  if (cfg.provider === "resend") return cfg.apiKey ? createResendTransport(cfg.apiKey) : null;
  if (cfg.provider === "postmark") return cfg.apiKey ? createPostmarkTransport(cfg.apiKey) : null;
  if (cfg.provider === "nightmail") return cfg.apiKey ? createNightmailTransport(cfg.apiKey) : null;
  if (!cfg.host) return null;
  return {
    provider: "smtp",
    label: `SMTP (${cfg.host}:${cfg.port})`,
    async send(message) {
      try {
        const result = await deliverViaSmtp({ config: cfg, ...message });
        return { response: result.smtpResponse };
      } catch (err) {
        if (runtimeName === "worker") {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`${msg} (if your SMTP server can't be reached from Cloudflare, set EMAIL_PROVIDER=resend, postmark or nightmail with EMAIL_API_KEY)`);
        }
        throw err;
      }
    },
  };
}

function formatFromHeader(name: string, address: string): string {
  return `${formatDisplayName(name)} <${address}>`;
}

async function readProviderError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const nested = isRecord(json.error) ? json.error.message : json.error; // Nightmail: { error: { code, message } }
    const msg = json.message ?? json.Message ?? nested ?? json.name;
    if (typeof msg === "string" && msg) return msg.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300) || res.statusText;
}

function createResendTransport(apiKey: string): EmailTransport {
  return {
    provider: "resend",
    label: "Resend API",
    async send(m) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: formatFromHeader(m.fromName, m.from),
          to: m.to,
          ...(m.cc.length ? { cc: m.cc } : {}),
          subject: sanitizeHeaderValue(m.subject),
          text: m.body,
          ...(m.pdfAttachment
            ? { attachments: [{ filename: safeAttachmentName(m.pdfAttachment.filename), content: m.pdfAttachment.buffer.toString("base64") }] }
            : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`Resend rejected the message (${res.status}): ${await readProviderError(res)}`);
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return { response: `Resend id ${json.id ?? "unknown"}` };
    },
  };
}

function createPostmarkTransport(serverToken: string): EmailTransport {
  return {
    provider: "postmark",
    label: "Postmark API",
    async send(m) {
      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: { "X-Postmark-Server-Token": serverToken, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          From: formatFromHeader(m.fromName, m.from),
          To: m.to.join(", "),
          ...(m.cc.length ? { Cc: m.cc.join(", ") } : {}),
          Subject: sanitizeHeaderValue(m.subject),
          TextBody: m.body,
          MessageStream: "outbound",
          ...(m.pdfAttachment
            ? {
                Attachments: [
                  {
                    Name: safeAttachmentName(m.pdfAttachment.filename),
                    Content: m.pdfAttachment.buffer.toString("base64"),
                    ContentType: "application/pdf",
                  },
                ],
              }
            : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      const json = (await res.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string; MessageID?: string };
      if (!res.ok || (json.ErrorCode && json.ErrorCode !== 0)) {
        throw new Error(`Postmark rejected the message (${res.status}): ${String(json.Message ?? res.statusText).slice(0, 300)}`);
      }
      return { response: `Postmark id ${json.MessageID ?? "unknown"}` };
    },
  };
}

function createNightmailTransport(apiKey: string): EmailTransport {
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  return {
    provider: "nightmail",
    label: "Nightmail API",
    async send(m) {
      // Nightmail takes attachments as IDs of files uploaded first.
      const attachments: string[] = [];
      if (m.pdfAttachment) {
        const res = await fetch("https://nightmail.dev/v1/attachments", {
          method: "POST",
          headers,
          body: JSON.stringify({
            filename: safeAttachmentName(m.pdfAttachment.filename),
            contentType: "application/pdf",
            content: m.pdfAttachment.buffer.toString("base64"),
          }),
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`Nightmail rejected the attachment (${res.status}): ${await readProviderError(res)}`);
        const json = (await res.json().catch(() => ({}))) as { id?: string };
        if (!json.id) throw new Error("Nightmail accepted the attachment but returned no id");
        attachments.push(json.id);
      }
      const subject = sanitizeHeaderValue(m.subject);
      const res = await fetch("https://nightmail.dev/v1/emails/send", {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: formatFromHeader(m.fromName, m.from),
          to: m.to,
          ...(m.cc.length ? { cc: m.cc } : {}),
          kind: "transactional",
          subject,
          text: m.body || subject, // Nightmail requires text or html, even when a PDF is attached
          ...(attachments.length ? { attachments } : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`Nightmail rejected the message (${res.status}): ${await readProviderError(res)}`);
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return { response: `Nightmail id ${json.id ?? "unknown"}` };
    },
  };
}

export function listSentEmails(db: DatabaseClient, filters?: ListSentEmailsFilter) {
  const rows = db.select().from(sentEmails).orderBy(desc(sentEmails.sentAt), desc(sentEmails.id)).all();

  return rows.filter((row) => {
    if (filters?.clientSourceId && row.clientSourceId !== filters.clientSourceId) return false;
    if (filters?.entityType && row.entityType !== filters.entityType) return false;
    if (filters?.entitySourceId && row.entitySourceId !== filters.entitySourceId) return false;
    if (filters?.q) {
      const needle = filters.q.toLowerCase();
      const hay = [
        row.toEmail,
        row.ccEmail,
        row.subject,
        row.body,
        row.entityType,
        row.entitySourceId,
        row.clientSourceId,
        row.status,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

function generatePdfAttachment(
  db: DatabaseClient,
  entityType: string,
  entitySourceId: string | null,
  clientSourceId: string | null,
  period: { start?: string; end?: string } = {},
): PdfAttachment | null {
  if (entityType === "invoice" && entitySourceId) {
    const buffer = generateInvoicePdfBuffer(db, entitySourceId);
    const inv = db.select().from(invoices).where(eq(invoices.sourceId, entitySourceId)).get();
    return buffer ? { buffer, filename: `Invoice-${inv?.invoiceNumber || entitySourceId}.pdf` } : null;
  }
  if (entityType === "estimate" && entitySourceId) {
    const buffer = generateEstimatePdfBuffer(db, entitySourceId);
    const est = db.select().from(estimates).where(eq(estimates.sourceId, entitySourceId)).get();
    return buffer ? { buffer, filename: `Estimate-${est?.estimateNumber || entitySourceId}.pdf` } : null;
  }
  if ((entityType === "statement" || entityType === "client_statement") && (entitySourceId || clientSourceId)) {
    const targetClientId = clientSourceId || entitySourceId!;
    const buffer = generateClientStatementPdfBuffer(db, targetClientId, period);
    const suffix = period.end ? `-${period.end}` : "";
    return buffer ? { buffer, filename: `Statement${suffix}.pdf` } : null;
  }
  return null;
}

function attachmentUrlFor(entityType: string, entitySourceId: string | null, clientSourceId: string | null): string | null {
  if (entityType === "invoice" && entitySourceId) return `/api/invoices/${encodeURIComponent(entitySourceId)}/pdf?format=pdf`;
  if (entityType === "estimate" && entitySourceId) return `/api/estimates/${encodeURIComponent(entitySourceId)}/pdf?format=pdf`;
  const clientId = clientSourceId || entitySourceId;
  if ((entityType === "statement" || entityType === "client_statement") && clientId) {
    return `/api/clients/${encodeURIComponent(clientId)}/statement?format=pdf`;
  }
  return null;
}

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, key: string) => (key in vars ? vars[key] : match));
}

/**
 * Sends an email through the configured SMTP server and records it in `sent_emails`.
 * - Not configured: throws EmailNotConfiguredError (nothing is recorded).
 * - No/invalid recipient: throws EmailValidationError.
 * - SMTP failure: records the attempt with status "failed" and throws EmailDeliveryError.
 */
export async function sendEmail(db: DatabaseClient, input: SendEmailInput) {
  const settings = readSettings(db) as Record<string, any>;
  const emailsCfg = isRecord(settings.emails) ? settings.emails : {};
  const businessName = str(settings.business?.name) ?? "";
  const entityType = str(input.entityType) ?? "general";
  const entitySourceId = str(input.entitySourceId);
  let clientSourceId = str(input.clientSourceId);

  let resolvedTo = str(input.toEmail ?? input.to ?? input.email);
  let resolvedSubject = str(input.subject);
  let resolvedBody = str(input.body ?? input.message ?? input.bodyText ?? input.bodyHtml);

  const fromPart = businessName ? ` from ${businessName}` : "";

  if ((entityType === "invoice" || entityType === "estimate") && entitySourceId) {
    const doc =
      entityType === "invoice"
        ? db.select().from(invoices).where(eq(invoices.sourceId, entitySourceId)).get()
        : db.select().from(estimates).where(eq(estimates.sourceId, entitySourceId)).get();
    if (doc) {
      if (!clientSourceId) clientSourceId = doc.clientSourceId;
      const client = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const clientName =
        client?.organization || [client?.firstName, client?.lastName].filter(Boolean).join(" ") || doc.organization || "";
      const number =
        entityType === "invoice"
          ? ((doc as typeof invoices.$inferSelect).invoiceNumber ?? doc.sourceId)
          : ((doc as typeof estimates.$inferSelect).estimateNumber ?? doc.sourceId);
      const vars = {
        invoice_number: number,
        estimate_number: number,
        client_name: clientName,
        client_first_name: client?.firstName || clientName,
        business_name: businessName,
        company_name: businessName,
      };
      if (!resolvedTo) resolvedTo = str(client?.email);
      const label = entityType === "invoice" ? "Invoice" : "Estimate";
      if (!resolvedSubject) {
        const template =
          (entityType === "invoice"
            ? str(emailsCfg.defaultSubject)
            : (str(emailsCfg.defaultEstimateSubject) ?? str(emailsCfg.estimateSubject))) ?? `${label} ${number}${fromPart}`;
        resolvedSubject = template;
      }
      if (!resolvedBody) {
        const template =
          (entityType === "invoice" ? str(emailsCfg.defaultMessage) : str(emailsCfg.estimateMessage)) ??
          `${clientName ? `Hi ${clientName},` : "Hello,"}\n\nPlease find attached ${label.toLowerCase()} ${number}${fromPart}.`;
        resolvedBody = template;
      }
      // Variables from Settings → Email templates are filled in whether the text is the saved default or was edited.
      resolvedSubject = fillTemplate(resolvedSubject, vars);
      resolvedBody = fillTemplate(resolvedBody, vars);
    }
  } else if (clientSourceId && !resolvedTo) {
    const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    if (client?.email) resolvedTo = client.email;
  }

  const toList = parseAddressList(resolvedTo);
  if (toList.length === 0) throw new EmailValidationError("No recipient email address. Add an email to the client or enter one.");
  const ccList = parseAddressList(str(input.ccEmail ?? input.cc));
  const subject = sanitizeHeaderValue(resolvedSubject ?? (businessName ? `Message from ${businessName}` : `Message from ${APP_NAME}`)).slice(0, 300);
  const body = resolvedBody ?? "";

  const transportConfig = resolveEmailTransportConfig(db);
  const transport = createEmailTransport(transportConfig);
  if (!transport || !transportConfig.from) throw new EmailNotConfiguredError();

  const shouldAttachPdf =
    input.attachPdf !== undefined
      ? Boolean(input.attachPdf)
      : ["invoice", "estimate", "statement", "client_statement"].includes(entityType);
  const pdfAttachment = shouldAttachPdf
    ? generatePdfAttachment(db, entityType, entitySourceId, clientSourceId, {
        start: str(input.periodStart) ?? undefined,
        end: str(input.periodEnd) ?? undefined,
      })
    : null;
  // An explicitly requested PDF that can't be built must not be silently dropped.
  if (input.attachPdf === true && !pdfAttachment) {
    throw new EmailValidationError(`Couldn't create the PDF attachment for this ${entityType.replace(/_/g, " ")}. Nothing was sent.`);
  }

  const sentAt = new Date().toISOString();
  const sourceId = `email-${crypto.randomUUID()}`;
  let status: "sent" | "failed" = "sent";
  let deliveryDetail = `Delivered via ${transport.label}`;
  let smtpResponse: string | null = null;
  let errorMessage: string | null = null;

  try {
    const result = await transport.send({
      from: transportConfig.from,
      fromName: transportConfig.fromName,
      to: toList,
      cc: ccList,
      subject,
      body,
      pdfAttachment,
    });
    smtpResponse = result.response.slice(0, 500);
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
    deliveryDetail = `${transport.label} error: ${errorMessage}`;
  }

  const toEmail = toList.join(", ");
  const ccEmail = ccList.length ? ccList.join(", ") : null;
  const attachmentUrl = pdfAttachment ? attachmentUrlFor(entityType, entitySourceId, clientSourceId) : null;
  const rawJson = {
    id: sourceId,
    source_id: sourceId,
    client_source_id: clientSourceId,
    entity_type: entityType,
    entity_source_id: entitySourceId,
    from_email: transportConfig.from,
    provider: transport.provider,
    to_email: toEmail,
    cc_email: ccEmail,
    subject,
    attach_pdf: Boolean(pdfAttachment),
    attachment_filename: pdfAttachment?.filename ?? null,
    attachment_byte_length: pdfAttachment?.buffer.byteLength ?? null,
    attachment_url: attachmentUrl,
    status,
    sent_at: sentAt,
    delivery_detail: deliveryDetail,
    smtp_response: smtpResponse,
  };

  db.insert(sentEmails)
    .values({
      sourceId,
      clientSourceId,
      entityType,
      entitySourceId,
      toEmail,
      ccEmail,
      subject,
      body,
      status,
      sentAt,
      rawJson,
    })
    .run();

  if (status === "failed") throw new EmailDeliveryError(`Email could not be delivered: ${errorMessage}`);

  const savedRow = db.select().from(sentEmails).where(eq(sentEmails.sourceId, sourceId)).get()!;
  return {
    ...savedRow,
    previewUrl: null as string | null,
    deliveryDetail,
    attachmentFilename: pdfAttachment?.filename ?? null,
    attachmentUrl,
  };
}

/** Removes CR/LF and other control characters from a header value. */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeHeaderWord(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function formatDisplayName(name: string): string {
  const clean = sanitizeHeaderValue(name).slice(0, 120);
  if (!/^[\x20-\x7e]*$/.test(clean)) return encodeHeaderWord(clean);
  return `"${clean.replace(/["\\]/g, "")}"`;
}

function safeAttachmentName(filename: string): string {
  return sanitizeHeaderValue(filename).replace(/["\\/]/g, "_").slice(0, 150) || "document.pdf";
}

function wrapBase64(b64: string): string {
  return b64.replace(/(.{76})/g, "$1\r\n");
}

function domainOf(address: string): string {
  return address.split("@")[1]?.toLowerCase() || "localhost";
}

export function buildMimeMessage(opts: {
  from: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
}): string {
  const domain = domainOf(opts.from);
  const msgId = `<${crypto.randomUUID()}@${domain}>`;
  const headers = [
    `From: ${formatDisplayName(opts.fromName)} <${opts.from}>`,
    `To: ${opts.to.join(", ")}`,
    ...(opts.cc.length ? [`Cc: ${opts.cc.join(", ")}`] : []),
    `Subject: ${encodeHeaderWord(opts.subject)}`,
    `Message-ID: ${msgId}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ];
  const textPart = wrapBase64(Buffer.from(opts.body, "utf8").toString("base64"));
  if (!opts.pdfAttachment) {
    headers.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
    return `${headers.join("\r\n")}\r\n\r\n${textPart}`;
  }
  const boundary = `----=_Part_${crypto.randomUUID().replace(/-/g, "")}`;
  const safeFilename = safeAttachmentName(opts.pdfAttachment.filename);
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    textPart,
    `--${boundary}`,
    `Content-Type: application/pdf; name="${safeFilename}"`,
    `Content-Disposition: attachment; filename="${safeFilename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(opts.pdfAttachment.buffer.toString("base64")),
    `--${boundary}--`,
  ];
  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
}

/** Reads SMTP replies (possibly multi-line, e.g. `250-...` then `250 ...`) from a socket. */
class SmtpReader {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async read(): Promise<{ code: number; text: string }> {
    for (;;) {
      const lines = this.buffer.split(/\r?\n/);
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          this.buffer = lines.slice(i + 1).join("\n");
          return { code: Number(lines[i].slice(0, 3)), text };
        }
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("SMTP server closed the connection");
      this.buffer += this.decoder.decode(value, { stream: true });
      if (this.buffer.length > 64 * 1024) throw new Error("SMTP reply too long");
    }
  }

  release(): void {
    this.buffer = "";
    try {
      this.reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Minimal SMTP client over Cloudflare TCP sockets (`cloudflare:sockets`, no extra dependency).
 * TLS certificates are always verified by the runtime. Without implicit TLS (port 465) the server
 * must offer STARTTLS before any credentials are sent, unless `allowInsecure` is set (local test
 * servers only). Supports AUTH PLAIN and AUTH LOGIN.
 */
async function deliverViaSmtp(opts: {
  config: SmtpConfig;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
}): Promise<{ smtpResponse: string }> {
  const { config, to, cc, subject, body, pdfAttachment } = opts;
  if (!smtpConnector) throw new Error("SMTP sockets are not available in this runtime");
  const host = config.host!;
  const port = config.port;
  const from = config.from!;
  const ehloName = domainOf(from);
  const encoder = new TextEncoder();

  let socket = smtpConnector(
    { hostname: host, port },
    { secureTransport: config.secure ? "on" : "starttls", allowHalfOpen: false },
  );
  let reader = new SmtpReader(socket.readable.getReader());
  let writer = socket.writable.getWriter();

  const send = async (cmd: string, expected = [2, 3], redact = false) => {
    await writer.write(encoder.encode(`${cmd}\r\n`));
    const resp = await reader.read();
    if (!expected.includes(Math.floor(resp.code / 100))) {
      throw new Error(`SMTP ${redact ? "authentication" : cmd.split(" ")[0]} failed (${resp.code}): ${resp.text.slice(0, 300)}`);
    }
    return resp;
  };

  const conversation = async (): Promise<{ smtpResponse: string }> => {
    await socket.opened;
    const greeting = await reader.read();
    if (Math.floor(greeting.code / 100) !== 2) throw new Error(`Unexpected SMTP greeting: ${greeting.text.slice(0, 200)}`);
    let ehlo = await send(`EHLO ${ehloName}`);

    if (!config.secure) {
      if (/STARTTLS/i.test(ehlo.text)) {
        await send("STARTTLS", [2]);
        reader.release();
        writer.releaseLock();
        socket = socket.startTls({ expectedServerHostname: host });
        reader = new SmtpReader(socket.readable.getReader());
        writer = socket.writable.getWriter();
        ehlo = await send(`EHLO ${ehloName}`);
      } else if (!config.allowInsecure) {
        throw new Error(
          "SMTP server does not offer STARTTLS; refusing to send credentials or mail over plaintext. Use port 465 (TLS) or a server that supports STARTTLS.",
        );
      }
    }

    if (config.user && config.pass) {
      const authLine = ehlo.text.split("\n").find((l) => /AUTH/i.test(l)) ?? "";
      if (/\bPLAIN\b/i.test(authLine) || !/\bLOGIN\b/i.test(authLine)) {
        const token = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, "utf8").toString("base64");
        await send(`AUTH PLAIN ${token}`, [2], true);
      } else {
        await send("AUTH LOGIN", [3]);
        await send(Buffer.from(config.user, "utf8").toString("base64"), [3], true);
        await send(Buffer.from(config.pass, "utf8").toString("base64"), [2], true);
      }
    }

    await send(`MAIL FROM:<${from}>`, [2]);
    for (const rcpt of [...to, ...cc]) await send(`RCPT TO:<${rcpt}>`, [2]);
    await send("DATA", [3]);
    const mime = buildMimeMessage({ from, fromName: config.fromName, to, cc, subject, body, pdfAttachment });
    // Dot-stuffing (base64 bodies never start with ".", but headers/boundaries are checked anyway).
    const stuffed = mime.replace(/\r\n\./g, "\r\n..");
    const dataResp = await send(`${stuffed}\r\n.`, [2]);
    try {
      await writer.write(encoder.encode("QUIT\r\n"));
    } catch {
      // ignore
    }
    return { smtpResponse: dataResp.text.slice(0, 500) };
  };

  try {
    return await withTimeout(conversation(), 30000, "SMTP connection timed out");
  } finally {
    socket.close().catch(() => undefined);
  }
}
