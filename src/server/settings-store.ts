/**
 * Business settings, stored only in the database (`business_settings`): typed columns plus a JSON
 * blob of UI sections. There is no settings file and no per-user state in here.
 *
 * Secrets (SMTP password, Stripe keys, webhook secrets, ...) are write-only: `redactSettings` replaces
 * them with "" and adds a `<field>Set` boolean. On write, "" / missing means "unchanged" and `null`
 * clears the value. With SETTINGS_ENCRYPTION_KEY set, secrets are also encrypted at rest
 * (see security/secret-box.ts).
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../db/client";
import { businessSettings, businesses } from "../db/schema";
import { EMPTY_BUSINESS_PROFILE, type BusinessProfile } from "../shared/business";
import { isEncryptedValue, isEncryptionEnabled, openSecret, sealSecret } from "./security/secret-box";

type Section = Record<string, unknown>;
export type AllSettings = Record<string, unknown>;

export const SETTINGS_SECTIONS = [
  "business",
  "finance",
  "brand",
  "emails",
  "notifications",
  "payments",
  "payment-options",
  "time-tracking",
  "recurring-templates",
  "accounting",
  "apps",
  "banking",
  "invoices",
  "estimates",
  "reminders",
  "taxes",
  "integrations",
  // Expenses: "Keep both" duplicate dismissals ({ ignoredGroups: string[] }).
  "expenseDuplicates",
] as const;

const SECTION_SET = new Set<string>(SETTINGS_SECTIONS);

export function isEditableSection(section: string): boolean {
  return SECTION_SET.has(section);
}

const DEFAULT_SETTINGS: Record<string, Section> = {
  business: {
    businessSourceId: "",
    name: "",
    email: "",
    businessPhone: "",
    mobilePhone: "",
    country: "",
    address1: "",
    address2: "",
    city: "",
    province: "",
    postalCode: "",
    timezone: "",
    locale: "",
    startWeekOn: "Sunday",
    dateFormat: "",
    industry: "",
    logoFileSourceId: "",
  },
  finance: {
    defaultCurrency: "",
    baseCurrencyCode: "",
    taxName: "",
    taxNumber: "",
    taxRate: "",
    fiscalYearStart: "January",
  },
  brand: {
    accentColor: "",
    themePrimaryColor: "",
    template: "Modern",
    font: "Modern",
    themeFontName: "",
  },
  emails: {
    defaultSubject: "",
    defaultMessage: "",
    ccSelf: false,
    smtpHost: "",
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: "",
    smtpPass: "",
    smtpFrom: "",
    /** "smtp" (default), "resend", "postmark" or "nightmail". */
    provider: "",
    /** API key / server token for the HTTP providers (write-only secret). */
    apiKey: "",
  },
  notifications: {
    invoiceViewed: true,
    invoicePaid: true,
    estimateAccepted: true,
    latePayment: true,
    weeklySummary: false,
  },
  payments: {
    stripe: false,
    paypal: false,
    bankTransfer: false,
    instructions: "",
  },
  "payment-options": { allowCreditCard: false, allowBankTransfer: false, allowPartial: false, allowTips: false },
  "time-tracking": { format: "decimal", roundTo: "none" },
  "recurring-templates": { autoApplyCredits: true },
  accounting: { advancedAccounting: false, financialLockDate: "" },
  apps: { connectedApps: [] },
};

/** Keys whose values are secrets. Matched case-insensitively against the end of the key. */
const SECRET_KEY_RE = /(pass|password|secret|secretkey|apikey|api_key|token|accesstoken|accessurl|access_url|privatekey|webhooksecret)$/i;

export function isSecretKey(key: string): boolean {
  if (/Set$/.test(key)) return false;
  return SECRET_KEY_RE.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

function strOrNull(value: unknown): string | null {
  const s = str(value).trim();
  return s ? s : null;
}

/** Applies `fn` to every string secret value in a nested settings object. */
function mapSecrets(value: unknown, fn: (secret: string) => string | null): unknown {
  if (Array.isArray(value)) return value.map((v) => mapSecrets(v, fn));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k) && typeof v === "string" && v.length > 0) {
      const mapped = fn(v);
      if (mapped !== null) out[k] = mapped;
    } else {
      out[k] = mapSecrets(v, fn);
    }
  }
  return out;
}

