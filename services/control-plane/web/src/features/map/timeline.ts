/**
 * Under the map, the page's window: when each deploy went live, when each open issue began, and the
 * requests with their failures. It's there to say what changed as something broke; pointing at a
 * bar says its time and figures.
 */
import type { Issue } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema, type View } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { deploymentTitle, servedOf, switchedWords } from '#domain/deployments';
import { fmtNum, fmtPct, inSentence } from '#domain/format';
import { issueTitle } from '#domain/issues';
import { bucketFormat, rangeLabel, timeFormat } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { deploymentHref, Here, issueHref, issuesHref } from '../../links.ts';
import { ListIssues } from '../../queries/changes.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetView } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { PHONE } from '../../shell/viewport.ts';
import { Unread, UnreadCell } from '../../ui/ErrorState.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Skeleton } from '../../ui/parts.ts';
import { deploymentName } from '../deployments/parts.ts';
import { groupMarks, labelMarks, type Mark, roundTimes } from './marks.ts';

/** Bars at most; a window's buckets are the finest that keep to it. */
const MOST_BARS = 60;
const BARS_H = 30;
const ROW_H = 34;
/** The bars' units across. Not milliseconds: a browser lays out no box wider than 2^25 pixels. */
const PLOT_W = 1000;
/** Px either side of a mark that are its own to point at: a thumb needs more than a mouse. */
const REACH = { mouse: 7, thumb: 20 } as const;

const phoneNow = (): boolean => globalThis.matchMedia?.(PHONE).matches ?? false;

const TimelineMessage = UiSchema.TaggedEnum({
  Measured: { width: Schema.Finite },
  PointedAt: { bar: Schema.NullOr(Schema.Finite) },
  ChangedPhone: { phone: Schema.Boolean },
});

const MeasuresPlot = Mount.makeStream('MeasuresPlot', { args: {} }, (plot: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new ResizeObserver(() => Queue.offerUnsafe(queue, plot.clientWidth));
        observer.observe(plot);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ),
  ).pipe(Stream.changes),
);

interface DeployMark extends Mark {
  readonly href: string;
  readonly name: string;
  readonly title: string;
  readonly stage: string;
  readonly did: 'deployed' | 'rolled back' | 'rolled forward';
  /** Of another stage than the map's. */
  readonly other: boolean;
  readonly live: boolean;
}
interface IssueMark extends Mark {
  readonly href: string;
  readonly title: string;
  readonly tone: 'bad' | 'warn';
}

