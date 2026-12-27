/**
 * When a cron runs: the days around today with a mark for each run, made and to come, then the runs
 * themselves, the next ones over the last. What it will do comes from its schedule, what it did from
 * its log lines, so a run that didn't happen shows as a mark that's missing, not as one that failed.
 */
import type { TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { counted, fmtMs, momentFormat, relTime } from '#domain/format';
import { aheadText, runsAhead, runsBetween, scheduleWords } from '#domain/schedule';
import { timeFormat } from '#domain/time';
import { Here } from '../../links.ts';
import { ListRequests, requestId } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { PageBody } from '../../ui/Page.ts';
import { Section, SkeletonText, Status } from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { runStatus, StaleFlash } from '../logs/rows.ts';
import { errorParts } from './run.ts';
import { RunPanel } from './RunPanel.ts';
import { JobTarget } from './send.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** How far back its runs are read: two of a weekly one's. */
const BACK = { range: '14d' } as const;
/** The runs to come in the table. */
const NEXT = 4;
/** The most marks a strip holds before they run into each other. */
const MARKS = 60;

/** How soon after its time a scheduled run starts at the latest: later, someone ran it. */
const ON_TIME = 5 * MIN;

/** Whether a run is off its schedule: one started by hand (a retry is its first try's). */
export const isByHand = (
  run: Pick<TraceSummary, 'ts' | 'attempt'>,
  schedule: string,
  timezone: string | undefined,
): boolean => {
  if ((run.attempt ?? 1) > 1) return false;
  const at = Date.parse(run.ts);
  // `rate(…)` has no times to be off.
  return (
    runsAhead(schedule, timezone, at, 1).length > 0 &&
    runsBetween(schedule, timezone, at - ON_TIME, at + 1_000, 1).length === 0
  );
};

/** A stretch of time and its marks: days, or for a cron that runs often, the hours around now. */
export interface Strip {
  readonly from: number;
  readonly to: number;
  readonly unit: 'day' | 'hours';
  readonly ticks: ReadonlyArray<number>;
}

const dayStart = (now: number, utc: boolean, days: number) => {
  const at = new Date(now);
  if (utc) {
    at.setUTCHours(0, 0, 0, 0);
    at.setUTCDate(at.getUTCDate() + days);
  } else {
    at.setHours(0, 0, 0, 0);
    at.setDate(at.getDate() + days);
  }
  return at.getTime();
};

/** The stretch drawn around now: three days back and four ahead, a day of a frequent cron, or none. */
export const stripFor = (
  schedule: string,
  timezone: string | undefined,
  now: number,
  utc: boolean,
): Strip | undefined => {
  if (runsAhead(schedule, timezone, now, 1).length === 0) return undefined;
  const ticks = Array.from({ length: 8 }, (_, i) => dayStart(now, utc, i - 3));
  const [from, to] = [ticks[0]!, dayStart(now, utc, 5)];
  if (runsBetween(schedule, timezone, from, to, MARKS + 1).length <= MARKS)
    return { from, to, unit: 'day', ticks };
  const hour = Math.floor(now / HOUR) * HOUR;
  const day = { from: hour - 12 * HOUR, to: hour + 12 * HOUR };
  return runsBetween(schedule, timezone, day.from, day.to, MARKS + 1).length <= MARKS
    ? { ...day, unit: 'hours', ticks: Array.from({ length: 8 }, (_, i) => day.from + i * 3 * HOUR) }
    : undefined;
};

const ScheduleMessage = UiSchema.TaggedEnum({
  OpenedRun: { item: Schema.String },
  ClosedRun: {},
  ClickedMore: {},
});
type Msg = typeof ScheduleMessage.Type;

export const ScheduleEvents = UiSchema.TaggedEnum({ Opened: { item: Schema.NullOr(Schema.String) } });

export const Schedule = Html.component({
  name: 'Schedule',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    job: JobTarget,
    schedule: Schema.String,
    timezone: Schema.optional(Schema.String),
    item: Schema.NullOr(Schema.String),
  }),
  model: Schema.Null,
  message: ScheduleMessage,
  events: ScheduleEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    runs: {
      query: ListRequests,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(BACK, reads.prefs.refreshMs),
        f: { jobs: [`cron:${props.job.name}`] },
      }),
    },
  },
}).make({
  init: () => null,
  update: {
    OpenedRun: ($, { item }) => $.emit(ScheduleEvents.Opened({ item: item === $.props.item ? null : item })),
    ClosedRun: ($) => $.emit(ScheduleEvents.Opened({ item: null })),
    ClickedMore: ($) => $.loadMore('runs'),
  },
  view: (h) => {
    const { app, stage, here, job, schedule, timezone, item } = h.props;
    const { utc } = h.reads.prefs;
    const now = Date.now();
    const result = h.queries.runs;
    const held = Option.getOrUndefined(AsyncResult.value(result));
    const runs = held?.items ?? [];
    const next = runsAhead(schedule, timezone, now, NEXT);
    const strip = stripFor(schedule, timezone, now, utc);
    const words = scheduleWords(schedule, timezone);
    const row =
      item === null
        ? undefined
        : (runs.find((run) => requestId(run) === item) ?? runs.find((run) => run.trace === item));
    const open = row === undefined ? item : requestId(row);
    const when = momentFormat(utc);
    // Every row with its day, the ones ahead and today's too: they are read down the column.
    const short = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const clock = timeFormat(utc, { hour: '2-digit', minute: '2-digit' });
    const kept = `cron-runs:${app}/${stage}/${job.name}`;
    const byHand = (run: TraceSummary) => isByHand(run, schedule, timezone);
    const note =
      next.length === 0
        ? 'Its next runs aren’t known: a rate counts from when it was deployed'
        : held === undefined
          ? `next ${next.length}`
          : `next ${next.length}${runs.length === 0 ? '' : ` and last ${runs.length}`}`;
    return PageBody(h, {
      children: [
        h.section
          .key('strip')
          .class('section')
          .attr('aria-label', 'Schedule')
          .children(
            h.header
              .class('section-head')
              .children(
                h.h2.class('section-title').children(words),
                words.startsWith(schedule) ? null : h.span.class('section-note mono').children(schedule),
              ),
            strip === undefined ? null : stripView(h, strip, { runs, schedule, timezone, now, utc, byHand }),
          ),
        Section(h, {
          title: 'Runs',
          note,
          children: [
            StaleFlash(h, result, { noun: 'runs', utc }),
            h.div.class('table-frame').children(
              h.table
                .id(h.id('list'))
                .class('tbl cron-runs')
                .onMount(HoldsHeights({ key: kept, parts: 'tr.cron-now ~ tr', reading: held === undefined }))
                .attr('aria-label', 'Runs')
                .children(
                  h.thead.children(
                    h.tr.children(
                      h.th.attr('scope', 'col').class('cron-c-when').children('When'),
                      h.th.attr('scope', 'col').class('cron-c-status').children('Status'),
                      h.th.attr('scope', 'col').class('cron-c-result').children('Result'),
                      h.th
                        .attrs({ scope: 'col', 'data-numeric': '' })
                        .class('cron-c-took')
                        .children('Duration'),
                    ),
                  ),
                  h.tbody.children(
                    next
                      .toReversed()
                      .map((at) =>
                        h.tr
                          .key(`next:${at}`)
                          .children(
                            h.td
                              .class('cron-c-when')
                              .children(
                                h.time
                                  .attrs({ datetime: new Date(at).toISOString(), title: when(at) })
                                  .children(short(at)),
                              ),
                            h.td.class('cron-c-status t-secondary').children('Scheduled'),
                            h.td.class('cron-c-result t-secondary').children(aheadText(at, now)),
                            h.td.attr('data-numeric', '').class('cron-c-took t-secondary').children('—'),
                          ),
                      ),
                    h.tr
                      .key('now')
                      .class('cron-now')
                      .children(
                        h.td
                          .attr('colspan', '4')
                          .children(h.span.children(`Now · ${clock(now)}${utc ? ' UTC' : ''}`)),
                      ),
                    held === undefined
                      ? AsyncResult.isFailure(result)
                        ? h.tr.key('failed').children(
                            h.td.attr('colspan', '4').children(
                              ErrorState(h, {
                                key: 'failed',
                                props: {
                                  title: 'Couldn’t load its past runs',
                                  failure: failureOf(result),
                                  inline: true,
                                  flush: true,
                                },
                              }),
                            ),
                          )
                        : heldRows(kept, 3).map((room, i) =>
                            h.tr
                              .key(`reading:${i}`)
                              .attr('aria-busy', 'true')
                              .style(room)
                              .children(
                                h.td.class('cron-c-when').children(SkeletonText(h, 'Dec 24, 07:00')),
                                h.td.class('cron-c-status').children(SkeletonText(h, 'Succeeded')),
                                h.td.class('cron-c-result').children(SkeletonText(h, 'Sent 212 digests')),
                                h.td
                                  .attr('data-numeric', '')
                                  .class('cron-c-took')
                                  .children(SkeletonText(h, '244ms')),
                              ),
                          )
                      : runs.length === 0
                        ? h.tr
                            .key('none')
                            .children(
                              h.td
                                .attr('colspan', '4')
                                .class('t-secondary')
                                .children('No runs in the last 14 days'),
                            )
                        : runs.map((run) =>
                            pastRow(h, run, requestId(run) === open, byHand(run), short, when),
                          ),
                  ),
                ),
            ),
            held === undefined
              ? null
              : ShowMore(h, {
                  list: h.id('list'),
                  count: runs.length,
                  more: held.more,
                  noun: 'more runs',
                  text: 'Show 50 more',
                  onMore: ScheduleMessage.ClickedMore(),
                }),
          ],
        }).key('runs'),
      ],
      inspector:
        item === null
          ? undefined
          : RunPanel(h, {
              key: 'run',
              props: {
                app,
                stage,
                here,
                job,
                reading: false,
                item: open ?? item,
                ...(row === undefined ? {} : { row }),
              },
              onEmit: { Closed: () => ScheduleMessage.ClosedRun(), Started: () => undefined },
            }),
    });
  },
});

