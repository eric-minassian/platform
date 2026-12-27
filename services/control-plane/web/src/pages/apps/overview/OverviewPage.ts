/**
 * An app's home, at its stage: what's live, how the last day went, and what it's made of; beside
 * them what changes most often, its open issues, its stages, what was done and what it costs. Each
 * card reads for itself and opens the page with the rest. The figure the chart draws is in the
 * address. An app never deployed, or a stage that isn't there, shows the command that would make it.
 */
import '../../../styles/overview.css';
import { type AppSummary, PROD_STAGE } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { liveOn, visitOf } from '#domain/deployments';
import { DeploymentCommandsLive } from '../../../features/deployments/commands.ts';
import { FirstDeploy, NeverDeployed } from '../../../features/deployments/FirstDeploy.ts';
import { Cost } from '../../../features/overview/Cost.ts';
import { LastDay } from '../../../features/overview/LastDay.ts';
import { OpenIssues } from '../../../features/overview/OpenIssues.ts';
import { Production } from '../../../features/overview/Production.ts';
import { RecentActivity } from '../../../features/overview/RecentActivity.ts';
import { Resources } from '../../../features/overview/Resources.ts';
import { Stages } from '../../../features/overview/Stages.ts';
import { type Here, hereOf, logsHref, pageHref, pageTitle, settingsHref, stageOf } from '../../../links.ts';
import { AnalyticsLive } from '../../../queries/analytics.ts';
import { GetAppSummary, ListApps } from '../../../queries/apps.ts';
import { CostLive } from '../../../queries/cost.ts';
import { DataLive } from '../../../queries/data.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { FlagsLive } from '../../../queries/flags.ts';
import { JobsLive } from '../../../queries/jobs.ts';
import { ObserveLive } from '../../../queries/observe.ts';
import { TracesLive } from '../../../queries/traces.ts';
import { UsesLive } from '../../../queries/uses.ts';
import { AppRoute, DayFigure } from '../../../routes.ts';
import { AppMark } from '../../../ui/AppMark.ts';
import { heldBoxes, HoldsBoxes } from '../../../ui/held.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { SkeletonText } from '../../../ui/parts.ts';

const OverviewRoute = AppRoute.subset(['Overview']);

const OverviewMessage = UiSchema.TaggedEnum({ PickedFigure: { figure: DayFigure } });
type H = Html.H<typeof OverviewMessage.Type>;

