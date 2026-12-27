/**
 * Who may open an app, as it's being changed. A draft is what someone asked for (`jo-marsh` added),
 * not how the lists should be after it: it's made on the access as it's saved by then, so what someone
 * else has changed meanwhile stays.
 */
import { ACCESS_EMAIL_PATTERN, AppAccess } from '@ericminassian/platform-core';
import { Schema } from 'effect';

/** A list's changes: what's put on it, and what's taken off it. */
const ListDraft = Schema.Struct({
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
});
type ListDraft = typeof ListDraft.Type;

export const AccessDraft = Schema.Struct({
  /** `null` is as it's saved. */
  protect: Schema.NullOr(AppAccess.fields.protect),
  members: ListDraft,
  emails: ListDraft,
  /** What's in the address field. */
  typed: Schema.String,
});
export type AccessDraft = typeof AccessDraft.Type;

const UNTOUCHED: ListDraft = { added: [], removed: [] };
export const NO_DRAFT: AccessDraft = { protect: null, members: UNTOUCHED, emails: UNTOUCHED, typed: '' };

export const isNoDraft = ({ protect, members, emails, typed }: AccessDraft): boolean =>
  protect === null &&
  typed === '' &&
  [members, emails].every((list) => list.added.length === 0 && list.removed.length === 0);

/** One more on a list, or one taken off it. */
export const withListed = (
  draft: AccessDraft,
  list: 'members' | 'emails',
  value: string,
  on: boolean,
): AccessDraft => {
  const without = (values: ReadonlyArray<string>) => values.filter((each) => each !== value);
  const { added, removed } = draft[list];
  const [to, from] = on ? [added, removed] : [removed, added];
  // Back as it was, when it's what was just done that's undone.
  const next = from.includes(value) ? without(to) : [...without(to), value];
  return {
    ...draft,
    [list]: on ? { added: next, removed: without(removed) } : { added: without(added), removed: next },
  };
};

const listAfter = (saved: ReadonlyArray<string>, { added, removed }: ListDraft): ReadonlyArray<string> => [
  ...saved.filter((each) => !removed.includes(each)),
  ...added.filter((each) => !saved.includes(each)),
];

/** The address typed and not added, once it is one. */
export const typedAddress = ({ typed }: AccessDraft): string | undefined => {
  const entry = typed.trim().toLowerCase();
  return ACCESS_EMAIL_PATTERN.test(entry) ? entry : undefined;
};

/** The access a draft leaves, made on `saved`. What's typed and not added isn't in it. */
export const accessAfter = (saved: AppAccess, draft: AccessDraft): AppAccess => ({
  protect: draft.protect ?? saved.protect,
  members: listAfter(saved.members, draft.members),
  emails: listAfter(saved.emails, draft.emails),
});
