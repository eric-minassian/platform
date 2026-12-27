/** The last things changed on the stage, each opening what it changed. */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { fmtDateTime, relShort } from '#domain/format';
import { activityHref, Here } from '../../links.ts';
import { ListActivity } from '../../queries/changes.ts';
import { QuietLink } from '../../ui/parts.ts';
import { ActivityLine, activityLink } from '../activity/ActivityLine.ts';
import { ActorMark } from '../deployments/parts.ts';
import { Card, CardFailed, CardList, CardReading } from './Card.ts';

const SHOWN = 5;

export const RecentActivity = Html.component({
  name: 'RecentActivity',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    activity: { query: ListActivity, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here } = h.props;
    const held = `overview-activity:${app}/${stage}`;
    const result = h.queries.activity;
    const events = AsyncResult.isSuccess(result) ? result.value.items.slice(0, SHOWN) : undefined;
    // A page ends after so many changes of the app, whether or not any was on this stage.
    const further = AsyncResult.isSuccess(result) && result.value.more._tag !== 'End';
    return Card(h, {
      part: 'activity',
      title: 'Activity',
      end: [QuietLink(h, activityHref(app, here), 'Activity')],
      children: [
        events === undefined
          ? AsyncResult.isFailure(result)
            ? CardFailed(h, 'Couldn’t load the activity', result)
            : CardReading(h, held, { rows: SHOWN })
          : CardList(
              h,
              held,
              events.length === 0
                ? [
                    h.p
                      .key('none')
                      .class('ov-none')
                      .children(further ? `No recent changes on ${stage}` : `No changes on ${stage} yet`),
                  ]
                : events.map((event) =>
                    h.a
                      .key(event.id)
                      .class('ov-row')
                      .attr(
                        'href',
                        activityLink(app, here, event)?.href ?? activityHref(app, here, { item: event.id }),
                      )
                      .children(
                        h.span.class('ov-row-mark').children(ActorMark(h, event.actor, event.id)),
                        ActivityLine(h, event),
                        h.time
                          .class('ov-row-age')
                          .attrs({ datetime: event.ts, title: fmtDateTime(event.ts) })
                          .children(relShort(event.ts)),
                      ),
                  ),
            ),
      ],
    });
  },
});
