/**
 * Hard-purging a soft-deleted business once its 30-day restore window has passed (#290):
 * - Deletes ONLY that business's R2 objects:
 *   - Businesses #2+ (`do_name = "business:<id>"`): every object under `b/<businessId>/`.
 *   - Business #1 (`do_name = "primary"`): only the exact non-`b/` keys recorded in its own
 *     database (`files.local_path`, `agreements.signed_pdf_key`, downscaled logo copies) plus its
 *     migration hold (`_freshbos/migration-hold.json`). Never lists or touches any `b/…` prefix.
 * - Wipes the business's Durable Object storage (`deleteAlarm` + `deleteAll`).
 * - Removes the business, its tokens/grants/memberships (and any login that belonged to no other
 *   business) from the directory (`completeBusinessPurge`).
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import { MIGRATION_HOLD_KEY } from "../backups/recovery";
import { documentLogoKey } from "../services/document-logo";

export interface PurgeableR2Bucket {
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<void>;
}

const DELETE_BATCH_SIZE = 500;

function tableExists(sqlite: SqliteDatabase, table: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function hasColumn(sqlite: SqliteDatabase, table: string, column: string): boolean {
  if (!tableExists(sqlite, table)) return false;
  const cols = sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

async function deleteKeyBatches(bucket: PurgeableR2Bucket, keys: string[]): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
    if (!batch.length) continue;
    await bucket.delete(batch);
    deleted += batch.length;
  }
  return deleted;
}

/**
 * Deletes every R2 object belonging to one business, and nothing belonging to any other business.
 */
export async function purgeBusinessR2Objects(
  bucket: PurgeableR2Bucket | undefined,
  opts: { businessId: string; isPrimary: boolean; sqlite?: SqliteDatabase | null },
): Promise<{ deletedKeys: number }> {
  if (!bucket) return { deletedKeys: 0 };

  if (!opts.isPrimary) {
    const prefix = `b/${opts.businessId}/`;
    let cursor: string | undefined;
    let deletedKeys = 0;
    for (;;) {
      const page = await bucket.list({ prefix, cursor, limit: DELETE_BATCH_SIZE });
      // Defensive: only ever delete keys strictly inside this business's own prefix.
      const keys = page.objects.map((o) => o.key).filter((k) => k.startsWith(prefix));
      deletedKeys += await deleteKeyBatches(bucket, keys);
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return { deletedKeys };
  }

  // Business #1 uses top-level keys (not under `b/`). Collect only keys referenced by business #1's
  // own database plus its migration hold, and strictly refuse any `b/` key.
  const keys = new Set<string>([MIGRATION_HOLD_KEY]);
  const sqlite = opts.sqlite;
  if (sqlite) {
    if (tableExists(sqlite, "files")) {
      const rows = sqlite
        .prepare("SELECT local_path FROM files WHERE local_path IS NOT NULL AND local_path != ''")
        .all() as Array<{ local_path: string }>;
      for (const row of rows) {
        const key = String(row.local_path);
        if (!key || key.startsWith("b/") || key.includes("..") || key.startsWith("/")) continue;
        keys.add(key);
        // Logos may also have a downscaled PDF copy (documentLogoKey).
        if (key.startsWith("logos/")) {
          const copy = await documentLogoKey(key);
          if (!copy.startsWith("b/")) keys.add(copy);
        }
      }
    }
    if (hasColumn(sqlite, "agreements", "signed_pdf_key")) {
      const rows = sqlite
        .prepare(
          "SELECT signed_pdf_key FROM agreements WHERE signed_pdf_key IS NOT NULL AND signed_pdf_key != ''",
        )
        .all() as Array<{ signed_pdf_key: string }>;
      for (const row of rows) {
        const key = String(row.signed_pdf_key);
        if (!key || key.startsWith("b/") || key.includes("..") || key.startsWith("/")) continue;
        keys.add(key);
      }
    }
  }
  const safeKeys = [...keys].filter((k) => k && !k.startsWith("b/"));
  const deletedKeys = await deleteKeyBatches(bucket, safeKeys);
  return { deletedKeys };
}

export type DueBusiness = {
  businessId: string;
  doName: string;
  name: string;
  deletedAt: string;
  purgeAfter: string;
};

/**
 * Finds soft-deleted businesses whose 30-day restore window has passed, purges each business's DO
 * storage and R2 objects, then removes its directory records. Failures on one business are logged
 * and skipped so the next alarm retries it without blocking others.
 */
export async function purgeExpiredBusinesses(deps: {
  listDue: () => DueBusiness[] | Promise<DueBusiness[]>;
  purgeDatabase: (business: DueBusiness) => Promise<void>;
  completePurge: (businessId: string) => boolean | Promise<boolean>;
}): Promise<{ purged: string[]; failed: string[] }> {
  const due = await deps.listDue();
  const purged: string[] = [];
  const failed: string[] = [];
  for (const business of due) {
    try {
      await deps.purgeDatabase(business);
      const removed = await deps.completePurge(business.businessId);
      if (removed) {
        purged.push(business.businessId);
        console.log(
          `[${APP_NAME}] Purged deleted business ${business.businessId} (${business.doName}).`,
        );
      }
    } catch (err) {
      failed.push(business.businessId);
      console.error(`[${APP_NAME}] Failed to purge deleted business ${business.businessId}`, err);
    }
  }
  return { purged, failed };
}
