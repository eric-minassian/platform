/**
 * Everything a visit did, in order, beside its replay: pages with how they loaded, calls, errors,
 * clicks and what the app tracked, all of it or one kind at a time. Recorded, a line's time plays the
 * replay from there, the line it's on is marked as it plays, and what's still to come is quieter.
 */
import type { Vital } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { Mount, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import {
  fmtOffset,
  fmtVital,
  RATING_LABEL,
  RATING_TONE,
  ratingOf,
  VITAL_LABELS,
  VITAL_NAMES,
} from '#domain/analytics';
import { fmtMs, fmtNum } from '#domain/format';
import { spansKept } from '#domain/trace';
import { errorHref, flagHref, type Here, traceHref } from '../../links.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Skeleton, SkeletonText } from '../../ui/parts.ts';
import { valueLabel } from '../analytics/parts.ts';
import { framesOf } from '../issues/stack.ts';
import { type Kind, KINDS, type Moment, type PageMoment } from './moments.ts';

export type Show = Kind | 'all';
export const Show = Schema.Literals(['all', ...KINDS]);

const KIND_LABELS: Record<Show, string> = {
  all: 'All',
  page: 'Pages',
  network: 'Network',
  error: 'Errors',
  click: 'Clicks',
};
const ICONS: Record<Moment['kind'], IconName> = {
  page: 'file',
  network: 'network',
  error: 'bug',
  click: 'mouse-pointer-click',
  event: 'zap',
};
const NONE: Record<Kind, string> = {
  page: 'No pages in this session',
  network: 'No calls in this session',
  error: 'No errors in this session',
  click: 'No clicks in this session',
};

/** The id of a moment's button, which focus goes back to when the sheet it opened closes. */
const momentId = (i: number) => `session-moment-${i}`;

/** Keeps the replay's moment in view as it plays, where the timeline scrolls on its own beside it. */
const FollowMoment = Mount.makeStream(
  'FollowMoment',
  { args: { current: Schema.Finite } },
  (list: HTMLElement, initial, changes) => {
    const follow = (current: number) => {
      const row = list.querySelector<HTMLElement>(`:scope > [data-at="${current}"]`);
      if (row === null || getComputedStyle(list).overflowY === 'visible') return;
      const view = list.getBoundingClientRect();
      const at = row.getBoundingClientRect();
      // A margin at either edge, so the moment never sits on the list's edge.
      if (at.top >= view.top + 40 && at.bottom <= view.bottom - 40) return;
      list.scrollTo({
        top: list.scrollTop + at.top - view.top - list.clientHeight / 3,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      });
    };
    return Stream.fromEffect(Effect.sync(() => follow(initial.current))).pipe(
      Stream.concat(Stream.mapEffect(changes, ({ current }) => Effect.sync(() => follow(current)))),
      Stream.drain,
    );
  },
);

const linesOf = (held: string): string => `session-lines:${held}`;

/**
 * The timeline's box, the same loading as loaded, which keeps how tall its lines are once they're `drawn`.
 */
const frame = <M, H extends View.Input<M>, B extends View.Input<M>>(
  h: Html.H<M>,
  held: string,
  drawn: boolean,
  head: H,
  body: B,
) =>
  h.aside
    .key('timeline')
    .class('ses-timeline')
    .onMount(HoldsHeights({ key: linesOf(held), parts: '.ses-line', reading: !drawn }))
    .attr('aria-label', 'Session timeline')
    .children(h.div.class('ses-timeline-head').children(head), body);

export const Timeline = <M>(
  h: Html.H<M>,
  options: {
    /** What its lines' heights are kept under, for the ones that stand in for them. */
    readonly held: string;
    readonly app: AppName;
    readonly here: Here;
    readonly moments: ReadonlyArray<Moment>;
    readonly start: number;
    /** The replay's moment; null where there's none to be at. */
    readonly now: number | null;
    /**
     * Recorded: a line plays from its time, and plain clicks are in the recording, so they're known
     * once it has been read (`clicks`).
     */
    readonly recorded: boolean;
    readonly clicks: boolean;
    readonly show: Show;
    readonly onShow: (show: Show) => M;
    readonly onPlay: (ts: number, opener: string) => M;
  },
) => {
  const { moments, start, now, recorded, show } = options;
  const numbered = moments.map((moment, i) => ({ moment, i }));
  const shown = show === 'all' ? numbered : numbered.filter(({ moment }) => moment.kind === show);
  const current = now === null ? -1 : (shown.findLast(({ moment }) => moment.ts <= now)?.i ?? -1);
  const countOf = (kind: Kind) => moments.filter((moment) => moment.kind === kind).length;
  return frame(
    h,
    options.held,
    // One kind of them alone isn't what the next load draws.
    show === 'all',
    h.div
      .class('tabs')
      .attrs({ role: 'group', 'aria-label': 'Show' })
      .children(
        (['all', ...KINDS] as const).map((value) =>
          h.button
            .key(value)
            .class('tab')
            .attrs({ type: 'button', 'aria-pressed': value === show ? 'true' : 'false' })
            .on('click', options.onShow(value))
            .children(
              KIND_LABELS[value],
              value === 'all' || (value === 'click' && recorded && !options.clicks)
                ? null
                : h.span.class('tab-count').children(fmtNum(countOf(value))),
            ),
        ),
      ),
    shown.length === 0
      ? h.p
          .class('ses-timeline-none')
          .children(
            show === 'click' && recorded && !options.clicks
              ? 'Clicks are in the recording. They’re listed here once it’s read.'
              : show === 'all'
                ? 'Nothing was logged in this session'
                : NONE[show],
          )
      : h.ol
          .class('ses-lines')
          .attrs({ 'aria-label': 'Moments', 'data-scroll-list': '' })
          .onMount(FollowMoment({ current }))
          .children(
            shown.map(({ moment, i }) => {
              const offset = fmtOffset(moment.ts - start);
              const { body, way } = lineOf(h, options.app, options.here, moment);
              return h.li
                .key(String(i))
                .class('ses-line')
                .attrs({
                  'data-kind': moment.kind,
                  'data-at': String(i),
                  'aria-current': i === current ? 'step' : undefined,
                  'data-ahead': now !== null && moment.ts > now ? '' : undefined,
                })
                .children(
                  recorded
                    ? h.button
                        .class('ses-line-at')
                        .attrs({
                          id: momentId(i),
                          type: 'button',
                          'aria-label': `Play from ${offset}`,
                          title: 'Play from here',
                        })
                        .on('click', options.onPlay(moment.ts, momentId(i)))
                        .children(offset)
                    : h.span.class('ses-line-at').children(offset),
                  h.span
                    .class('ses-line-icon')
                    .attr('aria-hidden', 'true')
                    .children(
                      Icon(
                        h,
                        moment.kind === 'event' && moment.line.t === 'exposure' ? 'flag' : ICONS[moment.kind],
                        's',
                      ),
                    ),
                  h.div.class('ses-line-body').children(body),
                  way,
                );
            }),
          ),
  );
};

/** The way out of a line to what it's about, there on hover, on focus and on the line being played. */
const wayTo = <M>(h: Html.H<M>, href: string, icon: IconName, label: string, of: string) =>
  h.a
    .class('btn ses-line-way')
    .attrs({ href, 'data-variant': 'link', 'data-size': 'xs', 'aria-label': `${label} of ${of}` })
    .children(Icon(h, icon, 's'), label);

const CALL_FAILURE: Record<'network' | 'abort' | 'timeout', string> = {
  network: 'Never reached the server',
  abort: 'Aborted',
  timeout: 'Timed out',
};

interface Line<M> {
  readonly body: View.Input<M>;
  readonly way: View.Input<M>;
}

const lineOf = <M>(h: Html.H<M>, app: AppName, here: Here, moment: Moment): Line<M> => {
  switch (moment.kind) {
    case 'page':
      return { body: pageLine(h, moment), way: [] };
    case 'network': {
      const { line } = moment;
      const name = `${line.method} ${line.t === 'req' ? (line.path ?? line.route) : line.route}`;
      const main = h.div.class('ses-line-main mono').children(name);
      if (line.t === 'call') {
        return {
          body: [
            main,
            h.div.class('ses-line-sub').children(
              h.span
                .class('ses-line-status')
                .attr('data-tone', 'bad')
                .children(line.reason === 'http' ? String(line.status) : CALL_FAILURE[line.reason]),
              fmtMs(line.ms),
            ),
          ],
          way: [],
        };
      }
      return {
        body: [
          main,
          h.div.class('ses-line-sub').children(
            h.span
              .class('ses-line-status')
              .attr('data-tone', line.status >= 500 ? 'bad' : line.status >= 400 ? 'warn' : undefined)
              .children(String(line.status)),
            fmtMs(line.dur),
          ),
        ],
        way:
          line.trace === undefined
            ? []
            : wayTo(
                h,
                traceHref(app, here, line.trace, line.ts, spansKept(line), 'req'),
                'chart-gantt',
                'Trace',
                name,
              ),
      };
    }
    case 'error': {
      const { line } = moment;
      const frames = line.stack === undefined ? [] : framesOf(line.stack).frames;
      const top = frames.find((each) => each.own) ?? frames[0];
      const text = `${line.name}: ${line.message}`;
      return {
        body: [
          h.div.class('ses-line-main').children(text),
          h.div.class('ses-line-sub mono').children(top?.text.replace(/^at /, '') ?? line.path ?? ''),
        ],
        way: wayTo(h, errorHref(app, here, line.fingerprint), 'circle-dot', 'Issue', text),
      };
    }
    case 'click': {
      const { how, target } = moment;
      const words =
        how === 'rage'
          ? [h.span.class('ses-line-bad').children('Rage click'), target === undefined ? '' : ' on ']
          : how === 'dead'
            ? ['Click that did nothing', target === undefined ? '' : ' on ']
            : ['Click on '];
      return {
        body: h.div.class('ses-line-main').children(
          words,
          // Known only by when it was until the recording is read.
          target === undefined
            ? null
            : target === ''
              ? SkeletonText(h, 'button › Save')
              : h.span.class('mono').children(target),
        ),
        way: [],
      };
    }
    case 'event': {
      const { line } = moment;
      if (line.t === 'exposure') {
        return {
          body: [
            h.div.class('ses-line-main mono').children(line.flag),
            h.div.class('ses-line-sub').children('Read as ', h.span.class('mono').children(line.variant)),
          ],
          way: wayTo(h, flagHref(app, here, line.flag), 'flag', 'Flag', line.flag),
        };
      }
      const said = [
        ...Object.entries(line.props ?? {}).map(([key, value]) => `${key} ${String(value)}`),
        ...(line.src === 'server' ? ['sent by the server'] : []),
      ];
      return {
        body: [
          h.div.class('ses-line-main mono').children(line.name),
          said.length === 0 ? null : h.div.class('ses-line-sub').children(said.join(' · ')),
        ],
        way: [],
      };
    }
    default:
      return moment satisfies never;
  }
};

/** A page: its path, how the visit came to it where it's the first, and what its load measured. */
const pageLine = <M>(h: Html.H<M>, page: PageMoment): View.Input<M> => {
  const note = [
    ...(page.entry === undefined
      ? []
      : [`Entry · ${page.entry.ref ?? valueLabel('channel', page.entry.channel).toLowerCase()}`]),
    ...(page.scroll === undefined ? [] : [`scrolled ${Math.round(page.scroll)}%`]),
  ].join(' · ');
  const groups = [VITALS_FELT, VITALS_LOADED]
    .map((group) => group.filter((vital) => page.vitals[vital] !== undefined))
    .filter((group) => group.length > 0);
  return [
    h.div.class('ses-line-main mono').children(page.path),
    note === '' ? null : h.div.class('ses-line-sub').children(note.replace(/^./, (c) => c.toUpperCase())),
    groups.length === 0
      ? null
      : h.div.class('ses-vitals').children(
          groups.map((group, i) =>
            h.span
              .key(String(i))
              .class('ses-vitals-group')
              .children(group.map((vital) => vitalOf(h, vital, page.vitals[vital]))),
          ),
        ),
  ];
};

/** Core Web Vitals first, then the load's own: each group wraps whole where the timeline is narrow. */
const VITALS_FELT: ReadonlyArray<Vital> = ['lcp', 'inp', 'cls'];
const VITALS_LOADED: ReadonlyArray<Vital> = ['fcp', 'ttfb'];

const vitalOf = <M>(h: Html.H<M>, vital: Vital, value: number | undefined) => {
  const rating = ratingOf(vital, value);
  return h.span
    .key(vital)
    .class('ses-vital')
    .attr(
      'title',
      rating === undefined ? undefined : `${VITAL_NAMES[vital]}: ${RATING_LABEL[rating].toLowerCase()}`,
    )
    .children(
      `${VITAL_LABELS[vital]} `,
      h.span.class('dot').attrs({
        'data-tone': rating === undefined ? undefined : RATING_TONE[rating],
        'aria-hidden': 'true',
      }),
      h.span.class('tabular').children(fmtVital(vital, value)),
    );
};

const LOADING_WORDS = [
  '/collections/:id',
  'GET /api/items',
  'search.run',
  'button › Refresh now',
  'GET /api/collections/:id',
] as const;

/** Rows past a screen or two are only work while they load. */
const MOST_ROWS_LOADING = 24;

/** The timeline while the session is read: as many lines as this browser saw it with, else a few. */
export const TimelineLoading = <M>(h: Html.H<M>, held: string, rows: number | undefined) =>
  frame(
    h,
    held,
    false,
    h.div
      .class('tabs')
      .attr('aria-hidden', 'true')
      .children(
        (['all', ...KINDS] as const).map((value) =>
          h.span
            .key(value)
            .class('tab')
            .children(
              KIND_LABELS[value],
              value === 'all' ? null : h.span.class('tab-count').children(SkeletonText(h, '0')),
            ),
        ),
      ),
    h.ol
      .class('ses-lines')
      .attr('aria-busy', 'true')
      .children(
        heldRows(linesOf(held), Math.min(Math.max(rows ?? 12, 1), MOST_ROWS_LOADING)).map((room, i) =>
          h.li
            .key(String(i))
            .class('ses-line')
            .style(room)
            .children(
              h.span.class('ses-line-at').children(SkeletonText(h, '0:00')),
              h.span.class('ses-line-icon').children(Skeleton(h, 'size-3 rounded-full')),
              h.div
                .class('ses-line-body')
                .children(
                  h.div
                    .class('ses-line-main')
                    .children(SkeletonText(h, LOADING_WORDS[i % LOADING_WORDS.length] ?? '')),
                  h.div.class('ses-line-sub').children(SkeletonText(h, '200 45ms')),
                ),
            ),
        ),
      ),
  );
