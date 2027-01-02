const camel = (key: string) =>
  key
    .replaceAll(/_+([a-z0-9])/g, (_m, c: string) => c.toUpperCase())
    .replace(/^accountingSystemid$/, "accountingSystemId");

const OPAQUE_KEYS = new Set(["raw_json", "rawJson", "categoryUsage"]);

export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (record.dryRun === true) return value;
  return Object.fromEntries(
    Object.entries(record).map(([key, v]) => [
      camel(key),
      OPAQUE_KEYS.has(key) ? v : camelizeKeys(v),
    ]),
  );
}
