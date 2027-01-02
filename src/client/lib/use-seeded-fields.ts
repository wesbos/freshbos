import { useCallback, useEffect, useRef, useState } from "react";
import type { SetStateAction } from "react";

type Fields = Record<string, unknown>;

/**
 * Merges a newly loaded record (`seed`) into what the form shows now (`current`).
 *
 * A field takes the loaded value only when the person hasn't changed it since the last load
 * (`current` still equals `baseline`), or when it still holds exactly what was last saved
 * (`submitted`), so the server's stored form of a saved value shows. Anything typed since then
 * stays: a refetch that lands mid-typing must never throw it away (#1598).
 */
export function reseedFields<T extends Fields>(
  current: T,
  baseline: T,
  seed: T,
  submitted: Partial<T> | null,
): T {
  let changed = false;
  const next = { ...current };
  for (const key of Object.keys(seed) as Array<keyof T>) {
    const untouched = Object.is(current[key], baseline[key]);
    const asSaved =
      submitted !== null && key in submitted && Object.is(current[key], submitted[key]);
    if ((untouched || asSaved) && !Object.is(current[key], seed[key])) {
      next[key] = seed[key];
      changed = true;
    }
  }
  return changed ? next : current;
}

/**
 * Form state seeded from a loaded record that keeps the person's edits when the record reloads
 * (after a save, or when the full record arrives after the panel opened with a list row).
 *
 * - `initial`: the values to show before `seed` loads (for example from the list row).
 * - `seed`: the loaded record's values, or null while loading. Memoize it on the query data.
 * - `recordKey`: the record's id. A different id starts over from `initial`/`seed`.
 *
 * Call `markSubmitted(values)` with what a save sends, so fields still holding those values pick up
 * the stored form when the saved record comes back.
 */
export function useSeededFields<T extends Fields>(initial: T, seed: T | null, recordKey: string) {
  const [values, setValues] = useState<T>(() => seed ?? initial);
  const baseline = useRef<T>(seed ?? initial);
  const submitted = useRef<Partial<T> | null>(null);
  const key = useRef(recordKey);

  useEffect(() => {
    if (key.current !== recordKey) {
      key.current = recordKey;
      submitted.current = null;
      const fresh = seed ?? initial;
      baseline.current = fresh;
      setValues(fresh);
      return;
    }
    if (!seed) return;
    const base = baseline.current;
    const sent = submitted.current;
    baseline.current = seed;
    setValues((current) => reseedFields(current, base, seed, sent));
    // `initial` is only read when the record changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed, recordKey]);

  const setField = useCallback(
    <K extends keyof T>(name: K, value: SetStateAction<T[K]>) =>
      setValues((current) => {
        const next =
          typeof value === "function" ? (value as (prev: T[K]) => T[K])(current[name]) : value;
        return Object.is(next, current[name]) ? current : { ...current, [name]: next };
      }),
    [],
  );

  const markSubmitted = useCallback((sent: Partial<T>) => {
    submitted.current = sent;
  }, []);

  return { values, setField, markSubmitted };
}
