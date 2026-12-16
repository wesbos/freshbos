import { afterEach, describe, expect, it, vi } from "vitest";
import { writeSettingsSection } from "../settings-store";
import { createTestApp } from "../test-utils";
import {
  buildMimeMessage,
  createEmailTransport,
  type EmailTransportConfig,
  parseAddressList,
  resolveEmailTransportConfig,
} from "./email-service";

const baseConfig: EmailTransportConfig = {
  provider: "smtp",
  apiKey: null,
  host: null,
  port: 587,
  secure: false,
  user: null,
  pass: null,
  from: "billing@example.com",
  fromName: "Acme Inc.",
  allowInsecure: false,
};

const message = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: [],
  subject: "Invoice 0001",
  body: "Hello",
  pdfAttachment: { filename: "Invoice-0001.pdf", buffer: Buffer.from("%PDF-1.4") },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("email transports", () => {
  it("returns null when the selected provider is not configured", () => {
    expect(createEmailTransport({ ...baseConfig })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, provider: "resend" })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, host: "smtp.example.com", from: null })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, host: "smtp.example.com" })?.provider).toBe("smtp");
  });

  it("sends through the Resend HTTP API", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const transport = createEmailTransport({ ...baseConfig, provider: "resend", apiKey: "re_test" })!;
    const result = await transport.send(message);
    expect(result.response).toContain("msg_1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    const body = JSON.parse(String(init.body));
    expect(body.to).toEqual(["jane@example.com"]);
    expect(body.from).toBe('"Acme Inc." <billing@example.com>');
    expect(body.attachments[0].filename).toBe("Invoice-0001.pdf");
  });

  it("reports Postmark errors as failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ErrorCode: 300, Message: "Invalid email" }), { status: 422 })));
    const transport = createEmailTransport({ ...baseConfig, provider: "postmark", apiKey: "pm_test" })!;
    await expect(transport.send(message)).rejects.toThrow(/Invalid email/);
  });

  it("sends through the Nightmail API, uploading the PDF first", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith("/v1/attachments")
        ? new Response(JSON.stringify({ id: "att_1" }), { status: 201 })
        : new Response(JSON.stringify({ id: "em_1", status: "queued" }), { status: 202 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(createEmailTransport({ ...baseConfig, provider: "nightmail" })).toBeNull();
    const transport = createEmailTransport({ ...baseConfig, provider: "nightmail", apiKey: "nm_test" })!;
    const result = await transport.send(message);
    expect(result.response).toContain("em_1");

    const [uploadUrl, uploadInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(uploadUrl).toBe("https://nightmail.dev/v1/attachments");
    expect((uploadInit.headers as Record<string, string>).Authorization).toBe("Bearer nm_test");
    const upload = JSON.parse(String(uploadInit.body));
    expect(upload).toMatchObject({ filename: "Invoice-0001.pdf", contentType: "application/pdf" });
    expect(Buffer.from(upload.content, "base64").toString()).toBe("%PDF-1.4");

    const [sendUrl, sendInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(sendUrl).toBe("https://nightmail.dev/v1/emails/send");
    const body = JSON.parse(String(sendInit.body));
    expect(body).toMatchObject({ from: '"Acme Inc." <billing@example.com>', to: ["jane@example.com"], kind: "transactional", text: "Hello" });
    expect(body.attachments).toEqual(["att_1"]);
  });

  it("reports Nightmail errors as failures", async () => {
    const error = { error: { code: "SENDER_NOT_OWNED", message: "From is not on a verified domain", requestId: "req_1", retryable: false } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(error), { status: 403 })));
    const transport = createEmailTransport({ ...baseConfig, provider: "nightmail", apiKey: "nm_test" })!;
    await expect(transport.send({ ...message, pdfAttachment: null })).rejects.toThrow(/Nightmail rejected the message \(403\): From is not on a verified domain/);
  });

  it("sends the subject as text when the message is empty, since Nightmail needs text or html", async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/v1/attachments")) return new Response(JSON.stringify({ id: "att_2" }), { status: 201 });
      // Nightmail's own rule (api/src/sending/schemas.ts): subject plus html or text, unless a template is used.
      const body = JSON.parse(String(init.body));
      return body.subject && (body.text || body.html)
        ? new Response(JSON.stringify({ id: "em_2" }), { status: 202 })
        : new Response(JSON.stringify({ error: { code: "VALIDATION", message: "Provide subject and html/text" } }), { status: 422 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const transport = createEmailTransport({ ...baseConfig, provider: "nightmail", apiKey: "nm_test" })!;
    await expect(transport.send({ ...message, body: "" })).resolves.toMatchObject({ response: "Nightmail id em_2" });
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ text: "Invoice 0001", attachments: ["att_2"] });
  });
});

describe("switching the email provider in Settings", () => {
  it("drops the saved API key unless a new one is entered, so it never reaches another provider", () => {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", { provider: "resend", apiKey: "re_old", smtpFrom: "billing@example.com" });
    expect(resolveEmailTransportConfig(db).apiKey).toBe("re_old");

    writeSettingsSection(db, "emails", { provider: "nightmail", smtpFrom: "billing@example.com" });
    expect(resolveEmailTransportConfig(db)).toMatchObject({ provider: "nightmail", apiKey: null });

    writeSettingsSection(db, "emails", { provider: "nightmail", apiKey: "nm_new" });
    writeSettingsSection(db, "emails", { provider: "nightmail", smtpFrom: "hello@example.com" });
    expect(resolveEmailTransportConfig(db).apiKey).toBe("nm_new");
  });
});

describe("MIME building", () => {
  it("strips CR/LF from headers so a subject cannot add recipients", () => {
    const mime = buildMimeMessage({ ...message, subject: "Hi\r\nBcc: evil@example.com", pdfAttachment: null });
    const headerBlock = mime.split("\r\n\r\n")[0];
    expect(headerBlock).not.toMatch(/^Bcc:/m);
  });

  it("rejects invalid recipient addresses", () => {
    expect(() => parseAddressList("jane@example.com, not-an-email")).toThrow(/Invalid email address/);
  });
});