function storedSections(rawJson: unknown): Record<string, unknown> {
  if (!isRecord(rawJson)) return {};
  if (isRecord(rawJson.settings)) return rawJson.settings;
  // Older installs stored the sections at the top level of raw_json.
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rawJson)) {
    if (SECTION_SET.has(key) && isRecord(rawJson[key])) out[key] = rawJson[key];
  }
  return out;
}

/** Full settings including secret values. Never send this to a client: use `redactSettings`. */
export function readSettings(db: DatabaseClient): AllSettings {
  const merged: Record<string, any> = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const row = db.select().from(businessSettings).get();
  if (!row) return merged;

  const sections = mapSecrets(storedSections(row.rawJson), openSecret) as Record<string, unknown>;
  for (const [k, v] of Object.entries(sections)) {
    if (k === "auth") continue;
    merged[k] = isRecord(v) ? { ...(isRecord(merged[k]) ? merged[k] : {}), ...v } : v;
  }

  const biz = db.select().from(businesses).where(eq(businesses.sourceId, row.businessSourceId ?? "")).get();
  const pick = (a: unknown, b: unknown) => (strOrNull(a) ?? b);

  merged.business = {
    ...merged.business,
    businessSourceId: row.businessSourceId ?? merged.business.businessSourceId,
    name: pick(row.companyName, merged.business.name),
    email: pick(row.email, merged.business.email),
    businessPhone: pick(row.phone, merged.business.businessPhone),
    country: pick(row.country, merged.business.country),
    address1: pick(row.street, merged.business.address1),
    address2: pick(row.street2, merged.business.address2),
    city: pick(row.city, merged.business.city),
    province: pick(row.province, merged.business.province),
    postalCode: pick(row.postalCode, merged.business.postalCode),
    logoFileSourceId: pick(row.logoFileSourceId, merged.business.logoFileSourceId),
    timezone: pick(merged.business.timezone, biz?.timezone ?? ""),
    dateFormat: pick(merged.business.dateFormat, biz?.dateFormat ?? ""),
  };
  merged.finance = {
    ...merged.finance,
    defaultCurrency: pick(row.baseCurrency, merged.finance.defaultCurrency),
    baseCurrencyCode: pick(row.baseCurrency, merged.finance.baseCurrencyCode),
    taxName: pick(row.taxName, merged.finance.taxName),
    taxNumber: pick(row.taxNumber, merged.finance.taxNumber),
    taxRate: row.defaultTaxRate ? Number(row.defaultTaxRate) || row.defaultTaxRate : merged.finance.taxRate,
  };
  merged.brand = {
    ...merged.brand,
    accentColor: pick(row.themePrimaryColor, merged.brand.accentColor),
    themePrimaryColor: pick(row.themePrimaryColor, merged.brand.themePrimaryColor),
    template: row.themeTemplate
      ? row.themeTemplate.charAt(0).toUpperCase() + row.themeTemplate.slice(1)
      : merged.brand.template,
    themeFontName: pick(row.themeFontName, merged.brand.themeFontName),
  };
  merged.emails = {
    ...merged.emails,
    defaultSubject: pick(row.invoiceEmailSubject, merged.emails.defaultSubject),
    defaultMessage: pick(row.invoiceEmailBody, merged.emails.defaultMessage),
    smtpHost: pick(row.smtpHost, merged.emails.smtpHost),
    smtpPort: row.smtpPort ?? merged.emails.smtpPort,
    smtpUser: pick(row.smtpUser, merged.emails.smtpUser),
    smtpFrom: pick(row.smtpFrom, merged.emails.smtpFrom),
  };
  if (row.stripeEnabled !== null && row.stripeEnabled !== undefined) {
    merged.payments = { ...merged.payments, stripe: Boolean(row.stripeEnabled) };
  }
  return merged;
}

