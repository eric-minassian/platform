/**
 * One row of Logs, as Requests and Live both draw it: when, how it ended, what it was, how long it
 * took and where it ran. Requests has it of each trace; Live, of each line as it arrives.
 */
import './rows.css';
import type { LogLine, TraceSummary } from '@ericminassian/platform-core';
import { absurd, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtMs, type ListMoment, listDayFormat, listMomentFormat } from '#domain/format';
import { durationShare, failedWith, sourceOfKind, sourceOfStream } from '#domain/logs';
import { timeFormat } from '#domain/time';
import { failureReason } from '../../ui/ErrorState.ts';
import { Flash, Skeleton, Status } from '../../ui/parts.ts';
import { RetryButton } from '../../ui/Retry.ts';

export interface RowFacts {
  /** A request's code, set as an identifier; or how a run or a line fared, in a word. */
  readonly code?: number | undefined;
  readonly status?: { readonly tone: 'ok' | 'warn' | 'bad'; readonly word: string } | undefined;
  /** `GET`, `QUEUE`, `VIEW`: what kind of thing `what` names. */
  readonly verb?: string | undefined;
  readonly what: string;
  readonly tone?: 'warn' | 'bad' | undefined;
  /** Beside it, quieter: a run's payload and attempt, a page an error was on. */
  readonly note?: string | undefined;
  readonly error?: string | undefined;
  /** Ms. */
  readonly dur?: number | undefined;
  readonly source: string;
}

/** `GET /api/items/:id`, `queue refresh`, `view /board`: the word before the name, and the name. */
const split = (name: string) => {
  const space = name.indexOf(' ');
  return space < 0
    ? { verb: undefined, what: name }
    : { verb: name.slice(0, space).toUpperCase(), what: name.slice(space + 1) };
};

/** How a run ended, in words: one that failed and will be tried again says that. */
export const runStatus = (
  failed: boolean,
  next: TraceSummary['next'],
): { readonly tone: 'ok' | 'warn' | 'bad'; readonly word: string } =>
  !failed
    ? { tone: 'ok', word: 'Succeeded' }
    : next === 'retry'
      ? { tone: 'warn', word: 'Retrying' }
      : { tone: 'bad', word: 'Failed' };

const runNote = (payload: string | undefined, attempt: number | undefined) =>
  [payload, attempt === undefined || attempt < 2 ? undefined : `attempt ${attempt}`]
    .filter((part) => part !== undefined && part !== '')
    .join(' · ') || undefined;

export const factsOfTrace = (t: TraceSummary): RowFacts => ({
  ...split(t.name),
  ...(t.kind === 'req' && t.status !== undefined ? { code: t.status } : {}),
  ...(t.kind === 'job'
    ? {
        status: runStatus(t.failed, t.next),
        note: runNote(t.payload, t.attempt),
        ...(t.failed ? { error: failedWith(t.said) } : {}),
      }
    : {}),
  // A page view's is its first paint, and a route change in a single-page app has none.
  ...(t.dur > 0 ? { dur: t.dur } : {}),
  source: sourceOfKind(t.kind),
});

/** A line as a row: what its event says it was, or its message where it's a plain one. */
export const factsOfLine = (line: LogLine): RowFacts => {
  const source = sourceOfStream(line.stream);
  const e = line.event;
  const level: RowFacts['status'] =
    line.level === 'error'
      ? { tone: 'bad', word: 'Error' }
      : line.level === 'warn'
        ? { tone: 'warn', word: 'Warning' }
        : undefined;
  const tone = level?.tone === 'bad' || level?.tone === 'warn' ? level.tone : undefined;
  switch (e?.t) {
    case 'req':
      return { code: e.status, verb: e.method, what: e.route, dur: e.dur, source };
    case 'job':
      return {
        status: runStatus(e.status === 'error', e.next),
        verb: e.kind.toUpperCase(),
        what: e.name,
        note: runNote(e.payload, e.attempt),
        ...(e.status === 'error' ? { error: failedWith(e.said) } : {}),
        dur: e.dur,
        source,
      };
    case 'view':
      return { verb: 'VIEW', what: e.path, source };
    case 'leave':
      return { verb: 'LEAVE', what: e.path, note: `after ${fmtMs(e.ms)}`, source };
    case 'track':
      return { verb: 'EVENT', what: e.name, source };
    case 'call':
      return {
        ...(e.status > 0 ? { code: e.status } : { status: { tone: 'bad', word: 'Failed' } }),
        verb: e.method,
        what: e.route,
        note: 'from the browser',
        dur: e.ms,
        source,
      };
    case 'err':
      return {
        status: level ?? { tone: 'bad', word: 'Error' },
        what: `${e.name}: ${e.message}`,
        tone: 'bad',
        note: e.path ?? e.route ?? e.job,
        source,
      };
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'coll':
    case 'exposure':
    case 'replay':
    case 'span':
    case undefined:
      return { status: level, what: line.message, tone, source };
    default:
      return absurd(e);
  }
};

/** A row's time and its day, made once per setting, so a row isn't built again for a new formatter. */
const memo = <A>(make: (utc: boolean) => A) => {
  const made = new Map<boolean, A>();
  return (utc: boolean): A => {
    const known = made.get(utc);
    if (known !== undefined) return known;
    const next = make(utc);
    made.set(utc, next);
    return next;
  };
};
export const rowTime: (utc: boolean) => (ts: string) => ListMoment = memo((utc) =>
  listMomentFormat(utc, 'ms'),
);

