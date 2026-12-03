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
import { failureMessage, failureOf } from '#domain/errors';
import { FEATURE_NOUN, navItemOf } from '#domain/nav';
import { ChartGroupLive } from '../../charts/ChartGroup.ts';
import { hereOf, pageHref, stageOf } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { AppPageRoute } from '../../routes.ts';
import { NotFound } from '../../ui/NotFound.ts';
import { Page } from '../../ui/Page.ts';
import { EmptyState, Flash, PageHeader, Panel, WithCode } from '../../ui/parts.ts';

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
    head: ({ props }) => [Head.title(titleOf(props.route))],
    view: (h) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const summary = h.queries.summary;
      // The page renders while the summary loads, so its own reads start at once; only a failure replaces it.
      if (AsyncResult.isFailure(summary)) {
        const failure = failureOf(summary);
        if (failure?.kind === 'not_found') {
          return Page(h, {
            children: [
              NotFound(h, {
                title: 'App not found',
                body: `There's no app named ${app}.`,
                action: { href: '/', label: 'All apps' },
              }),
            ],
          });
        }
        // The page keeps its header, so the failure reads as this page's gap rather than a blank console.
        const item = navItemOf(route._tag);
        return Page(h, {
          children: [
            PageHeader(h, { title: item === undefined || item.tag === 'Overview' ? app : item.label }),
            Flash(h, {
              tone: 'bad',
              title: "This app couldn't be read",
              alert: true,
              children: [failure === undefined ? 'Try again in a moment.' : failureMessage(failure)],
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
