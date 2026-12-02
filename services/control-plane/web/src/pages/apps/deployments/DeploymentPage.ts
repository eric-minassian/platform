/**
 * One deployment's page: its id and message over the deployment in full
 * (`DeploymentDetail`), with the way back to the stage's list.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { shortId } from '#domain/format';
import { DeploymentDetail } from '../../../features/deployments/DeploymentDetail.ts';
import { hereOf, pageHref, pageTitle } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge } from '../../../ui/parts.ts';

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
    return Page(h, {
      children: [
        h.a
          .class('link inline-flex items-center gap-1 justify-self-start t-small')
          .attr('href', pageHref(app, 'Deployments', here))
          .children(Icon(h, 'angle-left', 's'), 'Deployments'),
        h.header
          .class('grid gap-0.5')
          .children(
            h.h1
              .class('t-heading-xl flex flex-wrap items-center gap-2')
              .children(
                h.span.class('mono').children(shortId(id)),
                d !== undefined && d.id === live ? Badge(h, 'Current', 'info') : null,
              ),
            d === undefined
              ? null
              : h.p
                  .class('t-secondary max-w-[80ch]')
                  .children(d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`),
          ),
        DeploymentDetail(h, { key: id, props: { app, id, here } }),
      ],
    });
  },
});
