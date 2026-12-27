/**
 * One dead letter: what its last attempt threw and from where, what it carried, and how it got
 * here. Its stack, its first failure and its deployment are its runs' (`attempts.ts`); where those
 * aren't known, the letter's own words stand alone.
 */
import { DeadLetterItem } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { agoFormat, momentFormat, shortId, shortTraceId } from '#domain/format';
import { GAVE_UP } from '#domain/jobs';
import { deploymentHref, Here, issueHref, jobHref, traceHref } from '../../links.ts';
import { GetTrace } from '../../queries/trace.ts';
import { ListTraces } from '../../queries/traces.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { KeyValues, QuietLink, SkeletonText, Status } from '../../ui/parts.ts';
import { PayloadCode } from '../form/PayloadCode.ts';
import { framesOf } from '../issues/stack.ts';
import { attemptsArgs, attemptsOf } from './attempts.ts';
import { payloadGist } from './run.ts';

export const LetterDetails = Html.component({
  name: 'LetterDetails',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    letter: DeadLetterItem,
    /** The attempts its config gives it. */
    attempts: Schema.optional(Schema.Finite),
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    runs: { query: ListTraces, args: ({ props }) => attemptsArgs(props), dropPrevious: true },
    last: {
      query: GetTrace,
      args: ({ props: { app, stage, letter }, queries }) => {
        const run = AsyncResult.isSuccess(queries.runs)
          ? attemptsOf(letter, queries.runs.value.value.traces).at(-1)
          : undefined;
        return run === undefined ? undefined : { app, stage, trace: run.trace, at: Date.parse(run.ts) };
      },
      dropPrevious: true,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, here, letter, attempts } = h.props;
    const { utc } = h.reads.prefs;
    const { runs: listed, last: trace } = h.queries;
    const when = momentFormat(utc, 'second');
    const at = (iso: string) => `${when(iso)}${utc ? ' UTC' : ''}`;
    const gist = payloadGist(letter.preview);
    const reading = AsyncResult.isInitial(listed) && listed.waiting;
    const runs = AsyncResult.isSuccess(listed) ? attemptsOf(letter, listed.value.value.traces) : [];
    const [first] = runs;
    const last = runs.at(-1);
    const thrown = `${letter.error.name}: ${letter.error.message}`;
    const stack = AsyncResult.isSuccess(trace)
      ? trace.value.events.findLast((event) => event.t === 'err')?.stack
      : undefined;
    return h.div
      .key(letter.id)
      .class('job-run')
      .children(
        h.div.class('job-run-head').children(
          h.p.class('job-run-title').children(
            gist === undefined ? null : h.span.class('job-run-gist').children(gist),
            h.span
              .class('job-run-id')
              .attr('title', letter.id)
              .children(letter.id.length > 12 ? letter.id.slice(0, 8) : letter.id),
          ),
          h.div
            .class('item-facts')
            .children(
              Status(
                h,
                'bad',
                letter.attempts === null
                  ? 'Failed'
                  : `Failed ${letter.attempts} of ${Math.max(letter.attempts, attempts ?? 0)}`,
              ),
              letter.failedAt === null
                ? null
                : h.time
                    .attrs({ datetime: letter.failedAt, title: when(letter.failedAt) })
                    .children(agoFormat(utc)(letter.failedAt)),
              h.span.children('kept 14 days'),
            ),
        ),
        h.div.class('job-error').children(
          h.b.children(thrown),
          (stack === undefined ? [] : framesOf(stack).frames).map((frame, i) =>
            h.span
              .key(`${i}:${frame.text}`)
              .class('job-error-frame')
              .attr('data-own', frame.own ? '' : undefined)
              .children(frame.text),
          ),
        ),
        // What it failed on, and the ways out of it, are its issue's.
        letter.kind === 'unknown'
          ? null
          : h.p.children(
              QuietLink(h, issueHref(app, here, `dead:${letter.kind}:${letter.name}`), 'Open the issue'),
            ),
        h.section.class('insp-section').children(
          h.h3.children('Payload'),
          letter.preview === ''
            ? h.p.class('job-note').children('It carries nothing.')
            : PayloadCode(h, {
                payload: letter.preview,
                cut: isCut(letter.preview),
              }),
        ),
        h.section.class('insp-section').children(
          h.h3.children('Delivery'),
          KeyValues(h, [
            [
              'First failed',
              reading && letter.attempts !== 1
                ? SkeletonText(h, 'Dec 25, 22:34:27')
                : runs.length < 2 || first === undefined
                  ? null
                  : at(new Date(Date.parse(first.ts) + first.dur).toISOString()),
            ],
            ['Last failed', letter.failedAt === null ? 'Not recorded' : at(letter.failedAt)],
            ['Given up by', GAVE_UP[letter.source]],
            [
              'Deployment',
              reading
                ? SkeletonText(h, 'tasgq7dp')
                : last?.rev === undefined
                  ? null
                  : h.a
                      .class('link mono')
                      .attr('href', deploymentHref(app, here, last.rev))
                      .children(shortId(last.rev)),
            ],
            [
              'Last run',
              reading
                ? SkeletonText(h, '0001c954')
                : last !== undefined
                  ? h.a
                      .class('link mono')
                      .attr(
                        'href',
                        traceHref(app, here, last.trace, Date.parse(last.ts), last.recorded, 'job'),
                      )
                      .children(shortTraceId(last.trace))
                  : letter.kind === 'unknown' || letter.kind === 'cron'
                    ? null
                    : QuietLink(
                        h,
                        jobHref(app, here, letter.kind, letter.name, {
                          outcome: 'failed',
                          ...(gist === undefined || gist.includes('·') ? {} : { q: gist }),
                        }),
                        'Failed runs',
                      ),
            ],
            ['Message', h.span.class('mono break-all').children(letter.id)],
          ]),
        ),
      );
  },
});

/** A preview the API cut is JSON without its end. */
const isCut = (preview: string) => {
  try {
    JSON.parse(preview);
    return false;
  } catch {
    return true;
  }
};
