import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Mail, Paperclip, Send, X } from "lucide-react";
import { useToast } from "../toast";
import { useBusinessProfile } from "../../lib/business";
import { apiGet } from "../../lib/api";
import { money, moneyWithCode } from "../../lib/format";
import { useSession } from "../../lib/session";
import {
  defaultDocumentEmail,
  documentEmailAmount,
  quoteWording,
  resolveDocumentLocale,
  usesQuotes,
} from "../../../shared/document-i18n";
import type { DocumentEmailKind } from "../../../shared/document-i18n";
import { DialogBox, ModalBackdrop, useLockWhileSaving } from "../form-bits";

/** Email defaults from Settings → Email (GET /api/emails/templates). */
type EmailTemplates = {
  invoiceSubject: string;
  invoiceMessage: string;
  estimateSubject: string;
  estimateMessage: string;
  statementSubject?: string;
  statementMessage?: string;
  signature: string;
  /** Each type's signature (its template's own, else the one in Settings → Email). */
  signatures?: Partial<Record<"invoice" | "estimate" | "statement", string>>;
  ccSelf: boolean;
  attachPdf: boolean;
  /** The email set on the recurring template that made the invoice; a part it leaves empty is left out. */
  recurring?: { toEmail?: string; ccEmail?: string; subject?: string; body?: string } | null;
};

export type SendEmailPayload = {
  to: string;
  cc: string;
  subject: string;
  message: string;
  attachPdf: boolean;
  /** Send the document's attached files with the email (unset: the server sends them with the PDF). */
  includeAttachments?: boolean;
};

export interface SendEmailModalProps {
  open: boolean;
  onClose: () => void;
  documentType?: "Invoice" | "Estimate" | "Proposal" | "Statement" | "Credit Note";
  documentNumber?: string;
  /** The saved invoice: one a recurring template made starts with the template's own email. */
  invoiceSourceId?: string;
  /** The client's email on file. Never substitute another address: leave empty so the user types one. */
  recipientEmail?: string;
  recipientName?: string;
  amountFormatted?: string;
  /** The amount and currency behind `amountFormatted`: the built-in message formats them the way the client reads numbers. */
  amount?: number | string | null;
  currencyCode?: string | null;
  /** An invoice's deposit still to pay: the built-in message says it under the amount due. */
  depositDue?: number | null;
  /** The client's language: the built-in subject and message are written in it (FreshBooks parity). */
  language?: string | null;
  defaultSubject?: string;
  defaultMessage?: string;
  /** How many files are attached to the document; when any, the dialog offers to include them. */
  attachmentCount?: number;
  /**
   * The client the document is for: the dialog lists their contacts to tick for To and Cc (FreshBooks:
   * choose which of the client's contacts get the email).
   */
  clientSourceId?: string | null;
  /**
   * Performs the send. Must throw on failure. May return the server response; when it contains an
   * email record whose status isn't "sent", the modal reports the failure instead of success.
   */
  onSent?: (payload: SendEmailPayload) => void | Promise<unknown>;
}

type EmailRecord = {
  status?: string;
  previewUrl?: string | null;
  deliveryDetail?: string;
  rawJson?: { preview_url?: string | null; delivery_detail?: string; status?: string };
};

/** Turn an error thrown by apiSend (e.g. `503 Service Unavailable: {"error":"..."}`) into a readable message. */
export function emailErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? "");
  const jsonStart = text.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart)) as { error?: unknown; message?: unknown };
      const msg = parsed.error ?? parsed.message;
      if (typeof msg === "string" && msg.trim()) return msg;
    } catch {
      // not JSON
    }
  }
  return text || "Failed to send email";
}

/** Find the email record in a send response (`{ email }`, `{ data }` or the record itself). */
function extractEmailRecord(res: unknown): EmailRecord | null {
  if (!res || typeof res !== "object") return null;
  const r = res as Record<string, unknown>;
  const candidate = (r.email ?? r.data ?? r) as Record<string, unknown> | undefined;
  if (!candidate || typeof candidate !== "object") return null;
  if (!("status" in candidate) && !("previewUrl" in candidate)) return null;
  return candidate as EmailRecord;
}

/**
 * Throws when a send response says the email wasn't delivered (e.g. stored in the local outbox
 * because SMTP failed or isn't configured). Returns the email record when it was delivered.
 */
export function assertEmailDelivered(res: unknown): EmailRecord | null {
  const email = extractEmailRecord(res);
  if (!email) return null;
  const status = String(email.status ?? email.rawJson?.status ?? "").toLowerCase();
  if (status && status !== "sent" && status !== "delivered") {
    const detail = email.deliveryDetail ?? email.rawJson?.delivery_detail;
    throw new Error(
      detail
        ? `The email was not delivered: ${detail}`
        : "The email was not delivered. Check your email settings in Settings → Email.",
    );
  }
  return email;
}

