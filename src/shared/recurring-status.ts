/**
 * Whether a recurring template's status means it issues invoices. A blank one counts as Active:
 * older templates have none, and the writer stores a blank status as none. The scheduler
 * (src/server/recurring/recurring.ts), the template writer and the role checks on template edits
 * (src/server/ops/domain-resources.ts) all read a status through this, so they agree on it.
 */
export function isActiveRecurringStatus(status: unknown): boolean {
  return (String(status ?? "").trim() || "active").toLowerCase() === "active";
}
