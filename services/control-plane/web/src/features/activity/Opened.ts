/**
 * What a change came to, under its line: the deployment it made, each field's before and after, or
 * why there's nothing more to show. The review of its revert has the same lines, the other way round.
 */
import type { ActivityEvent } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import {
  ACTIVITY_LABEL,
  activityExtent,
  activityLines,
  groupOf,
  revertCondition,
  whoOf,
} from '#domain/activity';
import { CHANGE_SIGN, CHANGE_WORD, changeName } from '#domain/config-changes';
import { deploymentTitle } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { momentFormat, relTime, shortId } from '#domain/format';
import { GetDeployment } from '../../queries/deployments.ts';
import { Diff } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { SkeletonText } from '../../ui/parts.ts';
import { RefMark, tookOf } from '../deployments/parts.ts';

/** The most config changes it names; the deployment's page has them all. */
const NAMED = 4;

/** The deployment a deploy or a rollback made live. */
const Deployed = Html.component({
  name: 'Deployed',
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { deployment: { query: GetDeployment, args: ({ props }) => ({ id: props.id }) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const result = h.queries.deployment;
    const failure = failureOf(result);
    if (!AsyncResult.isSuccess(result))
      return failure === undefined
        ? h.div
            .class('activity-deploy')
            .attr('aria-busy', 'true')
            .children(
              h.div.children(SkeletonText(h, 'tasgq7dp Rank exact title matches first')),
              h.div.children(SkeletonText(h, '4f2c1a9 main Built in 1m 20s')),
            )
        : ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the deployment', failure, inline: true },
          });
    const d = result.value;
    const took = tookOf(d);
    return h.div.class('activity-deploy').children(
      h.div
        .class('activity-deploy-name')
        .children(
          h.span.class('mono').children(shortId(d.id)),
          h.span.class('truncate').children(deploymentTitle(d)),
        ),
      h.div.class('activity-deploy-facts').children(
        d.commit === undefined ? null : h.span.class('mono').children(d.commit.slice(0, 7)),
        RefMark(h, d),
        took === undefined ? null : h.span.children(`Built in ${took}`),
        d.changes === undefined
          ? null
          : d.changes.length === 0
            ? h.span.children('Code only')
            : [
                ...d.changes.slice(0, NAMED).map((change) =>
                  h.span
                    .key(`${change.what}:${change.name}`)
                    .class('mono')
                    .children(
                      h.span.attr('aria-hidden', 'true').children(`${CHANGE_SIGN[change.change]} `),
                      h.span.class('sr-only').children(`${CHANGE_WORD[change.change]} `),
                      changeName(change),
                    ),
                ),
                d.changes.length > NAMED
                  ? h.span.key('more').children(`+${d.changes.length - NAMED} more`)
                  : null,
              ],
      ),
      d.error === undefined ? null : h.p.class('activity-deploy-error').children(d.error),
    );
  },
});

const note = <M>(h: Html.H<M>, text: string) =>
  h.p.class('activity-note').children(Icon(h, 'lock', 's'), text);

/** What `event` came to; null when its line says it all. */
export const ActivityOpened = <M>(h: Html.H<M>, event: ActivityEvent, utc: boolean) => {
  const { kind, changes = [] } = event;
  if (event.deployment !== undefined)
    return Deployed(h, { key: `deployed:${event.id}`, props: { id: event.deployment } });
  if (kind === 'secret.set') return note(h, 'Secrets are write-only, so the value isn’t shown.');
  if (event.expiresAt !== undefined)
    return note(h, `It works until ${momentFormat(utc, 'minute')(event.expiresAt)}.`);
  if (changes.length === 0) return null;
  const lines = activityLines(event, false);
  return Diff(h, {
    head: event.target ?? event.app,
    icon: ACTIVITY_LABEL[groupOf(kind)].icon,
    end: activityExtent(event),
    // Too large to keep: its paths are all there is.
    ...(lines.length === 0
      ? {
          note: `Too large to keep its values. It touched ${changes.map((change) => change.path).join(', ')}.`,
        }
      : {}),
    lines,
  });
};

/** What reverting `event` would do, and what it checks first. */
export const RevertDiff = <M>(h: Html.H<M>, event: ActivityEvent) =>
  Diff(h, {
    head: event.target ?? event.app,
    icon: ACTIVITY_LABEL[groupOf(event.kind)].icon,
    end: `the inverse of ${whoOf(event.actor)}’s change ${relTime(event.ts)}`,
    lines: activityLines(event, true),
    foot: [Icon(h, 'shield-check', 's'), revertCondition(event)],
  });