/** A client's contacts with an email address (the primary first), for the To / Cc checklist. */
export function clientEmailContacts(
  client: Record<string, unknown> | null | undefined,
): Array<{ name: string; email: string }> {
  const out: Array<{ name: string; email: string }> = [];
  const add = (first: unknown, last: unknown, email: unknown) => {
    const e = typeof email === "string" ? email.trim() : "";
    if (!e || out.some((c) => c.email.toLowerCase() === e.toLowerCase())) return;
    out.push({ name: [first, last].filter((x) => typeof x === "string" && x).join(" "), email: e });
  };
  if (!client) return out;
  add(client.firstName, client.lastName, client.email);
  const list = Array.isArray(client.contacts)
    ? (client.contacts as Array<Record<string, unknown>>)
    : [];
  for (const c of [...list].sort(
    (a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)),
  ))
    add(c.firstName ?? c.fname, c.lastName ?? c.lname, c.email);
  return out;
}

/** The kinds of sent email that delivered a document (an invoice, estimate or proposal). */
const DOCUMENT_EMAIL_TYPES = new Set(["invoice", "estimate", "proposal"]);

/**
 * The client's secondary contacts that got the last invoice, estimate or proposal sent to them, as
 * they got it (To or Cc). FreshBooks pre-checks the primary contact "along with any secondary contacts
 * you've sent to on a recent invoice, estimate or proposal" (#520). `contacts` is from
 * clientEmailContacts (the primary first); `emails` are the client's sent emails, newest first.
 */
export function recentContactRecipients(
  contacts: Array<{ email: string }>,
  emails: Array<Record<string, unknown>>,
): { to: string[]; cc: string[] } {
  const last = emails.find((e) =>
    DOCUMENT_EMAIL_TYPES.has(String(e.entityType ?? e.entity_type ?? "").toLowerCase()),
  );
  if (!last) return { to: [], cc: [] };
  const sentTo = String(last.toEmail ?? last.to_email ?? "");
  const sentCc = String(last.ccEmail ?? last.cc_email ?? "");
  const secondary = contacts.slice(1).map((c) => c.email);
  return {
    to: secondary.filter((e) => hasAddress(sentTo, e)),
    cc: secondary.filter((e) => !hasAddress(sentTo, e) && hasAddress(sentCc, e)),
  };
}

function addressList(value: string): string[] {
  return value
    .split(/[,;]/)
    .map((a) => a.trim())
    .filter(Boolean);
}

/** Whether a comma-separated address list has `email` (case-insensitive). */
export function hasAddress(list: string, email: string): boolean {
  return addressList(list).some((a) => a.toLowerCase() === email.toLowerCase());
}

/** Adds `email` to, or removes it from, a comma-separated address list. */
export function toggleAddress(list: string, email: string, on: boolean): string {
  const rest = addressList(list).filter((a) => a.toLowerCase() !== email.toLowerCase());
  return (on ? [...rest, email] : rest).join(", ");
}

const EMAIL_KINDS: Record<string, DocumentEmailKind> = {
  Invoice: "invoice",
  Estimate: "estimate",
  Proposal: "proposal",
  Statement: "statement",
  "Credit Note": "credit_note",
};

/**
 * Email dialog used to send invoices, estimates, proposals and statements:
 * To, Cc, Subject, Message and an "Attach PDF" checkbox.
 */
export function SendEmailModal(props: SendEmailModalProps) {
  if (!props.open) return null;
  return <EmailForm key={`${props.documentType}:${props.documentNumber}`} {...props} />;
}

