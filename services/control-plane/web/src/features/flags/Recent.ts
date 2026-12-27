/** What changed lately on an app's flags, whichever flag and stage: the flags' own part of Activity. */
import type { ActivityEvent } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { whoOf } from '#domain/activity';
import { failureOf } from '#domain/errors';
import { agoFormat, momentFormat } from '#domain/format';
import { activityHref, flagHref, Here } from '../../links.ts';
import { ListActivity } from '../../queries/changes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { QuietLink, Section, SkeletonText, StageName } from '../../ui/parts.ts';
import { ActorMark } from '../deployments/parts.ts';
import { flagWords } from './words.ts';

const SHOWN = 6;

/** What a change did, its identifiers in code type. */
export const FlagWords = <M>(h: Html.H<M>, event: ActivityEvent) =>
  h.span
    .class('flag-words')
    .children(
      flagWords(event).map((part, i) =>
        typeof part === 'string'
          ? h.span.key(String(i)).children(part)
          : h.span.key(String(i)).class('mono').children(part.id),
      ),
    );

export const RecentFlagChanges = Html.component({
  name: 'RecentFlagChanges',
  props: Schema.Struct({ app: AppName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) => ({ app: props.app, group: 'flags' as const }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, here } = h.props;
    const result = h.queries.activity;
    const failure = failureOf(result);
    const events = AsyncResult.isSuccess(result) ? result.value.items.slice(0, SHOWN) : undefined;
    // Nothing set yet: the list above says what there is to set.
    if (events !== undefined && events.length === 0) return h.div.class('hidden');
    const when = momentFormat(h.reads.prefs?.utc === true, 'minute');
    const ago = agoFormat(h.reads.prefs?.utc === true);
    const reading = events === undefined && failure === undefined;
    const held = `flags-recent:${app}`;
    return Section(h, {
      title: 'Recent changes',
      note: 'every flag and stage',
      end: [QuietLink(h, activityHref(app, here, { group: 'flags', all: true }), 'Activity')],
      children: [
        h.ol
          .class('flag-recent table-frame')
          .attr('aria-busy', reading ? 'true' : undefined)
          .onMount(HoldsHeights({ key: held, parts: 'li', reading }))
          .children(
            failure !== undefined
              ? h.li.key('failed').children(
                  ErrorState(h, {
                    key: 'failed',
                    props: { title: 'Couldn’t load the changes', failure, inline: true },
                  }),
                )
              : events === undefined
                ? heldRows(held, SHOWN).map((height, i) =>
                    h.li
                      .key(`loading:${i}`)
                      .style(height)
                      .children(
                        h.span.class('flag-mark'),
                        SkeletonText(h, i % 2 === 0 ? 'demo new-ranking on prod' : 'demo search-layout'),
                      ),
                  )
                : events.map((event) =>
                    h.li.key(event.id).children(
                      ActorMark(h, event.actor, event.id),
                      h.span.class('flag-recent-who').children(whoOf(event.actor)),
                      h.span.class('flag-recent-what').children(
                        h.a
                          .class('mono')
                          .attrs({
                            href: flagHref(
                              app,
                              event.stage === undefined
                                ? here
                                : { ...here, stage: event.stage as Here['stage'] },
                              event.target ?? '',
                            ),
                            'data-hit': '',
                          })
                          .children(event.target ?? ''),
                        ...(event.stage === undefined ? [] : [' on ', StageName(h, event.stage)]),
                        FlagWords(h, event),
                      ),
                      h.time
                        .class('flag-recent-when tabular')
                        .attrs({ datetime: event.ts, title: when(event.ts) })
                        .children(ago(event.ts)),
                    ),
                  ),
          ),
      ],
    });
  },
});
