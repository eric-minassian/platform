/**
 * The edge's per-client request floor, for every app: one line on whether it's on (it is only while
 * the whole edge is busy) and what it last did, opening onto its limits and the last day's requests
 * a minute. While it's on, that's open, with a sample of whom it blocked on which host (WAF samples a
 * share of requests, from the last three hours).
 */
import { type EdgeFloorResponse, QUERY_RESOLUTION_MS } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtCount, fmtNum, fmtPct, momentFormat, relTime } from '#domain/format';
import { PointsChart } from '../../charts/PointsChart.ts';
import { GetEdgeFloor } from '../../queries/platform.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { SkeletonText, Status } from '../../ui/parts.ts';

/** The blocked requests listed, the latest first. */
const SAMPLES = 20;

const EdgeMessage = UiSchema.TaggedEnum({ ClickedRow: { open: Schema.Boolean } });
type H = Html.H<typeof EdgeMessage.Type>;

export const EdgeFloor = Html.component({
  name: 'PlatformEdgeFloor',
  // `null`: as the floor is, open while it's on.
  model: Schema.Struct({ open: Schema.NullOr(Schema.Boolean) }),
  message: EdgeMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: { edge: { query: GetEdgeFloor, args: () => ({}) } },
}).make({
  init: () => ({ open: null }),
  update: { ClickedRow: ($, { open }) => $.evolve({ open }) },
  view: (h, model) => {
    const { edge } = h.queries;
    const failure = failureOf(edge);
    if (failure !== undefined)
      return h.div.class('table-frame').children(
        ErrorState(h, {
          key: 'failed',
          props: { title: 'Couldn’t load the edge floor', failure, inline: true },
        }),
      );
    const e = AsyncResult.isSuccess(edge) ? edge.value : undefined;
    const open = e !== undefined && (model.open ?? e.state.on);
    const utc = h.reads.prefs?.utc === true;
    return h.section
      .class('plat-edge')
      .attr('aria-label', 'Edge floor')
      .children(
        h.div.class('plat-edge-row').children(
          h.button
            .class('plat-edge-open')
            .attrs({
              type: 'button',
              'aria-expanded': open ? 'true' : 'false',
              'aria-controls': open ? h.id('details') : undefined,
              disabled: e === undefined ? '' : undefined,
            })
            .on('click', EdgeMessage.ClickedRow({ open: !open }))
            .children(Icon(h, 'chevron-right', 's'), h.span.children('Edge floor')),
          HelpTip(h, {
            key: 'about',
            props: {
              label: 'About the edge floor',
              text: 'A request limit per client at the edge. It’s on only while the whole edge is busy.',
            },
          }),
          e === undefined
            ? [
                SkeletonText(h, 'Not on'),
                h.span
                  .class('plat-edge-said')
                  .children(SkeletonText(h, 'Turned off 3h ago · nothing blocked in 24 hours')),
              ]
            : [
                Status(
                  h,
                  e.state.on ? 'warn' : 'muted',
                  e.state.on ? 'On' : e.enabled ? 'Off' : 'Not set up',
                ),
                h.span.class('plat-edge-said').children(saidOf(e)),
              ],
        ),
        open
          ? h.div
              .id(h.id('details'))
              .class('plat-edge-more')
              .children(details(h, e, edge, utc))
          : null,
      );
  },
});

const code = (h: H, text: string) => h.code.class('mono').children(text);

/** What it last did, on its row. */
const saidOf = ({ enabled, state, totals }: EdgeFloorResponse) => {
  if (!enabled && !state.on) return 'Floods aren’t blocked at the edge';
  const blocked =
    totals.blocked === 0 ? 'nothing blocked in 24 hours' : `${fmtNum(totals.blocked)} blocked in 24 hours`;
  return state.since === undefined
    ? `Hasn’t been on · ${blocked}`
    : `${state.on ? 'Turned on' : 'Turned off'} ${relTime(state.since)} · ${blocked}`;
};

