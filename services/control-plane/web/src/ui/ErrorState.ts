/**
 * A read that failed, said the one way every page and card says it, in place
 * of what it would have shown: what couldn't be loaded ("Couldn't load the
 * apps"), why in plain words, and Retry, which reads everything on screen
 * again (`Retry.ts`). An answer this console can't read would come back the same, so it
 * offers Reload instead, for the console the platform serves now. The API's
 * status code stays out of the sentence, in its tooltip. Amber, as the top
 * bar's "Some reads failed" is: a read that failed is a warning about what's
 * shown, not an error in the app.
 *
 * A failure takes one of three sizes, by how much of the screen its read fills:
 *
 * 1. The page's: `ErrorState` alone, an empty state's shape and never in a
 *    card, when the one read a page is about failed (an issue, a flag, the
 *    map) and there's nothing else to show.
 * 2. A card's or a list's: `ErrorState` with `inline`. In a card it's one row
 *    in the body, which keeps its height (`height`, or the body's own room): a
 *    chart (charts' `ChartFailed`), a breakdown. A list says it where its first
 *    row would be, in the list's own frame, a page's only list too.
 * 3. A figure's or a cell's: `Unread` or `UnreadCell`, "—" where the value
 *    would be. The row of the card or page that read it says why and offers
 *    Retry, once.
 *
 * One read that failed says so once, at the size of what it fills; and a list
 * whose read failed is never also empty: its failure is drawn instead of its
 * empty state, not beside it.
 */
import { absurd, Effect, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip } from 'effect/ui/kit';
import { ApiFailure } from '#domain/errors';
import { isUnreadable } from '../api/ConsoleClient.ts';
import { Icon } from './Icon.ts';
import { Button } from './parts.ts';
import { RetryButton } from './Retry.ts';

/** Why a read failed, for a person: no status codes. */
export const failureReason = (failure: ApiFailure | undefined): string => {
  if (failure === undefined) return 'Something went wrong reading it.';
  switch (failure.kind) {
    case 'unreachable':
      return 'Couldn’t reach the platform. Check your connection.';
    case 'server':
      return 'The platform ran into a problem. Try again in a moment.';
    case 'unauthenticated':
      return 'Your session ended. Sign in again.';
    // The API's own words: it says what was missing or refused.
    case 'not_found':
    case 'refused':
    case 'invalid':
      return failure.message;
    default:
      return absurd<string>(failure.kind);
  }
};

/** The details a tooltip keeps: the status the API answered with. */
const detailOf = (failure: ApiFailure | undefined): string | undefined =>
  failure?.status === undefined ? undefined : `HTTP ${failure.status}`;

/** Loads the console again, as the browser's reload does. */
export const ReloadConsole = Command.make('ReloadConsole', {}, () =>
  Effect.sync(() => globalThis.location?.reload()),
);

const ErrorStateMessage = UiSchema.TaggedEnum({ ClickedRetry: {}, ClickedReload: {} });

/** `Retried`: Retry was pressed on a row whose read its card asks again itself (`own`). */
export const ErrorStateEvents = UiSchema.TaggedEnum({ Retried: {} });

