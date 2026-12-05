/**
 * Reads the API didn't answer, said once in the top bar's own row: a control
 * that opens the list of them by name ("Traffic", "Deployments"), with one
 * Retry. On a phone the control is its amber icon alone; nothing is ever
 * inserted into the page's flow, so a failure never pushes the page down. Its
 * root is the bar's spacer, so the control takes free room and moves nothing in
 * the bar either.
 */
import { Effect, Schema, Stream } from 'effect';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import { timeFormat } from '#domain/time';
import { ApiStatus } from '../api/ApiActivity.ts';
import { RetryReads } from '../queries/refresh.ts';
import { Icon } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { ConsoleKey } from './ConsoleKey.ts';
import { focusBack } from './focus.ts';

export const ReadsNoticeMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ClickedRetry: {},
  /** Every read Retry asked again has answered, or failed again. */
  AnsweredRetry: {},
  /** ...and nothing else is still loading, so the status says how it went. */
  SettledRetry: {},
  SettledPopover: { open: Schema.Boolean },
  /** Reads failed and the control is drawn. */
  Showed: {},
  /** The failing reads answered, or another page forgot them: the control has gone. */
  Cleared: {},
  /** A read failed after Retry had loaded them all. */
  FailedAgain: {},
});

/** What failed, as the control says it: its visible label on a desktop, its name everywhere. */
export const noticeLabel = (status: ApiStatus): string => {
  if (status.failing === 'offline') return "Can't reach the platform";
  const n = status.reads.length;
  return n === 0 ? 'Some reads failed' : `${n} ${n === 1 ? 'read' : 'reads'} failed`;
};

/** What a screen reader hears once Retry has loaded every read. */
export const RECOVERED = 'Reads loaded';

const POPUP_ID = 'reads-notice-list';

/**
 * The page's heading takes focus once the control has gone (Retry loaded everything), as it does
 * after a navigation (focusable by script only, drawn with no ring), when focus was on the control
 * or in its list. Without it focus would fall to the body with them, and Tab would start over.
 */
export const FocusPage = Command.make('FocusPageAfterRetry', {}, () =>
  Effect.suspend(() => {
    const document = globalThis.document;
    if (document === undefined) return Effect.void;
    return focusBack(
      document,
      () => {
        const main = document.getElementById('main');
        const heading = main?.querySelector('h1');
        if (heading === null || heading === undefined) return main;
        heading.setAttribute('tabindex', '-1');
        return heading;
      },
      document.getElementById(POPUP_ID) ?? undefined,
    );
  }),
);

/** Retry: asking the reads again, with all of them answered, or neither. */
const RetryPhase = Schema.Literals(['idle', 'asking', 'answered']);

const once = (name: string, message: typeof ReadsNoticeMessage.Type) =>
  Subscription.make(name, Stream.make(message));
const settled = once('settled', ReadsNoticeMessage.SettledRetry());
const showed = once('showed', ReadsNoticeMessage.Showed());
const cleared = once('cleared', ReadsNoticeMessage.Cleared());
const failedAgain = once('failedAgain', ReadsNoticeMessage.FailedAgain());

/**
 * Always in the bar, so its live region is there before anything is said in it: a screen reader
 * hears a failure as it lands, what's still failing after each Retry, and that Retry loaded them.
 */