const pastRow = (
  h: Html.H<Msg>,
  run: TraceSummary,
  selected: boolean,
  byHand: boolean,
  short: (at: string) => string,
  when: (at: string) => string,
) => {
  const id = requestId(run);
  const { tone, word } = runStatus(run.failed, run.next);
  const error = run.failed && run.said !== undefined ? errorParts(run.said) : undefined;
  return Row(h, { open: ScheduleMessage.OpenedRun({ item: id }), selected, item: id })
    .key(id)
    .children(
      h.td
        .class('cron-c-when')
        .children(h.time.attrs({ datetime: run.ts, title: when(run.ts) }).children(short(run.ts))),
      h.td
        .class('cron-c-status')
        .children(
          Status(h, tone, word),
          byHand ? h.span.class('cron-by-hand').children('ran now') : null,
          (run.attempt ?? 1) > 1 ? h.span.class('cron-by-hand').children(`attempt ${run.attempt}`) : null,
        ),
      h.td
        .class('cron-c-result job-c-result')
        .children(
          error === undefined
            ? (run.said ?? h.span.class('t-secondary').children('—'))
            : error.name === undefined
              ? h.b.children(error.message)
              : [h.b.children(error.name), ' ', error.message],
        ),
      h.td.attr('data-numeric', '').class('cron-c-took').children(fmtMs(run.dur)),
    );
};