/** Each row's day, where they aren't all today's: over the first of each. */
export const daysOver = (moments: ReadonlyArray<string>, utc: boolean): ReadonlyArray<string | undefined> => {
  const dayOf = listDayFormat(utc);
  const days = moments.map((ts) => dayOf(ts));
  const several = days.some((day) => day !== days[0]);
  return days.map((day, i) =>
    (i === 0 ? day !== undefined || several : day !== days[i - 1]) ? (day ?? 'Today') : undefined,
  );
};

/** `text` with the first place it has what was searched for marked. */
export const highlight = <M>(h: Html.H<M>, text: string, q: string | undefined) => {
  const needle = q?.trim();
  if (!needle || /^[{"?]/.test(needle)) return text;
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return text;
  return h.span.children(
    text.slice(0, i),
    h.mark.class('log-match').children(text.slice(i, i + needle.length)),
    text.slice(i + needle.length),
  );
};

const statusCell = <M>(h: Html.H<M>, facts: RowFacts): View.Content<M> =>
  facts.code !== undefined
    ? h.span
        .class('logs-status mono')
        .attr('data-tone', facts.code >= 500 ? 'bad' : facts.code >= 400 ? 'warn' : undefined)
        .children(String(facts.code))
    : h.span
        .class('logs-status')
        .children(
          facts.status === undefined
            ? h.span.class('t-secondary').children('—')
            : Status(h, facts.status.tone, facts.status.word),
        );

/** The row's cells. The day is over the rows it's of, so only a screen reader hears it here. */
export const RowCells = <M>(h: Html.H<M>, facts: RowFacts, moment: ListMoment, q: string | undefined) =>
  h.span.class('contents').children(
    h.span
      .class('logs-time')
      .attr('title', moment.full)
      .children(
        moment.day === undefined ? null : h.span.class('sr-only').children(`${moment.day}, `),
        moment.time,
      ),
    statusCell(h, facts),
    h.span.class('logs-what').children(
      facts.verb === undefined ? null : h.span.class('logs-verb').children(facts.verb),
      h.span
        .class('logs-name')
        .attrs({ 'data-tone': facts.tone, title: facts.what })
        .children(highlight(h, facts.what, q)),
      facts.note === undefined
        ? null
        : h.span
            .class('logs-note')
            .attr('title', facts.note)
            .children(highlight(h, facts.note, q)),
      facts.error === undefined ? null : h.span.class('logs-error').children(facts.error),
    ),
    facts.dur === undefined
      ? h.span.class('logs-dur')
      : h.span.class('logs-dur').children(
          // On a log scale and neutral: the status already says what failed.
          h.span
            .class('logs-dur-bar')
            .attr('aria-hidden', 'true')
            .children(h.span.style({ width: `${(durationShare(facts.dur) * 100).toFixed(1)}%` })),
          h.span.class('tabular').children(fmtMs(facts.dur)),
        ),
    h.span.class('logs-source').children(facts.source),
  );

/** The columns' names, held over the rows. */
export const RowHead = <M>(h: Html.H<M>, what = 'Request, run or page view') =>
  h.div
    .class('logs-row logs-head')
    .attr('aria-hidden', 'true')
    .children(h.span('Time'), h.span('Status'), h.span(what), h.span('Duration'), h.span('Source'));

/** Rows on their way, in the rows' own columns. */
export const RowSkeletons = <M>(h: Html.H<M>, label: string) =>
  h.div
    .key('reading')
    .class('logs-rows')
    .attrs({ 'aria-busy': 'true', role: 'group', 'aria-label': label })
    .children(
      Array.from({ length: 18 }, (_, i) =>
        h.div
          .key(String(i))
          .class('logs-row')
          .attr('data-loading', '')
          .children(
            h.span.class('logs-time').children(Skeleton(h, 'h-2.5 w-20')),
            h.span.class('logs-status').children(Skeleton(h, 'h-2.5 w-6')),
            h.span
              .class('logs-what')
              .children(
                Skeleton(h, 'h-2.5 w-8 flex-none'),
                Skeleton(h, 'h-2.5').style({ width: `${[34, 48, 27, 41, 30, 54, 38][i % 7]}%` }),
              ),
            h.span.class('logs-dur').children(Skeleton(h, 'logs-dur-bar'), Skeleton(h, 'h-2.5 w-9')),
            h.span.class('logs-source').children(Skeleton(h, 'h-2.5 w-10')),
          ),
      ),
    );

/** Over rows held from an earlier read, when a newer one failed: since when they're old, and Retry. */
export const StaleFlash = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<unknown, ApiFailure>,
  options: {
    /** What the list is of: "lines". */ readonly noun: string;
    readonly utc: boolean;
  },
) => {
  if (!AsyncResult.isFailure(result) || Option.isNone(result.previousSuccess)) return null;
  const readAt = timeFormat(options.utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' })(
    result.previousSuccess.value.timestamp,
  );
  return h.div.class('logs-flash').children(
    Flash(h, {
      tone: 'warn',
      alert: true,
      title: `Couldn’t load ${options.noun} newer than ${readAt}`,
      children: [failureReason(failureOf(result))],
      actions: [
        RetryButton(h, { key: 'retry', props: { size: 's', ...(result.waiting ? { waiting: true } : {}) } }),
      ],
    }),
  );
};
