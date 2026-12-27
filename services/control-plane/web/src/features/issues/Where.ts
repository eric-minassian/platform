/**
 * Where it happens: a few steps of the stage's map in a line, each opening the
 * map on that node, with the hop that fails in red (`path.ts` says which). A
 * page's error reads the trace of the view that threw it for the call before it.
 */
import { IssueDetail } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { visitOf } from '#domain/deployments';
import { type Here, mapHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetTrace } from '../../queries/trace.ts';
import { GetUses } from '../../queries/uses.ts';
import { windowArgs } from '../../queries/window.ts';
import { awaited, HeldWidth } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { QuietLink, Section, SkeletonText } from '../../ui/parts.ts';
import { type PathStep, pathOf, viewCallOf } from './path.ts';
import { issuePart } from './room.ts';

/** The view a page's error was thrown in, when its trace was kept. */
const viewOf = (detail: IssueDetail) => {
  const sample = detail.error?.source === 'browser' ? detail.error.sample : undefined;
  return sample?.trace === undefined
    ? undefined
    : { trace: sample.trace, view: sample.view, at: Date.parse(detail.error!.lastSeen) };
};

export const Where = Html.component({
  name: 'IssueWhere',
  props: Schema.Struct({ app: AppName, stage: StageName, detail: IssueDetail }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    trace: {
      query: GetTrace,
      args: ({ props }) => {
        const view = viewOf(props.detail);
        return view === undefined
          ? undefined
          : { app: props.app, stage: props.stage, trace: view.trace, at: view.at };
      },
    },
    uses: {
      query: GetUses,
      args: ({ props }) =>
        viewOf(props.detail) === undefined
          ? undefined
          : { app: props.app, stage: props.stage, window: windowArgs({ range: '24h' }, 0) },
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, detail } = h.props;
    const { summary, trace, uses } = h.queries;
    const here: Here = { time: {}, stage };
    const visit = AsyncResult.isSuccess(summary) ? visitOf(summary.value, stage) : undefined;
    const view = viewOf(detail);
    const steps = pathOf({
      detail,
      host: visit?.replace(/^https?:\/\//, ''),
      ...(view !== undefined && AsyncResult.isSuccess(trace)
        ? { viewCall: viewCallOf(trace.value.events, view.view, view.at) }
        : {}),
      ...(AsyncResult.isSuccess(uses) ? { viewUses: uses.value.uses } : {}),
    });
    const { where } = detail.issue;
    const item = where === 'route' || where?.startsWith('page:') === true ? undefined : where;
    return Section(h, {
      title: 'Where',
      end: [QuietLink(h, mapHref(app, here, { item }), 'Open on the map')],
      children: [
        h.ol
          .class('issue-path')
          .attr('aria-label', 'How it’s reached')
          .children(steps.map(({ node, hop }) => stepOf(h, app, here, node, hop, awaited(summary)))),
      ],
    }).style(issuePart({ app, stage, issue: detail.issue }, 'Where', awaited(summary, trace, uses)));
  },
});

const stepOf = <M>(
  h: Html.H<M>,
  app: AppName,
  here: Here,
  node: PathStep['node'],
  /** The way to it, from the one before. */
  hop: PathStep['hop'],
  /** The stage's host, which the edge answers at, is still read. */
  hosting: boolean,
) => {
  const sub =
    node.key === 'edge' && (hosting || node.sub !== undefined)
      ? HeldWidth(h, {
          key: `issue-edge:${app}/${here.stage}`,
          reading: hosting,
          children: hosting ? SkeletonText(h, `${app}.example.com`) : h.span.children(node.sub),
        })
      : node.sub;
  const body = [
    Icon(h, node.icon, 's'),
    h.span
      .class('issue-node-text')
      .children(
        h.span.class('issue-node-name', node.mono && 'mono').children(node.name),
        sub === undefined || sub === '' ? null : h.span.class('issue-node-sub').children(sub),
        node.alert === undefined ? null : h.span.class('issue-node-alert').children(node.alert),
      ),
  ];
  const attrs = { 'data-missing': node.missing ? '' : undefined };
  return h.li
    .key(node.key)
    .class('issue-step')
    .children(
      hop === undefined
        ? null
        : h.span
            .class('issue-hop')
            .attr('data-tone', hop.bad ? 'bad' : undefined)
            .children(
              h.span.class('issue-hop-line').attr('aria-hidden', 'true'),
              hop.label === undefined ? null : h.span.class('issue-hop-label').children(hop.label),
            ),
      node.node === undefined
        ? h.span.class('issue-node').attrs(attrs).children(body)
        : h.a
            .class('issue-node')
            .attrs({ ...attrs, href: mapHref(app, here, { item: node.node }) })
            .children(body),
    );
};
