/**
 * Test-only: a stand-in for Durable Object `ctx.storage`, backed by better-sqlite3, with the same
 * restrictions and shapes as the real thing, so code can be tested on the Worker's database driver
 * (createWorkerSqliteDatabase: drizzle-orm/durable-sqlite over SqlStorage) and not only on
 * better-sqlite3, whose `.run()` returns more than the Worker's does.
 * - BEGIN/SAVEPOINT statements are rejected (transactions go through transactionSync()).
 * - `rowsWritten` counts index writes too, so it is NOT the affected-row count.
 * - Blobs bind and come back as ArrayBuffer.
 * - A statement with more than 100 bound parameters is refused, as workerd does
 *   (./sql-parameter-limit.ts).
 * - A LIKE or GLOB pattern over 50 bytes is refused, as Durable Object SQLite does (its
 *   SQLITE_LIMIT_LIKE_PATTERN_LENGTH), so a search built as `LIKE '%' || q || '%'` fails here
 *   too (#1599).
 */
import Database from "better-sqlite3";
import type {
  CloudflareDurableObjectStorage,
  CloudflareSqlStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "./d1-adapter";
import { assertSqlParameterLimit } from "./sql-parameter-limit";

function toSqlite(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return value;
}

function fromSqlite<T>(row: T): T {
  if (!row || typeof row !== "object") return row;
  for (const [key, value] of Object.entries(row)) {
    if (Buffer.isBuffer(value)) {
      (row as Record<string, unknown>)[key] = value.buffer.slice(
        value.byteOffset,
        value.byteOffset + value.byteLength,
      );
    }
  }
  return row;
}

/** Durable Object SQLite's limit on a LIKE or GLOB pattern, in bytes. */
export const DO_PATTERN_LENGTH_LIMIT = 50;

/** SQLite's GLOB (case-sensitive; `*`, `?` and `[...]` classes with `^` and ranges) as a RegExp. */
function globRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") out += String.raw`[\s\S]*`;
    else if (ch === "?") out += String.raw`[\s\S]`;
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) {
        out += String.raw`\[`;
        continue;
      }
      let body = pattern.slice(i + 1, end);
      const negate = body.startsWith("^");
      if (negate) body = body.slice(1);
      out += `[${negate ? "^" : ""}${body.replaceAll(/[\\\]]/g, String.raw`\$&`)}]`;
      i = end;
    } else out += ch.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);
  }
  return new RegExp(`^${out}$`, "u");
}

/**
 * SQLite's LIKE (`%`, `_`, an optional escape character; ASCII letters in any case, other
 * characters exactly) as a RegExp.
 */
function likeRegExp(pattern: string, escape?: string): RegExp {
  let out = "";
  // SQLite's `_` matches one code point, so split by code point.
  // oxlint-disable-next-line typescript/no-misused-spread
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    if (escape !== undefined && ch === escape && i + 1 < chars.length) ch = chars[++i];
    else if (ch === "%") {
      out += String.raw`[\s\S]*`;
      continue;
    } else if (ch === "_") {
      out += String.raw`[\s\S]`;
      continue;
    }
    if (/^[a-z]$/i.test(ch)) out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    else out += ch.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);
  }
  return new RegExp(`^${out}$`, "u");
}

function assertPatternLength(pattern: string) {
  if (Buffer.byteLength(pattern) > DO_PATTERN_LENGTH_LIMIT)
    throw new Error("LIKE or GLOB pattern too complex: SQLITE_ERROR");
}

export function fakeDurableObjectStorage(
  sqlite: Database.Database,
  options: { transactionSync?: boolean } = {},
): CloudflareDurableObjectStorage {
  // `x GLOB p` calls glob(p, x): refuse long patterns like the real thing.
  sqlite.function("glob", { deterministic: true }, (pattern: unknown, value: unknown) => {
    if (pattern === null || value === null) return null;
    const p = String(pattern);
    assertPatternLength(p);
    return globRegExp(p).test(String(value)) ? 1 : 0;
  });
  // `x LIKE p [ESCAPE e]` calls like(p, x[, e]): the same limit.
  sqlite.function("like", { deterministic: true, varargs: true }, (...args: unknown[]) => {
    const [pattern, value, escape] = args;
    if (pattern === null || value === null || escape === null) return null;
    const p = String(pattern);
    assertPatternLength(p);
    return likeRegExp(p, escape === undefined ? undefined : String(escape)).test(String(value))
      ? 1
      : 0;
  });
  const sql: CloudflareSqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> {
      if (/^\s*(BEGIN|SAVEPOINT|RELEASE|ROLLBACK|COMMIT)\b/i.test(query)) {
        throw new Error(
          "To execute a transaction, please use the state.storage.transaction() API instead.",
        );
      }
      assertSqlParameterLimit(query);
      const stmt = sqlite.prepare(query);
      const args = bindings.map(toSqlite);
      let rows: T[] = [];
      let rowsWritten = 0;
      if (stmt.reader) {
        rows = (stmt.all(...args) as T[]).map(fromSqlite);
      } else {
        const info = stmt.run(...args);
        rowsWritten = info.changes * 3; // pretend index writes inflate the count
      }
      const columnNames = stmt.reader ? stmt.columns().map((c) => c.name) : [];
      const iterator = rows[Symbol.iterator]();
      const cursor: SqlStorageCursor<T> = {
        toArray: () => [...iterator],
        one: () => {
          const all = [...iterator];
          if (all.length !== 1) throw new Error(`Expected exactly one row, got ${all.length}`);
          return all[0];
        },
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        columnNames,
        rowsRead: rows.length,
        rowsWritten,
        raw<U extends SqlStorageValue[]>() {
          const values = [...iterator].map((r) => columnNames.map((c) => r[c])) as U[];
          return Object.assign(values[Symbol.iterator](), { toArray: () => values });
        },
      };
      return cursor;
    },
  };
  const storage: CloudflareDurableObjectStorage = { sql };
  if (options.transactionSync !== false) {
    storage.transactionSync = <T>(closure: () => T) => sqlite.transaction(closure)();
  }
  return storage;
}