const stripView = (
  h: Html.H<Msg>,
  strip: Strip,
  o: {
    readonly runs: ReadonlyArray<TraceSummary>;
    readonly schedule: string;
    readonly timezone: string | undefined;
    readonly now: number;
    readonly utc: boolean;
    readonly byHand: (run: TraceSummary) => boolean;
  },
) => {
  const { now, utc } = o;
  const left = (at: number) => `${(((at - strip.from) / (strip.to - strip.from)) * 100).toFixed(3)}%`;
  const wide =
    strip.unit === 'day'
      ? timeFormat(utc, { weekday: 'short', month: 'short', day: 'numeric' })
      : timeFormat(utc, { hour: '2-digit', minute: '2-digit' });
  const narrow = strip.unit === 'day' ? timeFormat(utc, { day: 'numeric' }) : wide;
  const when = momentFormat(utc, 'minute');
  const ahead = runsBetween(o.schedule, o.timezone, now, strip.to, MARKS);
  const made = o.runs.filter((run) => Date.parse(run.ts) >= strip.from);
  const failed = made.filter((run) => run.failed).length;
  return h.div
    .class('cron-strip')
    .attrs({
      role: 'img',
      'aria-label': `${counted(made.length, 'run')} since ${when(strip.from)}${failed === 0 ? '' : `, ${failed} failed`}; ${ahead.length} more before ${when(strip.to)}`,
    })
    .children(
      strip.ticks.map((at) =>
        h.span
          .key(`tick:${at}`)
          .class('cron-tick')
          .style({ left: left(at) })
          .children(
            h.span.class('cron-tick-wide').children(wide(at)),
            h.span.class('cron-tick-narrow').children(narrow(at)),
          ),
      ),
      made.map((run) =>
        h.span
          .key(requestId(run))
          .class('cron-mark')
          .attrs({
            'data-past': '',
            'data-by-hand': o.byHand(run) ? '' : undefined,
            'data-failed': run.failed ? '' : undefined,
            title: `${when(run.ts)}: ${runStatus(run.failed, run.next).word.toLowerCase()}${o.byHand(run) ? ', ran now' : ''}`,
          })
          .style({ left: left(Date.parse(run.ts)) }),
      ),
      ahead.map((at) =>
        h.span
          .key(`next:${at}`)
          .class('cron-mark')
          .attr('title', `${when(at)}: ${aheadText(at, now)}`)
          .style({ left: left(at) }),
      ),
      h.span
        .key('now')
        .class('cron-strip-now')
        .attr('title', `Now, ${relTime(new Date(now).toISOString())}`)
        .style({ left: left(now) }),
    );
};
