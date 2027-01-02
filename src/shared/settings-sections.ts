/** All editable BosBooks settings section names (shared by server settings store and CLI). */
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
  // AI categorization (src/server/ai): provider, model, write-only API key, threshold.
  "ai",
  // Team: { defaultClientAccess } for members invited without one (src/shared/client-access.ts).
  "team",
  // Mileage rates (Expenses → Mileage → Rates): { defaultRateId, rates: [{ id, periods }] }.
  "mileage",
  // After a FreshBooks import: clients whose retainer isn't needed here ({ dismissedClientIds }),
  // written by src/server/ops/retainer-setup.ts.
  "retainerSetup",
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