export const ReadsNotice = Html.component({
  name: 'ReadsNotice',
  props: Schema.Struct({ status: ApiStatus }),
  model: Schema.Struct({
    open: Schema.Boolean,
    retry: RetryPhase,
    /** The failure Retry was pressed on: the list still shows it while it fades out after a Retry that loaded everything. */
    retried: Schema.NullOr(ApiStatus),
    /** Retry loaded every read: said until a read fails again. */
    recovered: Schema.Boolean,
    /** The control is drawn. */
    shown: Schema.Boolean,
  }),
  message: ReadsNoticeMessage,
  reads: { prefs: ConsoleKey },
  restore: false,
}).make({
  init: () => ({ open: false, retry: 'idle', retried: null, recovered: false, shown: false }),
  subscriptions: ({ model, props }) => {
    const failing = props.status.failing !== null;
    return [
      // Retry's refetch ends as its own reads answer; the status settles once nothing is loading.
      model.retry === 'answered' && !props.status.busy && settled,
      failing && !model.shown && showed,
      !failing && model.shown && model.retried === null && cleared,
      failing && model.recovered && failedAgain,
    ];
  },
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    // The list stays open while the reads go again, so focus stays on Retry and what's still
    // failing is read in place.
    ClickedRetry: ($) =>
      $.model.retry !== 'idle'
        ? $.model
        : $.evolve({ retry: 'asking', retried: $.props.status, recovered: false }).run(
            RetryReads.make().pipe(
              Command.map(() => ReadsNoticeMessage.AnsweredRetry()),
              Command.afterRefetch('20 seconds'),
            ),
          ),
    AnsweredRetry: ($) => $.evolve({ retry: 'answered' }),
    SettledRetry: ($) =>
      $.props.status.failing !== null
        ? $.evolve({ retry: 'idle', retried: null })
        : // Everything answered: the list closes (still drawn as it was while it fades) and the
          // page takes focus. A list already closed has nothing to fade.
          $.evolve({
            retry: 'idle',
            open: false,
            recovered: true,
            retried: $.model.open ? $.model.retried : null,
          }).run(FocusPage.make().pipe(Command.asNoop)),
    SettledPopover: ($, { open }) => (open ? $.model : $.evolve({ retried: null })),
    Showed: ($) => $.evolve({ shown: true }),
    // A list left open as the reads answered by themselves (a refresh) is closed, not reopened by the
    // next failure.
    Cleared: ($) => $.evolve({ shown: false, open: false }).run(FocusPage.make().pipe(Command.asNoop)),
    FailedAgain: ($) => $.evolve({ recovered: false }),
  },
  view: (h, model) => {
    const failing = h.props.status.failing !== null;
    // The failure drawn: what's failing now, or what was while the list fades out.
    const status = failing ? h.props.status : model.retried;
    const retrying = model.retry !== 'idle';
    // Emptied while Retry runs, so the same words after it are said again. A polite live region,
    // not a `status`: it's in the bar on every page, and a toast is the page's status.
    const said = retrying ? '' : failing ? noticeLabel(h.props.status) : model.recovered ? RECOVERED : '';
    const live = h.span
      .key('said')
      .class('sr-only')
      .attrs({ 'aria-live': 'polite', 'aria-atomic': 'true' })
      .children(said);
    if (status === null) return h.span.class('reads-notice').children(live);
    const label = noticeLabel(status);
    const asOf =
      status.dataFrom === null
        ? null
        : `as of ${timeFormat(h.reads.prefs.utc, { hour: '2-digit', minute: '2-digit' })(status.dataFrom)}`;
    const named = asOf === null ? label : `${label}, ${asOf}`;
    return h.span.class('reads-notice').children(
      live,
      Popover(h, {
        key: 'reads',
        props: {
          open: model.open,
          align: 'end',
          side: 'bottom',
          sideOffset: 6,
          collisionPadding: 8,
          id: POPUP_ID,
          // Closing on a Retry that loaded everything, focus goes to the page (`FocusPage`): the
          // trigger goes with the list.
          finalFocus: failing,
        },
        onEmit: {
          RequestedOpen: () => ReadsNoticeMessage.RequestedOpen(),
          RequestedClose: () => ReadsNoticeMessage.RequestedClose(),
          Settled: ({ open }) => ReadsNoticeMessage.SettledPopover({ open }),
        },
        view: (popover) =>
          h.span.class('contents').children(
            popover
              .trigger({
                element: h.button.class('btn reads-notice-trigger').attrs({
                  type: 'button',
                  'aria-label': named,
                  title: named,
                }),
              })
              .children(
                Icon(h, 'status-warning', 's'),
                h.span
                  .class('reads-notice-label')
                  .attr('aria-hidden', 'true')
                  .children(label, asOf === null ? null : ` · ${asOf}`),
              ),
            popover.portal(h.div)?.children(
              popover.positioner(h.div).children(
                popover.popup(h.div.class('pop reads-pop')).children(
                  popover.title(h.h2.class('reads-pop-title')).children(label),
                  asOf === null
                    ? null
                    : popover.description(h.p.class('reads-pop-note')).children(`What's shown is ${asOf}.`),
                  status.reads.length === 0
                    ? null
                    : h.ul
                        .class('reads-pop-list')
                        .attr('aria-label', "Couldn't load")
                        .children(
                          status.reads.map((name) =>
                            h.li.key(name).children(Icon(h, 'status-warning', 's'), h.span.children(name)),
                          ),
                        ),
                  h.div.class('reads-pop-actions').children(
                    // Busy, not disabled: a disabled button would drop the focus it has.
                    popover
                      .initialFocus(
                        Button(h, { size: 's', icon: 'refresh', spinning: retrying, disabled: retrying }),
                      )
                      .attr('aria-busy', retrying ? 'true' : undefined)
                      .on('click', ReadsNoticeMessage.ClickedRetry())
                      .children(retrying ? 'Retrying…' : 'Retry'),
                  ),
                ),
              ),
            ),
          ),
      }),
    );
  },
});
