/** The app's stages: what each serves, since when, and what it's missing. Picking one opens its Overview. */
import { type DeploymentRecord, PROD_STAGE, type StageRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { deploymentTitle, destroyOf, hostsOf, liveOf, pendingOf } from '#domain/deployments';
import { fmtDateTime, relShort } from '#domain/format';
import { isProtected } from '#domain/status';
import { compareHref, Here, pageHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListIssues } from '../../queries/changes.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { Icon } from '../../ui/Icon.ts';
import { SkeletonText, StageDot } from '../../ui/parts.ts';
import { deploymentName, inProgress, stagesInOrder } from '../deployments/parts.ts';
import { Card, CardFailed, CardList, CardReading } from './Card.ts';

/** More than these are on Deployments, by when each was last deployed. */
const SHOWN = 5;

export const Stages = Html.component({
  name: 'Stages',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app }) },
    issues: { query: ListIssues, args: ({ props }) => ({ app: props.app, status: 'open' as const }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here } = h.props;
    const held = `overview-stages:${app}`;
    const result = h.queries.summary;
    const summary = AsyncResult.isSuccess(result) ? result.value : undefined;
    const stages =
      summary === undefined
        ? undefined
        : stagesInOrder(summary.stages).filter((each) => each.status !== 'destroyed');
    // The one shown is always listed, however many deployed after it.
    const listed = stages?.filter((each, i) => i < SHOWN || each.stage === stage);
    const deployments = AsyncResult.isSuccess(h.queries.deployments)
      ? h.queries.deployments.value
      : AsyncResult.isFailure(h.queries.deployments)
        ? null
        : undefined;
    const unset = (name: string) =>
      AsyncResult.isSuccess(h.queries.issues)
        ? h.queries.issues.value.issues.flatMap((issue) =>
            issue.kind === 'secret' && issue.stage === name ? [issue.title] : [],
          )
        : [];
    const compared = comparable(stages ?? [], stage);
    const row = (record: StageRecord) => {
      const live = liveOf(summary, deployments ?? undefined, record.stage);
      const pending = pendingOf(deployments ?? [], record.stage, live);
      const since = live?.finishedAt ?? live?.createdAt ?? record.updatedAt;
      const missing = unset(record.stage);
      const destroy = destroyOf(record);
      return h.a
        .key(record.stage)
        .class('ov-row ov-stage')
        .attrs({
          href: pageHref(app, 'Overview', { ...here, stage: StageName.make(record.stage) }),
          'aria-current': record.stage === stage ? 'true' : undefined,
        })
        .children(
          StageDot(h, record.stage),
          h.span.class('ov-row-text').children(
            h.span.class('ov-row-line').children(
              h.b.class('mono').children(record.stage),
              isProtected(summary?.app, record.stage)
                ? h.span
                    .class('ov-lock')
                    .attr('title', 'Protected')
                    .children(Icon(h, 'lock', 's'), h.span.class('sr-only').children('Protected'))
                : null,
              h.span.class('ov-host').children(hostsOf(summary, record)[0]!),
            ),
            h.span.class('ov-row-sub').children(
              live !== undefined
                ? [h.span.class('mono').children(deploymentName(live)), ` · ${deploymentTitle(live)}`]
                : record.currentDeployment === undefined
                  ? 'Nothing live yet'
                  : deployments === undefined
                    ? // The two typefaces the line will have, which make it taller than one would.
                      [
                        h.span.class('mono').children(SkeletonText(h, 'tasgq7dp')),
                        SkeletonText(h, ' · What it changed'),
                      ]
                    : h.span.class('mono').children(record.currentDeployment.slice(-8)),
            ),
            destroy === undefined ? null : note(h, 'destroy', destroy.tone, [destroy.text]),
            pending === undefined
              ? null
              : note(h, 'pending', inProgress.has(pending.status) ? 'info' : 'bad', [
                  h.span.class('mono').children(deploymentName(pending)),
                  ` ${pendingWords(pending)}`,
                ]),
            missing.length === 0
              ? null
              : note(h, 'unset', 'warn', [
                  h.span.class('mono').children(missing.join(', ')),
                  missing.length === 1 ? ' isn’t set' : ' aren’t set',
                ]),
          ),
          h.time
            .class('ov-row-age')
            .attrs({ datetime: since, title: fmtDateTime(since) })
            .children(relShort(since)),
        );
    };
    return Card(h, {
      part: 'stages',
      title: 'Stages',
      count: stages?.length,
      end: [
        compared === undefined
          ? null
          : h.a
              .class('link-quiet')
              .attrs({
                href: compareHref(app, here, compared.base, compared.head),
                title: `Compare ${compared.stage} with prod`,
              })
              .children(Icon(h, 'git-compare', 's'), 'Compare'),
      ],
      children: [
        stages === undefined || listed === undefined
          ? AsyncResult.isFailure(result)
            ? CardFailed(h, 'Couldn’t load the stages', result)
            : CardReading(h, held, { rows: 2 })
          : CardList(
              h,
              held,
              [
                ...listed.map(row),
                stages.length > listed.length
                  ? h.a
                      .key('more')
                      .class('ov-more')
                      .attr('href', pageHref(app, 'Deployments', here))
                      .children(`${stages.length - listed.length} more`)
                  : null,
              ],
              !AsyncResult.isInitial(h.queries.issues) && !AsyncResult.isInitial(h.queries.deployments),
            ),
      ],
    });
  },
});

/** The stage compared with prod: the one shown, or on prod its newest preview with something live. */
const comparable = (stages: ReadonlyArray<StageRecord>, stage: string) => {
  const base = stages.find((each) => each.stage === PROD_STAGE)?.currentDeployment;
  const other =
    stage === PROD_STAGE
      ? stages.find((each) => each.stage !== PROD_STAGE && each.currentDeployment !== undefined)
      : stages.find((each) => each.stage === stage);
  return base === undefined || other?.currentDeployment === undefined
    ? undefined
    : { base, head: other.currentDeployment, stage: other.stage };
};

const pendingWords = (d: DeploymentRecord) =>
  inProgress.has(d.status) ? 'is deploying' : 'failed to deploy';

/** A line under a stage about how it stands: a dot in the news's tone, and its words. */
const note = (
  h: Html.H<never>,
  key: string,
  tone: 'info' | 'warn' | 'bad',
  words: View.Children<never, never>,
) =>
  h.span
    .key(key)
    .class('ov-warn')
    .attr('data-tone', tone)
    .children(
      h.span.class('dot').attrs({ 'data-tone': tone, 'aria-hidden': 'true' }),
      h.span.children(words),
    );
