import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { recurringProfiles, recurringRuns } from "../../db/schema";
import { clientDocumentLocale } from "../document-locale";
import { templateEmail } from "./recurring";

/**
 * The email (To, Cc, subject, message) set on the recurring template that made an invoice, as the
 * template itself would send it: its dates are the issue date's, like the ones in the invoice's
 * lines. Null when no template made the invoice, or the template was deleted or sets nothing. Also
 * null once the two are for different clients: a client's invoice must never go to another client's
 * people.
 */
export function ownEmailOfInvoice(
  db: DatabaseClient,
  inv: { sourceId: string; clientSourceId: string | null },
): ReturnType<typeof templateEmail> | null {
  const made = db
    .select({
      issueDate: recurringRuns.issueDate,
      visibilityState: recurringProfiles.visibilityState,
      clientSourceId: recurringProfiles.clientSourceId,
      rawJson: recurringProfiles.rawJson,
    })
    .from(recurringRuns)
    .innerJoin(recurringProfiles, eq(recurringProfiles.sourceId, recurringRuns.profileSourceId))
    .where(eq(recurringRuns.invoiceSourceId, inv.sourceId))
    .get();
  if (!made || made.visibilityState === 1) return null;
  if (made.clientSourceId !== inv.clientSourceId) return null;
  const { locale } = clientDocumentLocale(db, inv.clientSourceId);
  const own = templateEmail(made.rawJson, made.issueDate, locale);
  return Object.values(own).some(Boolean) ? own : null;
}
