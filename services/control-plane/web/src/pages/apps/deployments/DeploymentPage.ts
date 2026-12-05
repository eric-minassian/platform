/**
 * One deployment's page: its id, state, stage and message over the deployment
 * in full (`DeploymentDetail`), with the way back to the list.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { shortId } from '#domain/format';
import { DeploymentDetail } from '../../../features/deployments/DeploymentDetail.ts';
import { DeploymentState } from '../../../features/deployments/parts.ts';
import { hereOf, pageHref, pageTitle } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, SkeletonText } from '../../../ui/parts.ts';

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
  // No such deployment in the app (another app's id included) is titled as not found, not by the id.
  head: ({ props, queries }) => {
    const result = queries.deployment;
    const missing =
      (AsyncResult.isFailure(result) && failureOf(result)?.kind === 'not_found') ||
      (AsyncResult.isSuccess(result) && result.value.app !== props.route.params.app);
    return [
      Head.title(
        pageTitle(
          missing ? 'Not found' : `Deployment ${shortId(props.route.params.deployment)}`,
          props.route,
        ),
      ),
    ];
  },
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const id = route.params.deployment;
    const here = hereOf(route);
    const result = h.queries.deployment;
    // Another app's deployment isn't shown here: the detail says there's no such one in this app.
    const d = AsyncResult.isSuccess(result) && result.value.app === app ? result.value : undefined;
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
        h.header.class('grid gap-1').children(
          h.div.class('flex flex-wrap items-center gap-x-3 gap-y-1').children(
            h.h1.class('deploy-title').children(shortId(id)),
            d === undefined ? null : DeploymentState(h, d, { buildTime: false }),
            d !== undefined && d.id === live ? Badge(h, 'Current') : null,
            // On a phone the stage takes a line of its own whatever shares the title's, so the line
            // is there while it's read and doesn't come or go with a Current badge.
            d === undefined
              ? AsyncResult.isInitial(result)
                ? h.span.class('t-secondary max-sm:basis-full').children(
                    // The stage's name in its face, a touch taller than the words beside it.
                    h.span.class('mono').children(SkeletonText(h, 'prod')),
                    SkeletonText(h, ' · Production'),
                  )
                : null
              : h.span
                  .class('t-secondary max-sm:basis-full')
                  .children(
                    h.span.class('mono').children(d.stage),
                    stage === undefined
                      ? ''
                      : stage.preview
                        ? ' · Preview'
                        : stage.stage === 'prod'
                          ? ' · Production'
                          : '',
                  ),
          ),
          d === undefined
            ? // Its line holds room while it's read; a failure, which the detail says, has none.
              AsyncResult.isInitial(result)
              ? h.p
                  .class('t-secondary max-w-[80ch] text-pretty')
                  .children(SkeletonText(h, 'Xxxxx xxx xxxxxx xxxx xx xxx xxxxx xxxxxx'))
              : null
            : h.p
                .class('t-secondary max-w-[80ch] text-pretty')
                .children(d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`),
        ),
        DeploymentDetail(h, { key: id, props: { app, id, here, layout: 'page' } }),
      ],
    });
  },
});