const details = (
  h: H,
  e: EdgeFloorResponse,
  result: AsyncResult.AsyncResult<EdgeFloorResponse, unknown>,
  utc: boolean,
) => {
  if (!e.enabled && !e.state.on)
    return [
      h.p
        .class('plat-note')
        .children(
          'Set ',
          code(h, 'limits.edgeRequestsPerMinute'),
          ' and ',
          code(h, 'limits.edgeFloorAt'),
          ' in ',
          code(h, 'platform.config.ts'),
          ' and deploy the platform to block floods at the edge.',
        ),
    ];
  const seen = e.totals.blocked + e.totals.allowed;
  const minutes = QUERY_RESOLUTION_MS[e.res] / 60_000;
  // The unit the threshold is in: an hour's or a day's points are averaged.
  const points = e.points.map((p) => ({
    ts: p.ts,
    allowed: p.allowed / minutes,
    blocked: p.blocked / minutes,
  }));
  // Now, as the answer came (it doesn't say when it was read), not the last bucket's end: the axis
  // ends on it, and the bucket still counting is hatched.
  const read = AsyncResult.isSuccess(result) ? result.timestamp : Date.now();
  const last = e.points.at(-1);
  const now = Math.min(read, (last === undefined ? read : Date.parse(last.ts)) + QUERY_RESOLUTION_MS[e.res]);
  const moment = momentFormat(utc);
  const figure = (label: string, value: string, note: string) =>
    h.div
      .key(label)
      .children(h.dt.children(label), h.dd.children(value), h.dd.class('plat-figure-note').children(note));
  return [
    h.dl
      .class('plat-figures')
      .children(
        figure(
          'Turns on at',
          e.threshold === undefined ? '—' : fmtCount(e.threshold),
          'requests a minute, whole edge',
        ),
        figure('Limit', e.limit === undefined ? '—' : fmtCount(e.limit), 'per client, per app, a minute'),
        figure('Allowed · 24h', fmtNum(e.totals.allowed), 'requests let through'),
        figure(
          'Blocked · 24h',
          fmtNum(e.totals.blocked),
          seen === 0 ? 'no requests seen' : `${fmtPct(e.totals.blocked / seen)} of requests seen`,
        ),
      ),
    e.state.why === undefined || e.state.since === undefined
      ? null
      : h.p
          .class('plat-note')
          .children(`${e.state.on ? 'Turned on' : 'Turned off'} ${moment(e.state.since)}: ${e.state.why}.`),
    seen === 0
      ? h.p.class('plat-note').children('No requests reached the edge in the last 24 hours.')
      : h.div.children(
          h.p
            .class('plat-chart-title')
            .children(
              e.res === '1m'
                ? 'Requests a minute · the busiest minute of each bar · 24h'
                : `Requests a minute · averaged over each ${e.res === '1h' ? 'hour' : 'day'} · 24h`,
            ),
          PointsChart(h, {
            points,
            res: e.res,
            series: [
              { key: 'allowed', label: 'Allowed', color: 'var(--data)' },
              { key: 'blocked', label: 'Blocked', color: 'var(--warn-edge)' },
            ],
            unit: 'per_minute',
            height: 150,
            merge: 'peak',
            threshold: e.threshold === undefined ? undefined : { value: e.threshold, label: 'Turns on at' },
            ariaLabel: 'Requests a minute the edge floor allowed and blocked',
            time: { range: '24h' },
            window: { from: now - 86_400_000, to: now },
            now,
            utc,
          }),
        ),
    !e.state.on
      ? null
      : e.samples.length === 0
        ? h.p.class('plat-note').children('Nothing blocked in the last three hours.')
        : h.div.class('table-frame plat-samples').children(
            h.table
              .class('tbl')
              .attr('aria-label', 'Blocked requests')
              .children(
                h.thead.children(
                  h.tr.children(
                    ['Blocked', 'Host', 'Client', 'Request'].map((name) =>
                      h.th.key(name).attr('scope', 'col').children(name),
                    ),
                  ),
                ),
                h.tbody.children(
                  e.samples
                    .slice(0, SAMPLES)
                    .map((s, i) =>
                      h.tr
                        .key(`${s.at}:${s.client}:${s.path}:${i}`)
                        .children(
                          h.td.class('whitespace-nowrap tabular').children(moment(s.at)),
                          h.td.class('mono').children(s.host),
                          h.td
                            .class('whitespace-nowrap')
                            .children(
                              h.span.class('mono').children(s.client),
                              s.country === undefined
                                ? null
                                : h.span.class('t-secondary pl-1.5').children(s.country),
                            ),
                          h.td.class('mono break-all').children(`${s.method} ${s.path}`),
                        ),
                    ),
                ),
              ),
          ),
  ];
};
