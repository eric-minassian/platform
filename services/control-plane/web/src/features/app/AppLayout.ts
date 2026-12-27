/**
 * Every page of an app, kept while you move between them: the app must exist
 * and be visible to the member, a page for a part the stage doesn't have says
 * so instead of showing empty panels, and every chart on the page shares one
 * cursor, the stage's deployment markers and drag-to-zoom (`ChartGroup`).
 */
import { stageFeatures } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { liveOn } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { FEATURE_NOUN, navItemOf } from '#domain/nav';
import { ChartGroupLive } from '../../charts/ChartGroup.ts';
import { appsHref, hereOf, stageOf } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { AppPageRoute } from '../../routes.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { NotFound } from '../../ui/NotFound.ts';
import { Page } from '../../ui/Page.ts';
import { EmptyState, WithCode } from '../../ui/parts.ts';
import { NothingLive } from './NothingLive.ts';

export const AppLayout = Html.component({
  name: 'AppLayout',
  props: Schema.Struct({ route: AppPageRoute }),
  model: Schema.Null,
  message: Schema.Never,
  slots: ['page'],
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    head: ({ props, queries }) => [
      Head.title(
        AsyncResult.isFailure(queries.summary) && failureOf(queries.summary)?.kind === 'not_found'
          ? 'Not found'
          : titleOf(props.route),
      ),
    ],
    view: (h) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const summary = h.queries.summary;
      // The page renders while the summary loads, so its own reads start at once; only a failure replaces it.
      if (AsyncResult.isFailure(summary)) {
        const failure = failureOf(summary);
        // Drawn in place of the app's page, which rose in as the summary was read, so without that
        // entrance again. A missing app is named as typed, as a missing org is, with the way back; a
        // failed read is said as every page says one, with Retry.
        return failure?.kind === 'not_found'
          ? Page(h, {
              inPlace: true,
              children: [
                NotFound(h, {
                  title: ['No app ', h.span.class('mono').children(app)],
                  body: 'It doesn’t exist, or you’re not one of its members.',
                  action: { href: appsHref(hereOf(route)), label: 'All apps' },
                }),
              ],
            })
          : Page(h, {
              title: app,
              inPlace: true,
              children: [
                ErrorState(h, {
                  key: 'error',
                  props: {
                    title: `Couldn’t load ${app}`,
                    waiting: summary.waiting,
                    ...(failure === undefined ? {} : { failure }),
                  },
                }),
              ],
            });
      }
      const item = navItemOf(route._tag);
      if (item?.feature !== undefined && AsyncResult.isSuccess(summary)) {
        const current = summary.value.stages.find((s) => s.stage === stage);
        const live = current?.currentDeployment !== undefined;
        const manifest = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value.manifest : undefined;
        // The summary knows a live stage's parts with the first read; the manifest, after the deployment's.
        const features = manifest !== undefined ? stageFeatures(manifest) : summary.value.features?.[stage];
        const absent = !live || (features !== undefined && !features.includes(item.feature));
        if (absent) {
          return Page(h, {
            title: item.label,
            children: [
              live
                ? EmptyState(h, {
                    icon: item.icon,
                    title: `${app} has no ${FEATURE_NOUN[item.feature]} on ${stage}`,
                    children: WithCode(h, item.absent ?? ''),
                  })
                : NothingLive(h, route),
            ],
          });
        }
      }
      return h.slots.page;
    },
  })
  .pipe(Component.provide(ChartGroupLive, { local: true }));

/** "Logs · atlas", "Overview · atlas pr-41": the page and where it is. */
export const titleOf = (route: AppPageRoute): string => {
  const stage = stageOf(route);
  const where = stage === 'prod' ? route.params.app : `${route.params.app} ${stage}`;
  const item = navItemOf(route._tag);
  if (route._tag === 'AppNotFound' || item === undefined) return `Not found · ${where}`;
  return `${route._tag === 'Settings' ? 'Settings' : item.label} · ${where}`;
};