export const ErrorState = Html.component({
  name: 'ErrorState',
  props: Schema.Struct({
    /** What couldn't be loaded, as a title: "Couldn't load the apps". */
    title: Schema.String,
    failure: Schema.optional(ApiFailure),
    /** A card's: a row inside it, rather than a block in place of the page's body. */
    inline: Schema.optional(Schema.Boolean),
    /** The room a card's body takes loaded, px: an inline row sits in the middle of it, so the card keeps its height. */
    height: Schema.optional(Schema.Finite),
    /** An inline row in a line with padding of its own (a card's footer): none of its own. */
    flush: Schema.optional(Schema.Boolean),
    /** The read is being asked again. */
    waiting: Schema.optional(Schema.Boolean),
    /**
     * Its card asks the read again itself (`Retried`): a list's next page, which reading everything
     * on screen again wouldn't load.
     */
    own: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: ErrorStateMessage,
  events: ErrorStateEvents,
}).make({
  init: () => null,
  update: {
    ClickedRetry: ($) => $.emit(ErrorStateEvents.Retried()),
    ClickedReload: ($) => $.run(ReloadConsole.make().pipe(Command.asNoop)),
  },
  view: (h) => {
    const { title, failure, inline, height, flush, waiting } = h.props;
    const reload = isUnreadable(failure);
    const again =
      reload || h.props.own
        ? (inline
            ? h.button.class('btn-inline').attr('type', 'button')
            : Button(h, { size: 's', icon: 'refresh-cw' })
          )
            .on('click', reload ? ErrorStateMessage.ClickedReload() : ErrorStateMessage.ClickedRetry())
            .children(reload ? 'Reload' : 'Retry')
        : RetryButton(h, {
            key: 'retry',
            props: { size: 's', ...(inline ? { look: 'inline' } : {}), ...(waiting ? { waiting } : {}) },
          });
    if (inline) {
      return h.div
        .class('error-row', height !== undefined && 'content-center justify-center', flush && 'p-0')
        .attr('role', 'alert')
        .style(height === undefined ? {} : { minHeight: `${height}px` })
        .children(
          Icon(h, 'triangle-exclamation-point', 's'),
          // The title and Retry run as one line of text beside the icon: where it wraps (a phone's
          // chart), it wraps under itself, and the icon stays on its first line.
          h.span.class('error-row-body').children(
            h.span
              .class('error-row-text')
              .attr('title', [failureReason(failure), detailOf(failure)].filter(Boolean).join(' · '))
              .children(title),
            h.span.class('sr-only').children(`. ${failureReason(failure)}`),
            again,
          ),
        );
    }
    return h.div
      .class('empty')
      .attr('role', 'alert')
      .children(
        h.span.class('empty-icon').attr('data-tone', 'warn').children(Icon(h, 'triangle-exclamation-point')),
        h.p.class('empty-title').children(title),
        h.div.class('empty-body').attr('title', detailOf(failure)).children(failureReason(failure)),
        h.div.class('empty-action').children(again),
      );
  },
});

const UnreadMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} });

/**
 * A figure whose read failed: "—" where the value would be, which says what failed ("Couldn't load
 * the visitors") on hover and keyboard focus, as a `Term` explains itself, and to a screen reader as
 * the value. A tile or a figure stands apart from the row that says why, so its "—" says it too.
 */
const UnreadFigure = Html.component({
  name: 'Unread',
  props: Schema.Struct({ title: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: UnreadMessage,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const { title } = h.props;
    return Tooltip(h, {
      props: { open: model.open, side: 'top', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => UnreadMessage.RequestedOpen(),
        RequestedClose: () => UnreadMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span
          .class('contents')
          .children(
            tooltip
              .trigger(h.button.class('unread').attr('type', 'button'))
              .children(
                h.span.attr('aria-hidden', 'true').children('—'),
                h.span.class('sr-only').children(title),
              ),
            tooltip
              .positioner(h.div.class('tip-positioner'))
              .children(tooltip.popup(h.div.class('tip').attr('aria-hidden', 'true')).children(title)),
          ),
    });
  },
});

/**
 * A figure or a tile whose read failed (see `UnreadFigure`). `key` tells it from the view's other
 * figures, which often failed with the same read: "runs", "visitors".
 */
export const Unread = <M>(h: Html.H<M>, title: string, key: string) =>
  UnreadFigure(h, { key: `unread:${key}`, props: { title } });

/**
 * A cell of a row whose read failed: "—", what failed for a screen reader and on hover. Not a stop
 * for the keyboard: its rows are many, and the failure row of their card, just above, says why.
 */
export const UnreadCell = <M>(h: Html.H<M>, title: string) =>
  h.span
    .attr('title', title)
    .children(h.span.attr('aria-hidden', 'true').children('—'), h.span.class('sr-only').children(title));