/** Returns a deep copy with every secret replaced by "" and a `<key>Set` boolean added. */
export function redactSettings<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSettings(v)) as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k) && (typeof v === "string" || v === null || v === undefined)) {
      out[k] = "";
      out[`${k}Set`] = typeof v === "string" && v.length > 0;
    } else {
      out[k] = redactSettings(v);
    }
  }
  return out as T;
}

/** Merges an update into a section, applying the write-only secret rules. */
function mergeSection(current: unknown, update: unknown): unknown {
  if (!isRecord(update)) return update;
  const base: Record<string, unknown> = isRecord(current) ? { ...current } : {};
  for (const [k, v] of Object.entries(update)) {
    if (/Set$/.test(k) && isSecretKey(k.slice(0, -3))) continue; // derived flag, never stored
    if (isSecretKey(k)) {
      if (v === null) delete base[k];
      else if (typeof v === "string" && v.length > 0) base[k] = v;
      // "" or undefined: unchanged
      continue;
    }
    base[k] = isRecord(v) && isRecord(base[k]) ? mergeSection(base[k], v) : v;
  }
  return base;
}

function ensureSettingsRow(db: DatabaseClient) {
  const existing = db.select().from(businessSettings).get();
  if (existing) return existing;
  const biz = db.select().from(businesses).get();
  db.insert(businessSettings)
    .values({ businessSourceId: biz?.sourceId ?? null, rawJson: { settings: {} } })
    .run();
  return db.select().from(businessSettings).get()!;
}

/** Writes one settings section. Returns the stored (unredacted) section. */
export function writeSettingsSection(db: DatabaseClient, section: string, body: unknown): unknown {
  if (!isEditableSection(section)) throw new Error(`Unknown settings section '${section}'`);
  const row = ensureSettingsRow(db);
  const current = readSettings(db);
  const nextSection = Array.isArray(body) ? body : mergeSection(current[section], body);
  // The email API key belongs to the provider it was entered for: switching provider without a new key drops it,
  // so a Resend key is never sent to Postmark or Nightmail.
  if (section === "emails" && isRecord(body) && isRecord(nextSection) && body.provider !== undefined) {
    const providerOf = (v: unknown) => String(v ?? "").trim().toLowerCase() || "smtp";
    const before = isRecord(current.emails) ? current.emails.provider : undefined;
    const newKey = typeof body.apiKey === "string" && body.apiKey.length > 0;
    if (providerOf(body.provider) !== providerOf(before) && !newKey) delete nextSection.apiKey;
  }

  const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
  const stored = { ...storedSections(row.rawJson) };
  stored[section] = mapSecrets(nextSection, sealSecret);
  // Drop legacy top-level copies once sections live under `settings`.
  for (const key of SETTINGS_SECTIONS) delete raw[key];
  delete raw.auth;
  delete raw.smtpPass;
  raw.settings = stored;

  const s = isRecord(nextSection) ? nextSection : {};
  const typed: Partial<typeof businessSettings.$inferInsert> = { rawJson: raw };
  if (section === "business") {
    Object.assign(typed, {
      companyName: strOrNull(s.name ?? s.companyName),
      email: strOrNull(s.email),
      phone: strOrNull(s.businessPhone ?? s.phone),
      street: strOrNull(s.address1 ?? s.street),
      street2: strOrNull(s.address2 ?? s.street2),
      city: strOrNull(s.city),
      province: strOrNull(s.province),
      postalCode: strOrNull(s.postalCode),
      country: strOrNull(s.country),
      logoFileSourceId: strOrNull(s.logoFileSourceId),
      ...(strOrNull(s.baseCurrency) ? { baseCurrency: strOrNull(s.baseCurrency)!.toUpperCase() } : {}),
    });
    // Reports and "today" read the business timezone from rawJson.timezone.
    raw.timezone = str(s.timezone);
  } else if (section === "finance") {
    Object.assign(typed, {
      baseCurrency: strOrNull(s.defaultCurrency ?? s.baseCurrencyCode)?.toUpperCase() ?? null,
      taxName: strOrNull(s.taxName),
      taxNumber: strOrNull(s.taxNumber),
      defaultTaxRate: strOrNull(s.taxRate),
    });
    // Only when the request sets it, so saving other finance fields keeps an imported fiscal year end.
    if (isRecord(body) && ("fiscalYearStart" in body || "fiscalYearEnd" in body)) {
      typed.fiscalYearEnd = fiscalYearEndFrom(s);
    }
  } else if (section === "brand") {
    Object.assign(typed, {
      themePrimaryColor: strOrNull(s.accentColor ?? s.themePrimaryColor),
      themeTemplate: strOrNull(s.template),
      themeFontName: strOrNull(s.themeFontName ?? s.font),
    });
  } else if (section === "emails") {
    Object.assign(typed, {
      invoiceEmailSubject: strOrNull(s.defaultSubject),
      invoiceEmailBody: strOrNull(s.defaultMessage),
      smtpHost: strOrNull(s.smtpHost),
      smtpPort: s.smtpPort !== undefined && s.smtpPort !== "" ? Number(s.smtpPort) || null : null,
      smtpUser: strOrNull(s.smtpUser),
      smtpFrom: strOrNull(s.smtpFrom),
    });
  } else if (section === "payments") {
    Object.assign(typed, { stripeEnabled: Boolean(s.stripe) });
  }

  db.update(businessSettings).set(typed).where(eq(businessSettings.id, row.id)).run();
  syncBusinessRow(db);
  return readSettings(db)[section];
}

