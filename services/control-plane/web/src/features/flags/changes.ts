/**
 * Changing a flag, from wherever it's drawn. A preview's changes at once, with Undo; production's is
 * queued, and goes out with the others by one review (`Review.ts`). A control asks for a part of the
 * rules (`{ rollout: 50 }`) and the rest stays as it is, what's queued already included.
 */
import { FlagSummary, PROD_STAGE, UpdateFlagRequest } from '@ericminassian/platform-core';
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { failureMessage } from '#domain/errors';
import { flagsIn, type FlagsQueued, placeOf, type Places } from '../../shell/queued.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkMessage } from '../../shell/WorkKey.ts';
import { focusFromBar } from '../../ui/focus.ts';
import { UpdateFlag } from './commands.ts';
import { changed, doneText, left, says, undoing } from './settings.ts';

export const PROD = StageName.make(PROD_STAGE);

/** Whose flag, and as it's served. */
interface Asked {
  readonly app: AppName;
  readonly stage: StageName;
  readonly flag: FlagSummary;
}

/**
 * What's queued for a flag on production and isn't served yet. An experiment that began since sets
 * the rollout and the variant itself: only the pins are left to change.
 */
export const queuedFor = (flag: FlagSummary, queued: FlagsQueued): UpdateFlagRequest | undefined => {
  const asked = queued[flag.name];
  if (asked === undefined) return undefined;
  if (flag.state.experiment === undefined) return left(flag.state, asked);
  return asked.users === undefined ? undefined : left(flag.state, { users: asked.users });
};

/** The flag with what's asked of it: what its controls show. */
export const askedOf = (flag: FlagSummary, asked: UpdateFlagRequest | null | undefined): FlagSummary =>
  asked === null || asked === undefined ? flag : { ...flag, state: changed(flag.state, asked) };

/** Production's queued flag changes, whichever stage the page is on. */
export const flagsQueued = (places: Places | undefined, app: string): FlagsQueued =>
  flagsIn(places, placeOf(app, PROD_STAGE));

/**
 * What a control of a flag shows: what's queued of it on production, or a preview's change on its way
 * (`asked`), over the flag as it's served.
 */
export const flagNow = (
  { app, stage, flag }: Asked,
  places: Places | undefined,
  asked: UpdateFlagRequest | null,
) => {
  const queued = stage === PROD_STAGE ? queuedFor(flag, flagsQueued(places, app)) : undefined;
  return { queued, state: askedOf(flag, queued ?? asked).state };
};

/** What a component that changes a flag hears back, with its own messages. */
export const flagAnswers = {
  /** Made: `flag` as it was. */
  Changed: { flag: FlagSummary, change: UpdateFlagRequest },
  Refused: { reason: Schema.String },
};
const FlagAnswer = UiSchema.TaggedEnum(flagAnswers);

/**
 * What asking for `change` does. Production's is `queued`, for `Work`; a preview's is `sent`: `asked`
 * is shown until `update` is answered. Neither, when it changes nothing or another is on its way.
 */
export const askFor = (
  on: Asked,
  places: Places | undefined,
  asked: UpdateFlagRequest | null,
  change: UpdateFlagRequest,
) => {
  const { app, stage, flag } = on;
  if (stage === PROD_STAGE) return { queued: queueChange(on, flagsQueued(places, app), change) };
  const next = left(flag.state, change);
  if (next === undefined || asked !== null) return {};
  const update = UpdateFlag.make({ app, stage, flag: flag.name, change: next }).pipe(
    Command.match({
      onSuccess: () => FlagAnswer.Changed({ flag, change: next }),
      onFailure: (failure) => FlagAnswer.Refused({ reason: failureMessage(failure) }),
    }),
    // Once the flags are read anew, so a control never shows what it was in between.
    Command.afterRefetch('5 seconds'),
  );
  return { sent: { asked: next, update } };
};

/**
 * For `Work`: queues `change` over what's queued already; one that puts the flag back as it's served takes it
 * off.
 */
const queueChange = ({ app, flag }: Asked, queued: FlagsQueued, change: UpdateFlagRequest) => {
  const next = left(flag.state, { ...queued[flag.name], ...change });
  const place = placeOf(app, PROD_STAGE);
  return next === undefined
    ? WorkMessage.DroppedFlags({ place, flags: [flag.name] })
    : WorkMessage.QueuedFlag({ place, flag: flag.name, change: next });
};

/** For `Work`: says a preview's flag was changed, and offers what puts it back. */
export const changedOffer = (
  { app, stage }: Asked,
  { flag, change }: { readonly flag: FlagSummary; readonly change: UpdateFlagRequest },
) =>
  WorkMessage.Offered({
    id: `flag:${app}:${stage}:${flag.name}`,
    title: doneText(flag.name, stage, flag.state, change),
    done: `${flag.name} is ${says(flag.state)} again on ${stage}`,
    undo: Undo.ChangesFlag({ app, stage, flag: flag.name, change: undoing(flag.state, change) }),
  });

export const refusedToast = ({ stage, flag }: Asked, { reason }: { readonly reason: string }) => ({
  _tag: 'RequestedAdd' as const,
  toast: {
    id: `flag-refused:${stage}:${flag.name}`,
    title: `Couldn’t change ${flag.name} on ${stage}`,
    description: reason,
    type: 'error',
  },
});

/** The id of a flag's controls on a stage, where focus goes back to once its change is made or dropped. */
export const controlId = (stage: string, name: string): string =>
  `flag-${stage === PROD_STAGE ? PROD_STAGE : 'preview'}-${name}`;

/** Focus to the first control of a flag, once its change is made or dropped. */
export const FocusFlag = Command.make('FocusFlag', { args: { id: Schema.String } }, ({ id }) =>
  focusFromBar(() => document.getElementById(id)),
);
