/** What differs between two JSON values, field by field, as an activity event lists it. */
import type { ActivityChange } from '@ericminassian/platform-core';
import { Equal, Predicate } from 'effect';

const isRecord = (v: unknown): v is Record<string, unknown> => Predicate.isObject(v) && !Array.isArray(v);

/**
 * The fields that differ (pure): `prefs.digest` from `daily` to `off`. Objects are gone through when
 * both sides have them; anything else is one value, whole. A side that's missing has no value.
 */
export function changesBetween(before: unknown, after: unknown, path = ''): ActivityChange[] {
  if (Equal.equals(before, after)) return [];
  if (isRecord(before) && isRecord(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((field) =>
      changesBetween(before[field], after[field], path ? `${path}.${field}` : field),
    );
  }
  return [
    {
      path,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    },
  ];
}

/** JSON with object keys sorted: two values with the same one are the same. */
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_key, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b)))
      : value,
  );