/**
 * Encrypts any plaintext secrets already in the database once SETTINGS_ENCRYPTION_KEY is set.
 * Runs at startup; a no-op without a key. Returns the number of secrets encrypted.
 */
export function sealStoredSecrets(db: DatabaseClient): number {
  if (!isEncryptionEnabled()) return 0;
  const row = db.select().from(businessSettings).get();
  if (!row || !isRecord(row.rawJson)) return 0;
  let count = 0;
  const sections = storedSections(row.rawJson);
  const sealed = mapSecrets(sections, (v) => {
    if (isEncryptedValue(v)) return v;
    count += 1;
    return sealSecret(v);
  });
  if (count === 0) return 0;
  const raw: Record<string, unknown> = { ...row.rawJson };
  for (const key of SETTINGS_SECTIONS) delete raw[key];
  raw.settings = sealed;
  db.update(businessSettings).set({ rawJson: raw }).where(eq(businessSettings.id, row.id)).run();
  return count;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * Fiscal year end as "MM" (what business-info.ts reads). Takes an explicit fiscalYearEnd
 * ("MM", "MM-DD" or "YYYY-MM-DD"), or derives it from fiscalYearStart (a month name or number).
 */
function fiscalYearEndFrom(s: Record<string, unknown>): string | null {
  const explicit = str(s.fiscalYearEnd);
  if (/^(\d{4}-)?\d{1,2}(-\d{1,2})?$/.test(explicit)) return explicit;
  const start = str(s.fiscalYearStart).toLowerCase();
  if (!start) return null;
  const startMonth = /^\d{1,2}$/.test(start) ? Number(start) : MONTHS.indexOf(start) + 1;
  if (!(startMonth >= 1 && startMonth <= 12)) return null;
  const endMonth = startMonth === 1 ? 12 : startMonth - 1;
  return String(endMonth).padStart(2, "0");
}

/** Keeps the `businesses` row for the configured business in step with the settings. */
function syncBusinessRow(db: DatabaseClient) {
  const all = readSettings(db) as Record<string, any>;
  const id = str(all.business?.businessSourceId);
  if (!id) return;
  const bizRow = db.select().from(businesses).where(eq(businesses.sourceId, id)).get();
  if (!bizRow) return;
  db.update(businesses)
    .set({
      name: strOrNull(all.business.name) ?? bizRow.name,
      defaultCurrencyCode:
        strOrNull(all.business?.baseCurrency)?.toUpperCase() ?? strOrNull(all.finance?.defaultCurrency) ?? bizRow.defaultCurrencyCode,
      timezone: strOrNull(all.business.timezone) ?? bizRow.timezone,
      country: strOrNull(all.business.country) ?? bizRow.country,
      addressStreet: strOrNull(all.business.address1) ?? bizRow.addressStreet,
      addressCity: strOrNull(all.business.city) ?? bizRow.addressCity,
      addressProvince: strOrNull(all.business.province) ?? bizRow.addressProvince,
      addressPostalCode: strOrNull(all.business.postalCode) ?? bizRow.addressPostalCode,
      addressCountry: strOrNull(all.business.country) ?? bizRow.addressCountry,
      phoneNumber: strOrNull(all.business.businessPhone) ?? bizRow.phoneNumber,
      dateFormat: strOrNull(all.business.dateFormat) ?? bizRow.dateFormat,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(businesses.sourceId, id))
    .run();
}

/** URL the client (and public portal) can load the business logo from, or "". */
export function logoUrlFor(logoFileSourceId: string | null | undefined): string {
  return logoFileSourceId ? "/api/public/logo" : "";
}

export function getBusinessProfile(db: DatabaseClient): BusinessProfile {
  const all = readSettings(db) as Record<string, any>;
  const b = all.business ?? {};
  const f = all.finance ?? {};
  return {
    name: str(b.name),
    email: str(b.email),
    phone: str(b.businessPhone),
    address1: str(b.address1),
    address2: str(b.address2),
    city: str(b.city),
    province: str(b.province),
    postalCode: str(b.postalCode),
    country: str(b.country),
    currency: str(f.defaultCurrency || f.baseCurrencyCode) || EMPTY_BUSINESS_PROFILE.currency,
    locale: str(b.locale) || EMPTY_BUSINESS_PROFILE.locale,
    timezone: str(b.timezone) || EMPTY_BUSINESS_PROFILE.timezone,
    taxNumber: str(f.taxNumber),
    logoUrl: logoUrlFor(str(b.logoFileSourceId)),
  };
}

const PROFILE_TO_SETTINGS: Record<keyof BusinessProfile, [string, string] | null> = {
  name: ["business", "name"],
  email: ["business", "email"],
  phone: ["business", "businessPhone"],
  address1: ["business", "address1"],
  address2: ["business", "address2"],
  city: ["business", "city"],
  province: ["business", "province"],
  postalCode: ["business", "postalCode"],
  country: ["business", "country"],
  currency: ["finance", "defaultCurrency"],
  locale: ["business", "locale"],
  timezone: ["business", "timezone"],
  taxNumber: ["finance", "taxNumber"],
  logoUrl: null,
};

export function updateBusinessProfile(db: DatabaseClient, partial: Partial<BusinessProfile>): BusinessProfile {
  const updates: Record<string, Record<string, unknown>> = {};
  for (const [key, target] of Object.entries(PROFILE_TO_SETTINGS) as Array<[keyof BusinessProfile, [string, string] | null]>) {
    if (!target || partial[key] === undefined) continue;
    const value = String(partial[key] ?? "").trim().slice(0, 300);
    updates[target[0]] = { ...(updates[target[0]] ?? {}), [target[1]]: key === "currency" ? value.toUpperCase() : value };
    if (key === "currency") updates.finance.baseCurrencyCode = value.toUpperCase();
  }
  for (const [section, body] of Object.entries(updates)) writeSettingsSection(db, section, body);
  return getBusinessProfile(db);
}

/** Validates an IANA timezone name. */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validates an ISO 4217 currency code. */
export function isValidCurrency(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code });
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats money in the business locale. Never assumes a currency: without a valid code the amount
 * is formatted as a plain number followed by whatever code was given.
 */
export function formatMoney(amount: number | string, currency: string, locale?: string): string {
  const n = Number(amount) || 0;
  const code = String(currency || "").trim().toUpperCase();
  const loc = locale || undefined;
  if (isValidCurrency(code)) {
    try {
      return new Intl.NumberFormat(loc, { style: "currency", currency: code }).format(n);
    } catch {
      // fall through
    }
  }
  let plain: string;
  try {
    plain = new Intl.NumberFormat(loc, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  } catch {
    plain = n.toFixed(2);
  }
  return code ? `${plain} ${code}` : plain;
}
