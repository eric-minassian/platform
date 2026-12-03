/**
 * One deployment's page: its id, state, stage and message over the deployment
 * in full (`DeploymentDetail`), with the way back to the list.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { shortId } from '#domain/format';
import { DeploymentDetail } from '../../../features/deployments/DeploymentDetail.ts';
import { DeploymentState } from '../../../features/deployments/parts.ts';
import { hereOf, pageHref, pageTitle } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, Skeleton } from '../../../ui/parts.ts';

const DeploymentRoute = AppRoute.subset(['Deployment']);

export const DeploymentPage = Html.component({
  name: 'DeploymentPage',
  props: Schema.Struct({ route: DeploymentRoute }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    deployment: { query: GetDeployment, args: ({ props }) => ({ id: props.route.params.deployment }) },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  head: ({ props }) => [
    Head.title(pageTitle(`Deployment ${shortId(props.route.params.deployment)}`, props.route)),
  ],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const id = route.params.deployment;
    const here = hereOf(route);
    const d = AsyncResult.isSuccess(h.queries.deployment) ? h.queries.deployment.value : undefined;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const live =
      d === undefined ? undefined : summary?.stages.find((s) => s.stage === d.stage)?.currentDeployment;
    const stage = d === undefined ? undefined : summary?.stages.find((s) => s.stage === d.stage);
    return Page(h, {
      children: [
        h.a
          .class('link inline-flex items-center gap-1 justify-self-start t-small')
          .attrs({ href: pageHref(app, 'Deployments', here), 'data-plain': '' })
          .children(Icon(h, 'angle-left', 's'), 'Deployments'),
        h.header
          .class('grid gap-1')
          .children(
            h.div
              .class('flex flex-wrap items-center gap-x-3 gap-y-1')
              .children(
                h.h1.class('deploy-title').children(shortId(id)),
                d === undefined ? null : DeploymentState(h, d, { buildTime: false }),
                d !== undefined && d.id === live ? Badge(h, 'Current', 'info') : null,
                stage === undefined
                  ? null
                  : h.span
                      .class('t-secondary')
                      .children(
                        h.span.class('mono').children(stage.stage),
                        stage.preview ? ' · Preview' : stage.stage === 'prod' ? ' · Production' : '',
                      ),
              ),
            d === undefined
              ? Skeleton(h, 'h-4 w-80 max-w-full')
              : h.p
                  .class('t-secondary max-w-[80ch]')
                  .children(d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`),
          ),
        DeploymentDetail(h, { key: id, props: { app, id, here, layout: 'page' } }),
      ],
    });
  },
});
