/**
 * Retry: everything on screen read again. It's one thing, however many rows say that a read failed:
 * from the first press they all read "Retrying…", until every read has answered, or failed again.
 * `Retry` owns it, above every page, so a row that goes while its read is asked again doesn't end it.
 */
import { Effect, Schema } from 'effect';
import { Command, Component, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { RetryReads } from '../queries/refresh.ts';
import { focusBack, focusHeading } from './focus.ts';
import { Button } from './parts.ts';

export const RetryMessage = UiSchema.TaggedEnum({
  Pressed: {},
  /** Every read asked again has answered, or failed again. */
  Answered: {},
  /** It's been said for long enough to be read. */
  Showed: {},
});
const RECEIVES = ['Pressed'] as const;

/** Whether everything's being asked again. */
export const RetryKey = Component.sharedKey({
  name: 'Retry',
  schema: Schema.Boolean,
  message: RetryMessage,
  receives: RECEIVES,
});

/** Reads that fail at once (nothing answers at all) would take the words away before anyone saw them. */
const Show = Command.make('ShowRetrying', {}, () => Effect.sleep('600 millis'));

/**
 * The page's heading takes focus when what had it went (Retry, once the read it was for has loaded),
 * as it does after a navigation. Without it focus would fall to the body, and Tab would start over.
 * `from`: the id of something that's closing with focus still in it.
 */
export const FocusPage = Command.make(
  'FocusPageAfterRetry',
  { args: { from: Schema.optional(Schema.String) } },
  ({ from }) =>
    Effect.suspend(() => {
      const document = globalThis.document;
      if (document === undefined) return Effect.void;
      return focusBack(
        document,
        () => {
          const main = document.getElementById('main');
          const heading = main?.querySelector('h1');
          if (heading === null || heading === undefined) return main;
          focusHeading(heading);
          return null;
        },
        from === undefined ? undefined : (document.getElementById(from) ?? undefined),
      );
    }),
);

export const Retry = Html.component({
  name: 'Retry',
  model: Schema.Struct({ asking: Schema.Boolean, showing: Schema.Boolean }),
  message: RetryMessage,
  shares: {
    key: RetryKey,
    value: ({ model }) => model.asking || model.showing,
    schema: Schema.Boolean,
    receives: RECEIVES,
  },
  restore: false,
}).make({
  init: () => ({ asking: false, showing: false }),
  update: {
    Pressed: ($) =>
      $.model.asking || $.model.showing
        ? $.model
        : $.evolve({ asking: true, showing: true }).run(
            RetryReads.make().pipe(
              Command.map(() => RetryMessage.Answered()),
              Command.afterRefetch('20 seconds'),
            ),
            Show.make().pipe(Command.map(() => RetryMessage.Showed())),
          ),
    Answered: ($) => $.evolve({ asking: false }).run(FocusPage.make({}).pipe(Command.asNoop)),
    Showed: ($) => $.evolve({ showing: false }),
  },
});

/** The button that retries, wherever a failed read is said. */
export const RetryButton = Html.component({
  name: 'RetryButton',
  props: Schema.Struct({
    /** `inline`: in the line of text that says what failed. */
    look: Schema.optional(Schema.Literals(['button', 'inline'])),
    size: Schema.optional(Schema.Literals(['s', 'xs'])),
    /** The read is being asked again already, by a refresh. */
    waiting: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({ Clicked: {} }),
  reads: { retrying: { owner: RetryKey, optional: true } },
}).make({
  init: () => null,
  update: { Clicked: ($) => $.send(RetryKey, RetryMessage.Pressed()) },
  view: (h) => {
    const { look = 'button', size, waiting } = h.props;
    const busy = waiting === true || h.reads.retrying === true;
    // Busy, not disabled: a disabled button would drop the focus it has.
    const button =
      look === 'inline'
        ? h.button.class('btn-inline').attrs({ type: 'button', 'aria-disabled': busy ? 'true' : undefined })
        : Button(h, { size, icon: 'refresh-cw', spinning: busy, disabled: busy });
    return button
      .attr('aria-busy', busy ? 'true' : undefined)
      .on('click', () => (busy ? undefined : { _tag: 'Clicked' as const }))
      .children(busy ? 'Retrying…' : 'Retry');
  },
});