export const OverviewPage = Html.component({
  name: 'OverviewPage',
  props: Schema.Struct({ route: OverviewRoute }),
  model: Schema.Null,
  message: OverviewMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    // The navigation's read, which usually lands first: the header is drawn from it.
    apps: { query: ListApps, args: () => ({}) },
    /** What the stage's config declares, when the app's own read doesn't say. */
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
})
  .make({
    init: () => null,
    update: ($, { figure }) =>
      $.run(
        Router.patchSearch(
          OverviewRoute,
          $.props.route,
          { figure: figure === 'requests' ? undefined : figure },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    head: ({ props }) => [Head.title(pageTitle('Overview', props.route))],
    view: (h) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const here = { ...hereOf(route), stage };
      const own = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      const summary =
        own ??
        (AsyncResult.isSuccess(h.queries.apps)
          ? h.queries.apps.value.find((each) => each.app.name === app)
          : undefined);
      const record = own?.stages.find((each) => each.stage === stage);
      if (own !== undefined && own.stages.length === 0)
        return Page(h, { children: [header(h, here, app, summary, stage, true), NeverDeployed(h)] });
      if (own !== undefined && (record === undefined || record.status === 'destroyed'))
        return Page(h, {
          children: [
            header(h, here, app, summary, stage, true),
            FirstDeploy(h, {
              icon: 'layers',
              title: record === undefined ? `${app} has no ${stage} stage` : `${stage} was destroyed`,
              stage,
              children: [
                record === undefined ? 'Deploy it from the app’s directory, or ' : 'Deploy it again, or ',
                h.a
                  .class('link')
                  .attr('href', pageHref(app, 'Deployments', { ...here, stage: undefined }))
                  .children('pick another stage'),
                '.',
              ],
            }),
          ],
        });

      const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value.manifest : undefined;
      // The apps list says what prod declares, before the app's own read lands.
      const parts = own?.features?.[stage] ?? (stage === PROD_STAGE ? summary?.features?.[stage] : undefined);
      const analytics =
        parts?.includes('analytics') ??
        (live !== undefined
          ? live.analytics !== undefined
          : record !== undefined && record.currentDeployment === undefined
            ? false
            : undefined);
      const props = { app, stage, here };
      const key = `${app}/${stage}`;
      return Page(h, {
        children: [
          header(h, here, app, summary, stage, summary?.stages.length === 0),
          h.div
            .key('grid')
            .class('ov-grid')
            .children(
              h.div.class('ov-main').children(
                Production(h, { key: `live:${key}`, props }),
                LastDay(h, {
                  key: `day:${key}`,
                  props: { app, stage, figure: route.search.figure ?? 'requests', analytics },
                  onEmit: { Picked: ({ figure }) => OverviewMessage.PickedFigure({ figure }) },
                }),
                Resources(h, { key: `resources:${key}`, props }),
              ),
              h.div
                .class('ov-rail')
                .children(
                  OpenIssues(h, { key: `issues:${key}`, props }),
                  Stages(h, { key: `stages:${app}`, props }),
                  RecentActivity(h, { key: `activity:${key}`, props }),
                  Cost(h, { key: `cost:${app}`, props }),
                ),
            ),
        ],
      });
    },
  })
  .pipe(
    Component.provide([
      AnalyticsLive,
      CostLive,
      DataLive,
      DeploymentCommandsLive,
      FlagsLive,
      JobsLive,
      ObserveLive,
      TracesLive,
      UsesLive,
    ]),
  );

/** The app by name, what it's for, and the way to it. */
const header = (
  h: H,
  here: Here,
  app: AppName,
  summary: AppSummary | undefined,
  stage: string,
  /** The stage isn't there, so it has no logs to read. */
  nothing = false,
) => {
  const visit = summary === undefined ? undefined : visitOf(summary, stage);
  const held = `overview-actions:${app}/${stage}`;
  // Which of the actions it has is the app's to say: until it does, the ones it had, each in its place.
  const had = summary === undefined ? (heldBoxes(held)?.length ?? 3) : undefined;
  return h.header.class('ov-head').children(
    AppMark(h, app, 'l'),
    h.div
      .class('ov-head-main')
      .children(
        h.h1.class('item-title').children(app),
        summary === undefined
          ? h.p.class('ov-head-about').children(SkeletonText(h, 'What the app is for, in a few words'))
          : summary.app.description === undefined
            ? null
            : h.p.class('ov-head-about').children(summary.app.description),
      ),
    h.div
      .class('ov-head-actions')
      .onMount(HoldsBoxes({ key: held, reading: summary === undefined }))
      .children(
        (had === undefined ? nothing : had < 2)
          ? null
          : h.a
              .class('btn')
              .attrs({ 'data-size': 's', href: logsHref(app, here) })
              .children(Icon(h, 'logs'), 'Logs'),
        h.a
          .class('btn ov-head-settings')
          .attrs({ 'data-size': 's', href: settingsHref(app, here) })
          .children(Icon(h, 'settings'), 'Settings'),
        visit === undefined
          ? had !== undefined && had > 2
            ? h.span
                .class('btn invisible')
                .attrs({ 'data-size': 's', 'aria-hidden': 'true' })
                .children(Icon(h, 'arrow-up-right'), 'Visit')
            : null
          : h.a
              .class('btn')
              .attrs({
                'data-size': 's',
                href: visit,
                target: '_blank',
                rel: 'noreferrer',
                title: `Open ${new URL(visit).host}`,
              })
              .children(
                Icon(h, 'arrow-up-right'),
                'Visit',
                h.span.class('sr-only').children(' (opens in a new tab)'),
              ),
      ),
  );
};
