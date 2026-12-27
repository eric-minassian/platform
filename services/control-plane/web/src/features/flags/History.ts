/**
 * A flag's history on every stage: who changed it, where and to what, newest first, and the way back
 * from each change that still has one. A preview's is put back at once, with Undo; production's is
 * reviewed.
 */
import { ActivityEvent, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { activityLines, whoOf } from '#domain/activity';
import { failureMessage, failureOf } from '#domain/errors';
import { agoFormat, momentFormat } from '#domain/format';
import { activityHref, Here } from '../../links.ts';
import { ListActivity, RevertActivity } from '../../queries/changes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { Badge, Button, QuietLink, Section, SkeletonText, StageName } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { RevertDiff } from '../activity/Opened.ts';
import { ActorMark } from '../deployments/parts.ts';
import { FocusFlag, PROD } from './changes.ts';
import { FlagWords } from './Recent.ts';

const HistoryMessage = UiSchema.TaggedEnum({
  ClickedMore: {},
  ClickedRevert: { id: Schema.String },
  ClosedReview: {},
  Confirmed: {},
  /** `by`: the change it made, which Undo reverts in turn; none after a review. */
  Reverted: { stage: Schema.String, by: Schema.NullOr(Schema.String) },
  Refused: { reason: Schema.String, asked: Schema.Boolean },
});

const HISTORY_ID = 'flag-history';

export const FlagHistory = Html.component({
  name: 'FlagHistory',
  props: Schema.Struct({ app: AppName, here: Here, flag: Schema.String }),
  model: Schema.Struct({
    /**
     * The change of production's whose revert is asked about, itself: the list may be read again
     * without it before it's agreed to. Kept while the question closes.
     */
    asking: Schema.NullOr(Schema.Struct({ change: ActivityEvent, open: Schema.Boolean })),
    /** The preview's change being put back. */
    reverting: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: HistoryMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true }, work: { owner: WorkKey, optional: true } },
  restore: () => ({ asking: null, reverting: null, error: null }),
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) => ({ app: props.app, group: 'flags' as const, target: props.flag }),
    },
  },
}).make({
  init: () => ({ asking: null, reverting: null, error: null }),
  update: ($, message) => {
    const { app, flag } = $.props;
    const { asking } = $.model;
    const { activity } = $.queries;
    const event = (id: string | undefined) =>
      AsyncResult.isSuccess(activity) ? activity.value.items.find((each) => each.id === id) : undefined;
    const closed = asking === null ? null : { ...asking, open: false };
    const toast = (id: string, title: string, problem?: string) => ({
      _tag: 'RequestedAdd' as const,
      toast: {
        id,
        title,
        type: problem === undefined ? 'success' : 'error',
        ...(problem === undefined ? {} : { description: problem }),
      },
    });
    const revert = (id: string, stage: string, asked: boolean) =>
      RevertActivity.make({ app, id }).pipe(
        Command.match({
          onSuccess: ([made]) => HistoryMessage.Reverted({ stage, by: asked ? null : (made?.id ?? null) }),
          onFailure: (failure) => HistoryMessage.Refused({ reason: failureMessage(failure), asked }),
        }),
        Command.afterRefetch('5 seconds'),
      );
    switch (message._tag) {
      case 'ClickedMore':
        return $.loadMore('activity');
      case 'ClickedRevert': {
        const change = event(message.id);
        if (change === undefined || $.model.reverting !== null) return $.model;
        const stage = change.stage ?? PROD_STAGE;
        return stage === PROD_STAGE
          ? $.evolve({ asking: { change, open: true }, error: null })
          : $.evolve({ reverting: change.id }).run(revert(change.id, stage, false));
      }
      case 'ClosedReview':
        return $.evolve({ asking: closed, error: null });
      case 'Confirmed':
        return asking === null
          ? $.model
          : $.evolve({ error: null }).run(revert(asking.change.id, PROD_STAGE, true));
      case 'Reverted': {
        const title = `Reverted ${flag} on ${message.stage}`;
        const done = $.evolve({ asking: closed, reverting: null });
        return message.by === null
          ? // The button that asked says "Reverted" now: focus goes to the change it made, over it.
            done
              .run(FocusFlag.make({ id: HISTORY_ID }).pipe(Command.asNoop))
              .send(ToastProvider, toast(`flag-reverted:${flag}`, title))
          : done.send(
              WorkKey,
              WorkMessage.Offered({
                id: `activity:${message.by}`,
                title,
                done: `Undid the revert of ${flag}`,
                undo: Undo.Reverts({ app, activity: message.by, stored: false }),
              }),
            );
      }
      case 'Refused':
        return message.asked
          ? $.evolve({ error: message.reason })
          : $.evolve({ reverting: null }).send(
              ToastProvider,
              toast(`flag-reverted:${flag}`, `Couldn’t revert ${flag}`, message.reason),
            );
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, here, flag } = h.props;
    const { activity } = h.queries;
    const failure = failureOf(activity);
    const read = AsyncResult.isSuccess(activity) ? activity.value : undefined;
    const events = read?.items;
    const when = momentFormat(h.reads.prefs?.utc === true, 'minute');
    const ago = agoFormat(h.reads.prefs?.utc === true);
    const asked = model.asking?.change;
    const kept = `flag-history:${app}/${flag}`;
    return Section(h, {
      title: 'History',
      end: [QuietLink(h, activityHref(app, here, { group: 'flags', q: flag, all: true }), 'Activity')],
      children: [
        events === undefined && failure !== undefined
          ? ErrorState(h, {
              key: 'failed',
              props: { title: 'Couldn’t load the history', failure, inline: true },
            })
          : events !== undefined && events.length === 0
            ? h.p
                .key('none')
                .class('flag-exp-line')
                // A page ends after so many of the app's flag changes, whether or not any was to this one.
                .children(read?.more._tag === 'End' ? 'No changes yet.' : 'No recent changes.')
            : h.ol
                .key('events')
                .class('flag-history')
                .id(HISTORY_ID)
                .attr('aria-busy', events === undefined ? 'true' : undefined)
                .onMount(HoldsHeights({ key: kept, parts: ':scope > li', reading: events === undefined }))
                .children(
                  events === undefined
                    ? heldRows(kept, 3).map((room, i) =>
                        h.li
                          .key(`loading:${i}`)
                          .style(room)
                          .children(
                            h.span.class('flag-mark'),
                            h.div.children(
                              h.div
                                .class('flag-history-head')
                                .children(SkeletonText(h, 'jo-marsh pr-41 6h ago')),
                              h.div.class('flag-history-what').children(SkeletonText(h, 'off → on for 25%')),
                            ),
                          ),
                      )
                    : events.map((event) =>
                        h.li.key(event.id).children(
                          ActorMark(h, event.actor, event.id),
                          h.div.children(
                            h.div.class('flag-history-head').children(
                              h.b.class('truncate').children(whoOf(event.actor)),
                              event.stage === undefined ? null : StageName(h, event.stage),
                              h.time
                                .class('tabular')
                                .attrs({ datetime: event.ts, title: when(event.ts) })
                                .children(ago(event.ts)),
                            ),
                            h.div.class('flag-history-what').children(
                              FlagWords(h, event),
                              event.revert === 'reverted'
                                ? Badge(h, 'Reverted')
                                : event.revert === 'available' && activityLines(event, true).length > 0
                                  ? Button(h, {
                                      size: 'xs',
                                      variant: 'link',
                                      disabled: model.reverting === event.id,
                                    })
                                      .attr(
                                        'aria-label',
                                        `Revert the change by ${whoOf(event.actor)}, ${ago(event.ts)}`,
                                      )
                                      .on('click', HistoryMessage.ClickedRevert({ id: event.id }))
                                      .children('Revert')
                                  : null,
                            ),
                          ),
                        ),
                      ),
                ),
        read === undefined
          ? null
          : ShowMore(h, {
              list: HISTORY_ID,
              count: read.items.length,
              more: read.more,
              noun: 'more changes',
              text: read.items.length === 0 ? 'Look further back' : 'Show older',
              onMore: HistoryMessage.ClickedMore(),
            }),
        asked === undefined
          ? null
          : ReviewDialog(h, {
              key: 'revert',
              open: model.asking?.open === true,
              title: `Revert ${flag}`,
              where: { app, stage: PROD },
              target: ['flag ', h.span.class('mono').children(flag)],
              body: [RevertDiff(h, asked)],
              confirmLabel: 'Revert',
              running: h.isRunning(RevertActivity),
              error: model.error,
              onConfirm: HistoryMessage.Confirmed(),
              onClose: HistoryMessage.ClosedReview(),
            }),
      ],
    });
  },
});
