/**
 * What someone has asked for and not saved: changes to a stage's documents, to production's flags, to
 * who may open an app. It outlives the page it was asked on, and this tab keeps it through a reload.
 * It's one person's: signing out forgets it, and so does someone else signing in here.
 */
import { UpdateFlagRequest } from '@ericminassian/platform-core';
import { Effect, Option, Schema } from 'effect';
import { Command } from 'effect/ui';
import { AccessDraft } from '#domain/access';
import { Change } from '#domain/change';
import { counted, inSentence } from '#domain/format';
import { FormState } from '../features/form/state.ts';

/** What's typed on a document and not queued yet, as its panel has it: in its form, or its JSON. */
export const Typing = Schema.Struct({
  form: Schema.NullOr(
    Schema.Struct({ from: Schema.Record(Schema.String, Schema.Unknown), state: FormState }),
  ),
  json: Schema.NullOr(Schema.Struct({ text: Schema.String, problem: Schema.NullOr(Schema.String) })),
});
export type Typing = typeof Typing.Type;
/** Which document's it is. */
export const typingKey = (place: string, collection: string, id: string): string =>
  `${place}/${collection}/${id}`;

/** Each collection's changes, oldest first. */
export const DocumentsQueued = Schema.Record(Schema.String, Schema.Array(Change));
export type DocumentsQueued = typeof DocumentsQueued.Type;

/**
 * Each flag's change, by its name. It's what someone asked for, not what's left of it: a flag another
 * person has set to the same thing since has nothing left to change (`left` in
 * `features/flags/settings.ts`), so pages count by that.
 */
export const FlagsQueued = Schema.Record(Schema.String, UpdateFlagRequest);
export type FlagsQueued = typeof FlagsQueued.Type;

/** What's queued in one place (`placeOf`). */
const Place = Schema.Struct({
  documents: Schema.optional(DocumentsQueued),
  flags: Schema.optional(FlagsQueued),
  access: Schema.optional(AccessDraft),
});
export const Places = Schema.Record(Schema.String, Place);
export type Places = typeof Places.Type;

/** An app's stage, or the app itself for what all its stages share. */
export const placeOf = (app: string, stage = ''): string => `${app}/${stage}`;

const NO_DOCUMENTS: DocumentsQueued = {};
const NO_CHANGES: ReadonlyArray<Change> = [];
const NO_FLAGS: FlagsQueued = {};

export const documentsIn = (places: Places | undefined, place: string): DocumentsQueued =>
  places?.[place]?.documents ?? NO_DOCUMENTS;
export const changesIn = (
  places: Places | undefined,
  place: string,
  collection: string,
): ReadonlyArray<Change> => documentsIn(places, place)[collection] ?? NO_CHANGES;
export const flagsIn = (places: Places | undefined, place: string): FlagsQueued =>
  places?.[place]?.flags ?? NO_FLAGS;

/** `places` with one place's `part` changed; what's left empty goes. */
const withPart = <K extends keyof typeof Place.Type>(
  places: Places,
  place: string,
  part: K,
  value: (typeof Place.Type)[K],
): Places => {
  const { [part]: _part, ...others } = places[place] ?? {};
  const next = value === undefined || Object.keys(value).length === 0 ? others : { ...others, [part]: value };
  const { [place]: _place, ...rest } = places;
  return Object.keys(next).length === 0 ? rest : { ...places, [place]: next };
};

/**
 * One collection's changes without those on `ids`, and with `changes`: a later one on a document takes the
 * earlier one's place, where that stood.
 */
export const withChanges = (
  places: Places,
  place: string,
  collection: string,
  { ids = [], changes = [] }: { ids?: ReadonlyArray<string>; changes?: ReadonlyArray<Change> },
): Places => {
  const kept = changesIn(places, place, collection).filter((change) => !ids.includes(change.id));
  const next = [...new Map([...kept, ...changes].map((change) => [change.id, change])).values()];
  const { [collection]: _, ...rest } = documentsIn(places, place);
  return withPart(places, place, 'documents', next.length === 0 ? rest : { ...rest, [collection]: next });
};

/** What's asked of a flag now, in place of what was. */
export const withFlag = (places: Places, place: string, flag: string, change: UpdateFlagRequest): Places =>
  withPart(places, place, 'flags', { ...flagsIn(places, place), [flag]: change });

export const withoutFlags = (places: Places, place: string, flags: ReadonlyArray<string>): Places =>
  withPart(
    places,
    place,
    'flags',
    Object.fromEntries(Object.entries(flagsIn(places, place)).filter(([flag]) => !flags.includes(flag))),
  );

export const withAccess = (places: Places, place: string, draft: AccessDraft | null): Places =>
  withPart(places, place, 'access', draft ?? undefined);

/** `later` over `earlier`, a document or a flag at a time. */
export const bothOf = (earlier: Places, later: Places): Places =>
  Object.entries(later).reduce<Places>((places, [place, { documents = {}, flags = {}, access }]) => {
    const withDocuments = Object.entries(documents).reduce(
      (so, [collection, changes]) => withChanges(so, place, collection, { changes }),
      places,
    );
    const withFlags = Object.entries(flags).reduce(
      (so, [flag, change]) => withFlag(so, place, flag, change),
      withDocuments,
    );
    return access === undefined ? withFlags : withAccess(withFlags, place, access);
  }, earlier);

/** What's queued in words, by where it is: `atlas · pr-41`, `2 changes to sources`. */
export const queuedWords = (places: Places): ReadonlyArray<readonly [where: string, what: string]> =>
  Object.entries(places).map(([place, { documents = {}, flags = {}, access }]) => {
    const [app = place, stage = ''] = place.split('/');
    const asked = Object.keys(flags).length;
    return [
      stage === '' ? app : `${app} · ${stage}`,
      inSentence([
        ...Object.entries(documents).map(
          ([collection, changes]) => `${counted(changes.length, 'change')} to ${collection}`,
        ),
        ...(asked === 0 ? [] : [`${counted(asked, 'change')} to flags`]),
        ...(access === undefined ? [] : ['changes to access']),
      ]),
    ];
  });

/** Whose it is goes with it, so it's never read back for anyone else. */
const Kept = Schema.Struct({ login: Schema.String, places: Places });
const KEY = 'console:queued';
const KeptText = Schema.fromJsonString(Kept);

/** What this tab kept for `login`. */
export const readQueued = (login: string): Places => {
  try {
    const text = globalThis.sessionStorage?.getItem(KEY) ?? null;
    const kept = text === null ? undefined : Option.getOrUndefined(Schema.decodeOption(KeptText)(text));
    return kept?.login === login ? kept.places : {};
  } catch {
    // No storage (a private window).
    return {};
  }
};

export const forgetQueued = (): void => {
  try {
    globalThis.sessionStorage?.removeItem(KEY);
  } catch {
    // No storage: nothing was kept.
  }
};

const keepQueued = (kept: typeof Kept.Type): void => {
  if (Object.keys(kept.places).length === 0) return forgetQueued();
  try {
    globalThis.sessionStorage?.setItem(KEY, Schema.encodeSync(KeptText)(kept));
  } catch {
    // Too much for it, or none: it still holds until the tab reloads.
  }
};

export const KeepQueued = Command.make('KeepQueued', { args: Kept.fields }, (kept) =>
  Effect.sync(() => keepQueued(kept)),
);
