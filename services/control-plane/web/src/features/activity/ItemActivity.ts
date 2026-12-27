/**
 * What changed one thing: the activity of a collection, a store or a job, on
 * the item's own Activity tab, newest first. Each links to the change on the
 * Activity page, where it can be read in full and reverted.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { agoFormat, momentFormat } from '#domain/format';
import { activityHref, Here } from '../../links.ts';
import { ListActivity } from '../../queries/changes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { EmptyState, Skeleton } from '../../ui/parts.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { ActivityRow } from './ActivityLine.ts';

const ItemActivityMessage = UiSchema.TaggedEnum({ ClickedMore: {} });

export const ItemActivity = Html.component({
  name: 'ItemActivity',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    /** What was changed: its name, or `items/` for everything in it. */
    target: Schema.String,
    /** When nothing has changed: "Uploads and deletions are listed here." */
    empty: Schema.String,
  }),
  model: Schema.Null,
  message: ItemActivityMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) => ({ app: props.app, stage: props.stage, target: props.target }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.loadMore('activity'),
  view: (h) => {
    const { app, stage, here, target } = h.props;
    const held = `item-activity:${app}/${stage}/${target}`;
    const result = h.queries.activity;
    const failure = failureOf(result);
    if (!AsyncResult.isSuccess(result))
      return failure === undefined
        ? h.ul
            .class('activity')
            .attrs({ 'aria-busy': 'true', 'aria-label': 'Changes' })
            .children(
              heldRows(held, 3).map((room, at) =>
                h.li
                  .key(String(at))
                  .class('activity-row')
                  .style(room)
                  .children(
                    h.div
                      .class('activity-main')
                      .children(
                        Skeleton(h, 'size-3.5'),
                        Skeleton(h, `h-2.5 ${['w-72', 'w-56', 'w-80'][at % 3]}`),
                      ),
                  ),
              ),
            )
        : ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the activity', failure, inline: true },
          });
    const { items, more } = result.value;
    const further = ShowMore(h, {
      list: h.id('list'),
      count: items.length,
      more,
      noun: 'more changes',
      text: items.length === 0 ? 'Look further back' : 'Show older',
      onMore: ItemActivityMessage.ClickedMore(),
    }).key('more');
    if (items.length === 0)
      return h.div.key('changes').children(
        h.div
          .key('none')
          .onMount(HoldsHeights({ key: held, parts: ':scope > *' }))
          .children(
            EmptyState(h, {
              icon: 'clock-arrow-up',
              // A page ends after so many changes of the app, whether or not any was to this.
              title: more._tag === 'End' ? 'No changes yet' : 'No recent changes',
              children: [h.props.empty],
            }),
          ),
        further,
      );
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const ago = agoFormat(h.reads.prefs.utc);
    return h.div.key('changes').children(
      h.ul
        .key('list')
        .class('activity')
        .id(h.id('list'))
        .onMount(HoldsHeights({ key: held, parts: ':scope > *' }))
        .attr('aria-label', 'Changes')
        .children(
          items.map((event) =>
            ActivityRow(h, event, {
              href: activityHref(app, here, { q: target, item: event.id }),
              ago,
              when,
              icon: true,
            }),
          ),
        ),
      further,
    );
  },
});
