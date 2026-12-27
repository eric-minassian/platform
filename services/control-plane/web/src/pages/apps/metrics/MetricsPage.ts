/**
 * A stage's metrics in two views, each a tab with an address of its own: the app's board of charts,
 * and the alert rules that watch what's measured. One rule has a page of its own under them.
 */
import '../../../styles/metrics.css';
import { BOARD_MAX_CHARTS } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { isFull } from '#domain/board';
import { liveOn } from '#domain/deployments';
import { startingView } from '#domain/metrics';
import { RulePage } from '../../../features/alerts/RulePage.ts';
import { Rules } from '../../../features/alerts/Rules.ts';
import { NothingLive } from '../../../features/app/NothingLive.ts';
import { Board } from '../../../features/metrics/Board.ts';
import { hereOf, metricsHref, pageTitle, rulesHref, stageOf } from '../../../links.ts';
import { ListAlertRules } from '../../../queries/alerts.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { GetBoard, MetricsLive } from '../../../queries/metrics.ts';
import { ObserveLive } from '../../../queries/observe.ts';
import { TracesLive } from '../../../queries/traces.ts';
import { AppRoute, isNewRule, openRuleOf } from '../../../routes.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Subbar } from '../../../ui/Subbar.ts';
import { WhyOff } from '../../../ui/WhyOff.ts';

const MetricsRoute = AppRoute.subset(['Metrics']);

const MetricsMessage = UiSchema.TaggedEnum({ ToggledCompare: { on: Schema.Boolean } });

export const MetricsPage = Html.component({
  name: 'MetricsPage',
  props: Schema.Struct({ route: MetricsRoute }),
  model: Schema.Null,
  message: MetricsMessage,
  queries: {
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.route.params.app }) },
    board: {
      query: GetBoard,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
})
  .make({
    init: () => null,
    update: ($, { on }) =>
      $.run(
        Router.patchSearch(
          MetricsRoute,
          $.props.route,
          { compare: on ? true : undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    head: ({ props: { route } }) => [
      Head.title(
        pageTitle(
          isNewRule(route.search)
            ? 'New alert rule'
            : route.search.tab === 'rules'
              ? 'Alert rules'
              : 'Metrics',
          route,
        ),
      ),
    ],
    view: (h) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const here = hereOf(route);
      const rule = openRuleOf(route.search);
      if (rule !== undefined || isNewRule(route.search))
        return RulePage(h, { key: `rule:${rule ?? 'new'}`, props: { route } });

      const { rules, board, summary, live } = h.queries;
      const onRules = route.search.tab === 'rules';
      const listed = AsyncResult.isSuccess(rules) ? rules.value.filter((r) => r.stage === stage) : [];
      const firing = listed.filter((r) => r.enabled && r.state === 'alarm').length;
      const record = AsyncResult.isSuccess(summary)
        ? summary.value.stages.find((s) => s.stage === stage)
        : undefined;
      // A stage that has never had a deployment has measured nothing.
      const bare = AsyncResult.isSuccess(summary) && record?.currentDeployment === undefined;
      const tabs = [
        { label: 'Board', href: metricsHref(app, here), current: !onRules },
        {
          label: 'Alert rules',
          href: rulesHref(app, here),
          current: onRules,
          count: listed.length,
          ...(firing > 0 ? { tone: 'bad' as const, note: `${firing} firing` } : {}),
        },
      ];
      if (onRules)
        return Page(h, {
          title: 'Metrics',
          subbar: Subbar(h, { label: 'Metrics views', tabs }),
          body: Rules(h, { key: 'rules', props: { route } }),
        });
      if (bare)
        return Page(h, {
          title: 'Metrics',
          subbar: Subbar(h, { label: 'Metrics views', tabs }),
          children: [NothingLive(h, route)],
        });
      const full = AsyncResult.isSuccess(board) && isFull(board.value.charts);
      const starting = startingView(AsyncResult.isSuccess(live) ? live.value.manifest : undefined);
      return Page(h, {
        title: 'Metrics',
        subbar: Subbar(h, {
          label: 'Metrics views',
          tabs,
          end: [
            h.label
              .key('compare')
              .class('board-compare')
              .children(
                h.input
                  .class('toggle')
                  .attrs({
                    type: 'checkbox',
                    role: 'switch',
                    'aria-label': 'Compare with the previous deploy',
                  })
                  .checked(route.search.compare === true)
                  .on('change', ({ checked }) => MetricsMessage.ToggledCompare({ on: checked })),
                h.span
                  .attr('aria-hidden', 'true')
                  .children(
                    'Compare',
                    h.span.class('board-compare-more').children(' with the previous deploy'),
                  ),
              ),
            full
              ? WhyOff(h, {
                  key: 'full',
                  props: {
                    label: 'Add chart',
                    why: `A board holds ${BOARD_MAX_CHARTS} charts. Remove one first.`,
                    icon: 'plus',
                  },
                })
              : h.a
                  .key('add')
                  .class('btn board-add')
                  .attrs({
                    href: metricsHref(app, here, starting, { compare: route.search.compare }),
                    'data-size': 's',
                    'aria-label': 'Add chart',
                  })
                  .children(
                    h.span.class('inline-flex').children(Icon(h, 'plus')),
                    h.span.class('board-add-label').children('Add chart'),
                  ),
          ],
        }),
        body: Board(h, { key: 'board', props: { route } }),
      });
    },
  })
  .pipe(Component.provide([MetricsLive, ObserveLive, TracesLive]));
