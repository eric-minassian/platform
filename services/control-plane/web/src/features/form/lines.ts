/** What's about to be sent as the lines of a review: each field, against what it was sent as before. */
import './form.css';
import { excerpt, excerpts } from '#domain/excerpt';
import type { DiffLine } from '../../ui/Diff.ts';

/** The most a review draws: fields, and the characters of one's value. */
const FIELDS = 40;
const VALUE = 1_000;

const textOf = (value: unknown): string => JSON.stringify(value) ?? 'undefined';
const cut = (value: unknown): string => excerpt(textOf(value), VALUE);
/** What a field was and what it is, each cut to where they differ. */
const changedLines = (field: string, was: unknown, now: unknown): ReadonlyArray<DiffLine> => {
  const [before = '', after = ''] = excerpts([textOf(was), textOf(now)], VALUE);
  return [
    { kind: 'removed', field, value: before },
    { kind: 'added', field, value: after },
  ];
};

const fieldsOf = (value: unknown): ReadonlyArray<readonly [string, unknown]> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : undefined;

/**
 * A payload as a diff's lines: against what a run was given, or all of it new. `mark` is what's said
 * of a field that's sent and its schema doesn't name (`unnamedMark`).
 */
export const payloadLines = (
  next: unknown,
  before?: { readonly value: unknown },
  mark: (field: string) => string | undefined = () => undefined,
): { readonly lines: ReadonlyArray<DiffLine>; readonly more: number } => {
  const now = fieldsOf(next);
  const was = before === undefined ? [] : fieldsOf(before.value);
  if (now === undefined || was === undefined) {
    const same = before !== undefined && JSON.stringify(before.value) === JSON.stringify(next);
    return {
      lines:
        before === undefined || same
          ? [{ kind: same ? 'same' : 'added', field: 'payload', value: cut(next) }]
          : changedLines('payload', before.value, next),
      more: 0,
    };
  }
  const lines: DiffLine[] = [];
  const old = new Map(was);
  const fresh = new Map(now);
  for (const field of new Set([...old.keys(), ...fresh.keys()])) {
    const [a, b] = [old.get(field), fresh.get(field)];
    const of: ReadonlyArray<DiffLine> = !old.has(field)
      ? [{ kind: 'added', field, value: cut(b) }]
      : !fresh.has(field)
        ? [{ kind: 'removed', field, value: cut(a) }]
        : JSON.stringify(a) === JSON.stringify(b)
          ? [{ kind: 'same', field, value: cut(b) }]
          : changedLines(field, a, b);
    lines.push(...of.map((line) => (line.kind === 'removed' ? line : { ...line, mark: mark(field) })));
  }
  if (lines.length <= FIELDS) return { lines, more: 0 };
  // What changes comes first where there isn't room for all of it.
  const some = [...lines.filter((l) => l.kind !== 'same'), ...lines.filter((l) => l.kind === 'same')];
  return { lines: some.slice(0, FIELDS), more: lines.length - FIELDS };
};
