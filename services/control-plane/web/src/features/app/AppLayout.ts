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
import { failureOf } from '#domain/errors';
import { FEATURE_NOUN, navItemOf } from '#domain/nav';
import { ChartGroupLive } from '../../charts/ChartGroup.ts';
import { appsHref, hereOf, pageHref, stageOf } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { AppPageRoute } from '../../routes.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Page } from '../../ui/Page.ts';
import { EmptyState, PageHeader, Panel, WithCode } from '../../ui/parts.ts';

const AppLayoutNoDeps = Html.component({
  name: 'AppLayout',
  props: Schema.Struct({ route: AppPageRoute }),
  model: Schema.Null,
  message: Schema.Never,
  slots: ['page'],
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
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
        // Drawn in place of the app's page, which rose in as the summary was read: a page keeps its
        // header ("Logs"), so the gap reads as this page's rather than a blank console. An Overview's
        // header is the app's name beside its mark, which the card would say again ("No app nope"):
        // there the card, in the header's place, is the page's heading, so no name is drawn twice and
        // none moves out from under the mark. A missing app is named as typed, as a missing org is,
        // with the way back; a failed read is said as every page says one, with Retry.
        const item = navItemOf(route._tag);
        const overview = item === undefined || item.tag === 'Overview';
        const title = overview ? app : item.label;
        return Page(h, {
          inPlace: true,
          children: [
            overview ? null : PageHeader(h, { title }),
            // Keyed: mounted in place, not the page's loading cards slid into position.
            Panel(h, {
              label: title,
              children: [
                failure?.kind === 'not_found'
                  ? EmptyState(h, {
                      icon: 'grid-view',
                      title: `No app ${app}`,
                      heading: overview,
                      children: [
                        "It doesn't exist, or you're not one of its members. ",
                        h.a
                          .class('link')
                          .attr('href', appsHref(hereOf(route)))
                          .children('All apps'),
                      ],
                    }).class('wrap-anywhere')
                  : ErrorState(h, {
                      key: 'error',
                      props: {
                        title: `Couldn't load ${app}`,
                        heading: overview,
                        waiting: summary.waiting,
                        ...(failure === undefined ? {} : { failure }),
                      },
                    }),
              ],
            }).key('failed'),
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
            children: [
              PageHeader(h, {
                title: item.label,
                about: item.about === undefined ? undefined : WithCode(h, item.about),
              }),
              Panel(h, {
                label: item.label,
                children: [
                  EmptyState(h, {
                    icon: item.icon,
                    title: live
                      ? `${app} has no ${FEATURE_NOUN[item.feature]} on ${stage}`
                      : `Nothing is live on ${stage}`,
                    children: live ? WithCode(h, item.absent ?? '') : ['Deploy the app to see this page.'],
                  }),
                ],
              }),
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
  return `${item.label} · ${where}`;
};

export const AppLayout = AppLayoutNoDeps;

export { hereOf, pageHref };