function EmailForm({
  onClose,
  documentType = "Invoice",
  documentNumber = "",
  invoiceSourceId,
  recipientEmail = "",
  recipientName = "",
  amountFormatted = "",
  amount,
  currencyCode,
  depositDue,
  language,
  defaultSubject,
  defaultMessage,
  attachmentCount,
  clientSourceId,
  onSent,
}: SendEmailModalProps) {
  const toast = useToast();
  const qc = useQueryClient();
  const business = useBusinessProfile();
  const businessName = business.name.trim();

  const selfEmail = useSession().state?.user?.email ?? "";
  // Invoices, estimates and statements use their templates from Settings → Email; the server fills
  // in {{merge fields}} on send. An empty template means the built-in text in the client's language.
  const templateKind =
    documentType === "Invoice"
      ? "invoice"
      : documentType === "Estimate" || documentType === "Proposal"
        ? "estimate"
        : documentType === "Statement"
          ? "statement"
          : null;
  const templatesQuery = useQuery({
    queryKey: ["email-templates", invoiceSourceId ?? null],
    queryFn: async () =>
      (
        await apiGet<{ data: EmailTemplates }>(
          `/api/emails/templates${invoiceSourceId ? `?invoiceSourceId=${encodeURIComponent(invoiceSourceId)}` : ""}`,
        )
      ).data,
    staleTime: 60_000,
    // Read again each time the dialog opens: the template may have just been changed.
    gcTime: 0,
    meta: { silentError: true },
  });
  const templates = templatesQuery.data;
  const recurring = templates?.recurring;
  const contactsQuery = useQuery({
    queryKey: ["resources", "clients", clientSourceId, "email-contacts"],
    queryFn: async () =>
      clientEmailContacts(
        (
          await apiGet<{ data?: Record<string, unknown> }>(
            `/api/resources/clients/${encodeURIComponent(clientSourceId ?? "")}`,
          )
        ).data,
      ),
    enabled: Boolean(clientSourceId),
    staleTime: 30_000,
    meta: { silentError: true },
  });
  const contacts = contactsQuery.data ?? [];
  // The client's latest sent emails: the secondary contacts that got the last document start ticked.
  const recentEmailsQuery = useQuery({
    queryKey: ["resources", "sentEmails", "recent-recipients", clientSourceId],
    queryFn: async () =>
      (
        await apiGet<{ data?: Array<Record<string, unknown>> }>(
          `/api/resources/sentEmails?clientSourceId=${encodeURIComponent(clientSourceId ?? "")}&limit=20`,
        )
      ).data ?? [],
    enabled: Boolean(clientSourceId),
    staleTime: 30_000,
    meta: { silentError: true },
  });
  // A recurring template with its own To or Cc names everyone, as when it sends by itself.
  const recentRecipients =
    recurring?.toEmail || recurring?.ccEmail
      ? { to: [], cc: addressList(recurring.ccEmail ?? "") }
      : recentContactRecipients(contacts, recentEmailsQuery.data ?? []);
  // The client's language, or the business's when the client has none.
  const docLocale = resolveDocumentLocale({
    clientLanguage: language,
    businessLocale: business.locale,
  });
  // "Quote" for an estimate when the account language is English (UK) (#514).
  const docName = usesQuotes(business.locale) ? quoteWording(documentType) : documentType;
  const builtIn = defaultDocumentEmail({
    language: docLocale.language,
    quotes: docLocale.quotes,
    kind: EMAIL_KINDS[documentType] ?? "invoice",
    number: documentNumber,
    amount:
      amount != null && currencyCode
        ? documentEmailAmount({
            amount: Number(amount),
            currencyCode,
            clientLanguage: language,
            businessLocale: business.locale,
            fallback: amountFormatted,
          })
        : amountFormatted,
    deposit:
      depositDue && depositDue > 0 && currencyCode
        ? documentEmailAmount({
            amount: depositDue,
            currencyCode,
            clientLanguage: language,
            businessLocale: business.locale,
            fallback: moneyWithCode(depositDue, currencyCode),
          })
        : undefined,
    businessName,
    recipientName,
  });

  const initialSubject = () => {
    const saved =
      templateKind === "invoice"
        ? templates?.invoiceSubject
        : templateKind === "estimate"
          ? templates?.estimateSubject
          : templateKind === "statement"
            ? templates?.statementSubject
            : "";
    return defaultSubject || recurring?.subject || saved?.trim() || builtIn.subject;
  };
  const initialMessage = () => {
    const saved =
      templateKind === "invoice"
        ? templates?.invoiceMessage
        : templateKind === "estimate"
          ? templates?.estimateMessage
          : templateKind === "statement"
            ? templates?.statementMessage
            : "";
    const base = defaultMessage || recurring?.body || saved?.trim() || builtIn.message;
    const signature = (
      (templateKind ? templates?.signatures?.[templateKind] : undefined) ?? templates?.signature
    )?.trim();
    return signature && !base.includes(signature) ? `${base}\n\n${signature}` : base;
  };
  const initialRecipients = (primary: string, recent: string[], other?: string) => {
    const defaults = recent.reduce((list, email) => toggleAddress(list, email, true), primary);
    return other
      ? addressList(defaults)
          .filter((email) => !hasAddress(other, email))
          .join(", ")
      : defaults;
  };
  // Until a field is edited it follows the latest defaults, including late client and template data.
  const fieldId = useId();
  const [editedTo, setTo] = useState<string>();
  const [editedCc, setCc] = useState<string>();
  const [editedSubject, setSubject] = useState<string>();
  const [editedMessage, setMessage] = useState<string>();
  const [editedPdf, setAttachPdf] = useState<boolean>();
  const to =
    editedTo ??
    initialRecipients(recurring?.toEmail ?? recipientEmail, recentRecipients.to, editedCc);
  const cc =
    editedCc ??
    initialRecipients(templates?.ccSelf ? selfEmail : "", recentRecipients.cc, editedTo);
  const subject = editedSubject ?? initialSubject();
  const message = editedMessage ?? initialMessage();
  const attachPdf = editedPdf ?? templates?.attachPdf ?? true;
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [sending, setSending] = useState(false);
  const lock = useLockWhileSaving(sending);
  // Every control is off while it sends: focus stays on the dialog, not on the page behind it.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (sending) formRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
  }, [sending]);
  const [error, setError] = useState<string | null>(null);
  const [sentResult, setSentResult] = useState<{ previewUrl?: string | null } | null>(null);

  const inFlight = useRef(false);

  const handleClose = () => {
    if (inFlight.current) return;
    setSentResult(null);
    setError(null);
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    if (!to.trim()) {
      setError("Please enter a recipient email address.");
      return;
    }
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      let email: EmailRecord | null = null;

      if (onSent) {
        const res = await onSent({
          to: to.trim(),
          cc: cc.trim(),
          subject,
          message,
          attachPdf,
          includeAttachments: attachmentCount === undefined ? undefined : includeAttachments,
        });
        email = assertEmailDelivered(res);
      } else {
        const resp = await fetch("/api/emails/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            entityType: documentType.toLowerCase(),
            entitySourceId: documentNumber || null,
            toEmail: to.trim(),
            ccEmail: cc.trim() || null,
            subject,
            body: message,
            attachPdf,
          }),
        });
        const json = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          data?: unknown;
        };
        if (!resp.ok || json.ok === false) {
          throw new Error(json.error || `Failed to send email (HTTP ${resp.status})`);
        }
        email = assertEmailDelivered(json);
      }

      await qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      await qc.invalidateQueries({ queryKey: ["emails"] });

      toast(
        `${docName}${documentNumber ? ` ${documentNumber}` : ""} sent to ${to.trim()}`,
        "success",
      );

      const previewUrl = email?.previewUrl ?? email?.rawJson?.preview_url ?? null;
      if (previewUrl) {
        // Only a development mail transport returns a preview link.
        setSentResult({ previewUrl });
      } else {
        onClose();
      }
    } catch (err) {
      const msg = emailErrorMessage(err);
      setError(msg);
      toast(msg, "error");
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <ModalBackdrop className="modal-overlay" onClose={handleClose}>
      <DialogBox onClose={handleClose} style={{ width: 540 }}>
        <div className="modal-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Mail size={18} style={{ color: "var(--accent)" }} />
            <h3>
              Send {docName} {documentNumber}
            </h3>
          </div>
          <button
            type="button"
            className="icon-x"
            onClick={handleClose}
            disabled={sending}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {sentResult ? (
          <div>
            <div
              className="modal-body"
              style={{ display: "flex", flexDirection: "column", gap: 14 }}
            >
              <div
                style={{
                  background: "var(--green-soft)",
                  border: "1px solid var(--green-border)",
                  borderRadius: 8,
                  padding: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    color: "var(--success)",
                    fontWeight: 700,
                    fontSize: 15,
                  }}
                >
                  <Check size={18} />
                  <span>Email sent to {to}</span>
                </div>
                <div style={{ fontSize: 13, color: "var(--success)", lineHeight: 1.5 }}>
                  Your mail server returned a preview link for this message (development mail
                  transport).
                </div>
                {sentResult.previewUrl && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      marginTop: 4,
                      flexWrap: "wrap",
                    }}
                  >
                    <a
                      href={sentResult.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        textDecoration: "none",
                      }}
                    >
                      <ExternalLink size={14} /> Open email preview
                    </a>
                  </div>
                )}
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={handleClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form ref={formRef} onSubmit={handleSubmit}>
            <div className="modal-body" {...lock}>
              {error && (
                <div
                  role="alert"
                  style={{
                    background: "var(--danger-bg)",
                    border: "1px solid var(--danger-border)",
                    color: "var(--danger-text)",
                    borderRadius: 6,
                    padding: "10px 12px",
                    fontSize: 13,
                    marginBottom: 12,
                  }}
                >
                  {error}
                  {/not configured|SMTP/i.test(error) && (
                    <>
                      {" "}
                      <a href="/settings" style={{ color: "inherit", textDecoration: "underline" }}>
                        Open Settings
                      </a>
                    </>
                  )}
                </div>
              )}

              {!templates && !templatesQuery.isLoading ? (
                <div role="alert" className="notice warn" style={{ marginBottom: 12 }}>
                  Couldn&apos;t load your email settings. Check the recipients, subject and message
                  before you send.
                </div>
              ) : recurring ? (
                <div className="field-hint" style={{ marginBottom: 12 }}>
                  Filled in from this invoice&apos;s recurring template. Changes here are for this
                  email only.
                </div>
              ) : null}

              {contacts.length > 1 ? (
                <fieldset
                  className="field"
                  style={{ border: "none", padding: 0, margin: "0 0 12px" }}
                >
                  <legend style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
                    Client contacts
                  </legend>
                  <div
                    style={{
                      display: "grid",
                      gap: 4,
                      border: "1px solid var(--border)",
                      borderRadius: 6,
                      padding: "6px 10px",
                    }}
                  >
                    {contacts.map((c) => (
                      <div
                        key={c.email}
                        style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}
                      >
                        <span style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                          {c.name ? <strong>{c.name}</strong> : null} {c.email}
                        </span>
                        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                          <input
                            type="checkbox"
                            className="ui-checkbox"
                            aria-label={`Send to ${c.email}`}
                            checked={hasAddress(to, c.email)}
                            onChange={(e) => {
                              setTo(toggleAddress(to, c.email, e.target.checked));
                              if (e.target.checked && hasAddress(cc, c.email))
                                setCc(toggleAddress(cc, c.email, false));
                            }}
                          />
                          To
                        </label>
                        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                          <input
                            type="checkbox"
                            className="ui-checkbox"
                            aria-label={`Cc ${c.email}`}
                            checked={hasAddress(cc, c.email)}
                            onChange={(e) => {
                              setCc(toggleAddress(cc, c.email, e.target.checked));
                              if (e.target.checked && hasAddress(to, c.email))
                                setTo(toggleAddress(to, c.email, false));
                            }}
                          />
                          Cc
                        </label>
                      </div>
                    ))}
                  </div>
                </fieldset>
              ) : null}

              <div className="field">
                <label htmlFor={`${fieldId}-to`} className="req">
                  To
                </label>
                <input
                  id={`${fieldId}-to`}
                  className="input"
                  type="text"
                  required
                  placeholder="client@example.com"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor={`${fieldId}-cc`}>Cc</label>
                <input
                  id={`${fieldId}-cc`}
                  className="input"
                  type="text"
                  placeholder="accounting@example.com"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor={`${fieldId}-subject`} className="req">
                  Subject
                </label>
                <input
                  id={`${fieldId}-subject`}
                  className="input"
                  type="text"
                  required
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor={`${fieldId}-message`}>Personal Message</label>
                <textarea
                  id={`${fieldId}-message`}
                  className="input"
                  style={{ minHeight: 120 }}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
                {templateKind && /\{\{\s*[a-z_]+\s*\}\}/.test(`${subject} ${message}`) ? (
                  <span className="field-hint">
                    Variables like {"{{client_first_name}}"} are filled in when the email is sent.
                  </span>
                ) : null}
              </div>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  cursor: "pointer",
                  fontSize: 13.5,
                  fontWeight: 500,
                  padding: "8px 12px",
                  background: "var(--surface-subtle)",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                }}
              >
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={attachPdf}
                  onChange={(e) => setAttachPdf(e.target.checked)}
                />
                <Paperclip size={15} style={{ color: "var(--text-muted)" }} />
                <span>Attach {docName} as a PDF</span>
              </label>
              {attachmentCount ? (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 9,
                    cursor: "pointer",
                    fontSize: 13.5,
                    fontWeight: 500,
                    padding: "8px 12px",
                    marginTop: 8,
                    background: "var(--surface-subtle)",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={includeAttachments}
                    onChange={(e) => setIncludeAttachments(e.target.checked)}
                  />
                  <Paperclip size={15} style={{ color: "var(--text-muted)" }} />
                  <span>
                    Include {attachmentCount} {attachmentCount === 1 ? "attachment" : "attachments"}
                  </span>
                </label>
              ) : null}
            </div>

            <div className="modal-foot">
              <button type="button" className="btn" onClick={handleClose} disabled={sending}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn primary"
                // Not while the defaults load: the recipients shown may still change.
                disabled={sending || templatesQuery.isLoading}
              >
                <Send size={15} />
                {sending ? "Sending…" : `Send ${docName}`}
              </button>
            </div>
          </form>
        )}
      </DialogBox>
    </ModalBackdrop>
  );
}