export const MapTimeline = Html.component({
  name: 'MapTimeline',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    /** The live deployment, ringed. */
    live: Schema.optional(Schema.String),
    /** The stage has no server: its requests are those the edge answered. */
    edgeOnly: Schema.Boolean,
    /** The server's requests, as the map counts them: whole bars count from before the window begins. */
    served: Schema.optional(Schema.Finite),
  }),
  model: Schema.Struct({
    width: Schema.Finite,
    bar: Schema.NullOr(Schema.Finite),
    phone: Schema.Boolean,
  }),
  message: TimelineMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    requests: {
      query: GetView,
      args: ({ props, reads }) => {
        const metric = props.edgeOnly ? ('edge_requests' as const) : ('requests' as const);
        return {
          app: props.app,
          stage: props.stage,
          window: windowArgs(props.here.time, reads.prefs.refreshMs),
          res: resolutionOf(props.here.time, MOST_BARS),
          queries: [
            { metric, stat: 'count' as const },
            { metric, stat: 'count' as const, filter: { status: ['5xx' as const] } },
          ],
        };
      },
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app }) },
    issues: {
      query: ListIssues,
      args: ({ props }) => ({ app: props.app, stage: props.stage, status: 'open' as const }),
    },
  },
  restore: (model) => ({ ...model, bar: null, phone: phoneNow() }),
}).make({
  init: () => ({ width: 0, bar: null, phone: phoneNow() }),
  subscriptions: () => [
    HtmlSubscription.onMediaQuery(PHONE, (phone) => TimelineMessage.ChangedPhone({ phone })),
  ],
  update: {
    Measured: ($, { width }) => (width === $.model.width ? $.model : $.evolve({ width })),
    PointedAt: ($, { bar }) => $.evolve({ bar }),
    ChangedPhone: ($, { phone }) => (phone === $.model.phone ? $.model : $.evolve({ phone })),
  },
  view: (h, model) => {
    const { app, stage, here, live, edgeOnly } = h.props;
    const { utc } = h.reads.prefs;
    const { requests, deployments, issues } = h.queries;
    const read = AsyncResult.isSuccess(requests) ? requests.value : undefined;
    const now = read?.now ?? Date.now();
    const { from, to } = drawnWindow(here.time, read?.at ?? now);
    const { width, phone } = model;
    const xOf = (t: number) => ((t - from) / (to - from)) * width;
    const pct = (t: number) => `${((t - from) / (to - from)) * 100}%`;
    const reach = phone ? REACH.thumb : REACH.mouse;
    const when = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const end =
      here.time.to === undefined ? timeFormat(utc, { hour: '2-digit', minute: '2-digit' })(to) : when(to);
    const inWindow = (t: number) => t >= from && t <= to;
    const zone = utc ? ' UTC' : '';

    const deploys = AsyncResult.isSuccess(deployments)
      ? servedOf(deployments.value).flatMap(({ deployment: d, at, switched }, _, served) => {
          if (!inWindow(at)) return [];
          const last = served.findLast((each) => each.deployment.id === d.id)?.at === at;
          return [
            {
              key: switched === undefined ? d.id : `${d.id}@${at}`,
              t: at,
              href: deploymentHref(app, { ...here, stage: d.stage as StageName }, d.id),
              name: d.stage === stage ? deploymentName(d) : d.stage,
              title:
                switched === undefined
                  ? deploymentTitle(d)
                  : `${switchedWords(switched, d.id)}: ${deploymentTitle(d)}`,
              stage: d.stage,
              did: switched === undefined ? 'deployed' : switched.forward ? 'rolled forward' : 'rolled back',
              other: d.stage !== stage,
              live: d.id === live && last,
            } satisfies DeployMark,
          ];
        })
      : undefined;
    const began = AsyncResult.isSuccess(issues)
      ? issues.value.issues.flatMap((issue): ReadonlyArray<IssueMark> => {
          const t = Date.parse(issue.firstSeen ?? '');
          const firing = issue.status === 'firing';
          // One that began before the window has no mark in it, unless it still goes on.
          if (!Number.isFinite(t) || t > to || (t < from && !firing)) return [];
          return [
            {
              key: issue.id,
              t: Math.max(t, from),
              href: issueHref(app, here, issue.id),
              title: issueTitle(issue),
              tone: toneOf(issue),
              ...(firing ? { lasts: true as const } : {}),
            },
          ];
        })
      : undefined;
    const firing = began?.filter((mark) => mark.lasts) ?? [];
    const firingFrom = firing.length === 0 ? undefined : Math.min(...firing.map((mark) => mark.t));
    const own = deploys?.filter((mark) => !mark.other) ?? [];

    const failed = AsyncResult.isFailure(requests) && read === undefined;
    const [all, bad] = (read?.responses ?? []).map((response) => ({
      times: response.timestamps.map((ts) => Date.parse(ts)),
      values: response.timestamps.map((_, i) =>
        response.series.reduce((n, series) => n + (series.values[i] ?? 0), 0),
      ),
    }));
    const step = all === undefined ? 0 : (all.times[1] ?? to) - (all.times[0] ?? from);
    const bars = (all?.times ?? []).map((t, i) => ({
      t,
      n: all!.values[i]!,
      failed: Math.min(all!.values[i]!, bad?.values[i] ?? 0),
    }));
    const total = (edgeOnly ? undefined : h.props.served) ?? bars.reduce((n, bar) => n + bar.n, 0);
    const failures = bars.reduce((n, bar) => n + bar.failed, 0);
    const most = Math.max(1, ...bars.map((bar) => bar.n));
    const pointed = model.bar === null ? undefined : bars[model.bar];
    const label = here.time.from === undefined ? rangeLabel(here.time.range ?? '24h') : 'This range';

    const labels = new Map(
      width === 0 || phone || deploys === undefined
        ? []
        : labelMarks(
            deploys.map((mark) => ({
              key: mark.key,
              x: xOf(mark.t),
              width: mark.name.length * 6.7 + (mark.live ? 32 : 0),
            })),
            width,
            firingFrom === undefined ? undefined : xOf(firingFrom),
          ).map((each) => [each.key, each.side] as const),
    );

    /** A group's marks, and one target over them that lists them when there's more than one. */
    const row = <A extends Mark & { readonly href: string }>(
      marks: ReadonlyArray<A>,
      draw: (mark: A, link: boolean) => View.Content<typeof TimelineMessage.Type>,
      entry: (mark: A) => MenuEntry,
      noun: string,
    ): ReadonlyArray<View.Content<typeof TimelineMessage.Type>> =>
      (width === 0 ? [] : groupMarks(marks, xOf, width, reach)).flatMap((group) => {
        const only = group.marks.length === 1;
        const left = Math.max(0, group.from);
        return [
          ...group.marks.map((mark) => draw(mark, only)),
          ...(only
            ? []
            : [
                h.span
                  .key(`many:${group.marks[0]!.key}`)
                  .class('map-tl-many')
                  .style({
                    left: `${left}px`,
                    width: `${Math.min(group.to, width) - left}px`,
                  })
                  .children(
                    MenuButton(h, {
                      key: `many:${group.marks[0]!.key}`,
                      props: {
                        look: 'icon',
                        label: `${group.marks.length} ${noun}`,
                        heading: `${group.marks.length} ${noun}`,
                        entries: group.marks.map(entry),
                        align: 'center',
                      },
                    }),
                  ),
              ]),
        ];
      });
    const none = (text: string) => h.span.key('none').class('map-tl-none').children(text);
    const unread = [
      ...(deploys === undefined && AsyncResult.isFailure(deployments) ? ['deploys'] : []),
      ...(began === undefined && AsyncResult.isFailure(issues) ? ['issues'] : []),
      ...(failed ? ['requests'] : []),
    ];
    /** A row whose read failed. They mostly fail together, so the first says it for them all. */
    const lost = (noun: string) =>
      unread.includes(noun)
        ? h.span
            .key('none')
            .class('map-tl-none')
            .children(
              unread[0] === noun
                ? `Couldn’t load the ${inSentence(unread)}`
                : UnreadCell(h, `Couldn’t load the ${noun}`),
            )
        : null;

    return h.section
      .class('map-tl')
      .attr('aria-label', label)
      .children(
        h.div.class('map-tl-labels').children(
          h.span.children('Deploys'),
          h.span.children(
            'Issues',
            firing.length === 0
              ? null
              : h.a
                  .class('map-tl-firing')
                  .attr('href', firing.length === 1 ? firing[0]!.href : issuesHref(app, here))
                  .children(`${firing.length} firing`),
          ),
          h.span.children(
            'Requests ',
            read === undefined
              ? failed
                ? Unread(h, 'Couldn’t load the requests', 'requests')
                : Skeleton(h, 'inline-block h-2.5 w-8 align-middle')
              : h.b.children(fmtNum(total)),
          ),
        ),
        h.div
          .class('map-tl-plot')
          .onMount(MeasuresPlot({}).pipe(Mount.map((next) => TimelineMessage.Measured({ width: next }))))
          .children(
            firingFrom === undefined ? null : h.span.class('map-tl-fail').style({ left: pct(firingFrom) }),
            own.map((mark) =>
              h.span
                .key(`guide:${mark.key}`)
                .class('map-tl-guide')
                .style({ left: pct(mark.t) }),
            ),
            h.div
              .class('map-tl-row')
              .attr('data-row', 'deploys')
              .children(
                deploys === undefined
                  ? lost('deploys')
                  : deploys.length === 0
                    ? none('No deploys in this range')
                    : row(
                        deploys,
                        (mark, link) => {
                          const side = labels.get(mark.key);
                          const look = (link ? h.a.attr('href', mark.href) : h.span)
                            .key(mark.key)
                            .class('map-tl-dep')
                            .attrs({
                              'data-other': mark.other ? '' : undefined,
                              'data-live': mark.live ? '' : undefined,
                              'data-side': side,
                              'aria-hidden': link ? undefined : 'true',
                              'aria-label': link
                                ? `${mark.stage} ${mark.did} ${when(mark.t)}${zone}: ${mark.title}`
                                : undefined,
                              title: `${when(mark.t)}${zone} · ${mark.stage}\n${mark.title}`,
                            })
                            .style({ left: pct(mark.t) });
                          return look.children(
                            h.i,
                            side === undefined
                              ? null
                              : h.span
                                  .class('map-tl-name')
                                  .children(
                                    h.span.class('mono').children(mark.name),
                                    mark.live ? ' · live' : null,
                                  ),
                          );
                        },
                        (mark) => ({
                          value: mark.key,
                          label: mark.title,
                          href: mark.href,
                          detail: `${when(mark.t)}${mark.other ? ` · ${mark.stage}` : ''}`,
                        }),
                        'deploys',
                      ),
              ),
            h.div
              .class('map-tl-row')
              .attr('data-row', 'issues')
              .children(
                began === undefined
                  ? lost('issues')
                  : began.length === 0
                    ? none('None began in this range')
                    : row(
                        began,
                        (mark, link) =>
                          (link ? h.a.attr('href', mark.href) : h.span)
                            .key(mark.key)
                            .class(mark.lasts ? 'map-tl-band' : 'map-tl-iss')
                            .attrs({
                              'data-tone': mark.tone,
                              'aria-hidden': link ? undefined : 'true',
                              'aria-label': link ? `${mark.title}, since ${when(mark.t)}${zone}` : undefined,
                              title: `${when(mark.t)}${zone}${mark.lasts ? ' to now' : ''}\n${mark.title}`,
                            })
                            .style({ left: pct(mark.t) }),
                        (mark) => ({
                          value: mark.key,
                          label: mark.title,
                          href: mark.href,
                          detail: when(mark.t),
                        }),
                        'issues',
                      ),
              ),
            h.div
              .class('map-tl-row')
              .attrs({
                'data-row': 'requests',
                'data-dimmed': read !== undefined && requests.waiting ? '' : undefined,
              })
              .on('pointerleave', TimelineMessage.PointedAt({ bar: null }))
              .children(
                read === undefined
                  ? lost('requests')
                  : total === 0
                    ? none('No requests in this range')
                    : [
                        h.svg
                          .key('bars')
                          .attrs({
                            viewBox: `0 0 ${PLOT_W} ${ROW_H}`,
                            preserveAspectRatio: 'none',
                            role: 'img',
                            'aria-label': `${fmtNum(total)} requests, ${fmtNum(failures)} failed`,
                          })
                          .children(
                            bars.flatMap((bar, i) => {
                              const unit = PLOT_W / (to - from);
                              const left = Math.max(0, bar.t - from) * unit;
                              const wide = Math.min(to - from, bar.t + step - from) * unit - left;
                              if (bar.n === 0 || wide <= 0) return [];
                              const tall = Math.max(1, (bar.n / most) * BARS_H);
                              const red = bar.failed === 0 ? 0 : Math.max(2, (bar.failed / most) * BARS_H);
                              const rect = (key: string, name: string, y: number, height: number) =>
                                h.rect
                                  .key(`${key}${i}`)
                                  .class(name)
                                  .attrs({
                                    x: (left + wide * 0.14).toFixed(3),
                                    y: y.toFixed(2),
                                    width: (wide * 0.72).toFixed(3),
                                    height: height.toFixed(2),
                                  });
                              return [
                                rect('n', 'map-tl-bar', ROW_H - tall, tall),
                                ...(red === 0 ? [] : [rect('f', 'map-tl-5xx', ROW_H - tall, red)]),
                              ];
                            }),
                          ),
                        ...bars.map((bar, i) =>
                          h.span
                            .key(`col:${bar.t}`)
                            .class('map-tl-col')
                            .style({
                              left: pct(Math.max(from, bar.t)),
                              width: `${((Math.min(to, bar.t + step) - Math.max(from, bar.t)) / (to - from)) * 100}%`,
                            })
                            .on('pointerenter', TimelineMessage.PointedAt({ bar: i })),
                        ),
                        pointed === undefined
                          ? null
                          : h.span
                              .key('tip')
                              .class('tip map-tl-tip')
                              .attr('aria-hidden', 'true')
                              .attr('data-end', pointed.t > (from + to) / 2 ? '' : undefined)
                              .style({
                                left: pct(Math.min(to, Math.max(from, pointed.t + step / 2))),
                              })
                              .children(
                                h.span
                                  .class('map-tl-when')
                                  .children(
                                    `${bucketFormat(pointed.t, pointed.t + step, utc)(pointed.t)}${zone}`,
                                  ),
                                h.span.children(
                                  h.b.children(fmtNum(pointed.n)),
                                  pointed.n === 1 ? ' request' : ' requests',
                                ),
                                pointed.failed === 0
                                  ? null
                                  : h.span.children(
                                      h.b.children(fmtNum(pointed.failed)),
                                      ` failed · ${fmtPct(pointed.failed / pointed.n)}`,
                                    ),
                              ),
                      ],
              ),
            h.div.class('map-tl-axis').children(
              roundTimes(from, to, width, utc, end).map((tick) =>
                h.span
                  .key(String(tick.t))
                  .style({ left: pct(tick.t) })
                  .children(tick.text),
              ),
              width === 0 ? null : h.span.key('end').attr('data-end', '').children(end),
            ),
          ),
      );
  },
});

const toneOf = (issue: Issue): 'bad' | 'warn' =>
  issue.kind === 'dead' || issue.kind === 'down' || issue.status === 'firing' ? 'bad' : 'warn';
