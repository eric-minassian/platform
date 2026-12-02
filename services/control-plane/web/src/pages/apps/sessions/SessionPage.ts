/**
 * One browser session: where it came from and on what, its replay when it
 * was recorded, and its timeline, which is every page view and how it went
 * (time visible, vitals), every event, error, failed call and flag read, and
 * the server requests its pages made, each linking its trace. Picking a moment
 * on the timeline plays the replay from there; as the replay plays, the
 * timeline follows it.
 */
import { SESSION_MAX_MS, type SessionResponse, type SessionSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { countOf, fmtOffset, fmtSpan, VITAL_LABELS } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, type Tone } from '#domain/format';
import { resolveWindow, timeFormat } from '#domain/time';
import { ValueText, valueLabel } from '../../../features/analytics/parts.ts';
import { VitalValue } from '../../../features/analytics/Vitals.ts';
import { ReplayMarker, ReplayPlayer, ReplaySeek } from '../../../features/replay/ReplayPlayer.ts';
import {
  errorsHref,
  flagHref,
  type Here,
  hereOf,
  logsHref,
  pageHref,
  stageOf,
  timeOf,
  traceHref,
} from '../../../links.ts';
import { GetReplay, GetSession } from '../../../queries/sessions.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { Icon, type IconName } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, Panel, Skeleton } from '../../../ui/parts.ts';

const SessionRoute = AppRoute.subset(['Session']);
type SessionRoute = typeof SessionRoute.Type;

type Item = SessionResponse['items'][number];

/** How far either side of `at` the session's lines are read: a session lasts a day at most. */
const AROUND = SESSION_MAX_MS + 3_600_000;

const Range = Schema.Struct({ from: Schema.Finite, to: Schema.Finite });
type Range = typeof Range.Type;

/** The range the session's reads cover: around its moment from a link, else the window the page opened with. */
const rangeOf = (route: SessionRoute, opened: Range | null): Range | null =>
  route.search.at !== undefined ? { from: route.search.at - AROUND, to: route.search.at + AROUND } : opened;

/** Reads the clock: without a moment from a link, a relative window is resolved once, when the page opens. */
const ReadNow = Command.make('ReadSessionNow', {}, () => Clock.currentTimeMillis);

const SessionMessage = UiSchema.TaggedEnum({
  ReadClock: { now: Schema.Finite },
  PickedMoment: { ts: Schema.Finite },
  PlayedTo: { ts: Schema.Finite },
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
});
type SessionMessage = typeof SessionMessage.Type;

export const SessionPage = Html.component({
  name: 'SessionPage',
  props: Schema.Struct({ route: SessionRoute }),
  model: Schema.Struct({
    /** The window the page opened with, when no link gave a moment: a relative one moves every minute, and the session it found doesn't. */
    opened: Schema.NullOr(Range),
    /** A moment picked on the timeline, for the replay to play from. */
    seek: Schema.NullOr(ReplaySeek),
    /** The replay's moment: the timeline's items up to it are what it has shown. */
    now: Schema.NullOr(Schema.Finite),
  }),
  message: SessionMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without the
  // viewer's preferences, which the console always has above its pages.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    session: {
      query: GetSession,
      args: ({ props, model }) => {
        const range = rangeOf(props.route, model.opened);
        return range === null
          ? undefined
          : {
              app: props.route.params.app,
              stage: stageOf(props.route),
              sid: props.route.params.sid,
              ...range,
            };
      },
    },
  },
}).make({
  init: ($) =>
    $.props.route.search.at !== undefined
      ? $.set({ opened: null, seek: null, now: null })
      : $.set({ opened: null, seek: null, now: null }).run(
          ReadNow.make().pipe(Command.map((now) => SessionMessage.ReadClock({ now }))),
        ),
  update: ($, message) => {
    return SessionMessage.match(message, {
      ReadClock: (msg) => {
        const w = resolveWindow(timeOf($.props.route), msg.now);
        return $.evolve({ opened: { from: w.from, to: w.to } });
      },
      PickedMoment: (msg) => $.evolve({ seek: { ts: msg.ts, nonce: ($.model.seek?.nonce ?? 0) + 1 } }),
      PlayedTo: (msg) => $.evolve({ now: msg.ts }),
      ClickedCopy: () =>
        $.run(
          CopyText.make({ text: $.props.route.params.sid }).pipe(
            Command.map((ok) => SessionMessage.CompletedCopy({ ok })),
          ),
        ),
      CompletedCopy: (msg) =>
        $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: msg.ok
            ? { id: 'copied-session', title: 'Copied the session id', type: 'success' }
            : { id: 'copied-session', title: "Couldn't copy to the clipboard", type: 'error' },
        }),
    });
  },
  head: ({ props }) => [Head.title(`Session ${props.route.params.sid} · ${props.route.params.app}`)],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const sid = route.params.sid;
    const stage = stageOf(route);
    const here = hereOf(route);
    const result = h.queries.session;
    const range = rangeOf(route, model.opened);
    const utc = h.reads.prefs?.utc ?? false;
    const data = AsyncResult.isSuccess(result) ? result.value : undefined;
    // A refresh that fails keeps what the page showed; a first read that fails says why.
    if (data === undefined) {
      const failure = failureOf(result);
      if (failure === undefined) return Page(h, { children: [header(h, { sid, utc }), ...loading(h)] });
      return Page(h, {
        children: [
          header(h, { sid, utc, failed: true }),
          Panel(h, {
            label: 'Session',
            children: [
              failure.kind === 'not_found'
                ? EmptyState(h, {
                    icon: 'play',
                    title: `No session ${sid} on ${stage}`,
                    children: [
                      'It may be older than the stage’s log retention, or from another stage. ',
                      h.a
                        .class('link')
                        .attr('href', pageHref(app, 'Sessions', here))
                        .children('All sessions'),
                    ],
                  })
                : h.p.class('t-secondary py-4').attr('role', 'alert').children(failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    const s = data.session;
    const start = Date.parse(s.start);
    const end = Date.parse(s.end);
    const items = data.items.filter((i) => i.event.t !== 'replay');
    const markers = items.flatMap((i): ReplayMarker[] => {
      const look = lookOf(i);
      return look.mark ? [{ ts: Date.parse(i.ts), tone: look.tone, label: look.title }] : [];
    });
    const logs = logsHref(
      app,
      { time: { from: start - 60_000, to: end + 60_000 }, stage: here.stage },
      { q: s.sid },
    );
    return Page(h, {
      children: [
        header(h, {
          sid: s.sid,
          utc,
          session: s,
          actions: [
            h.a.key('logs').class('btn').attr('href', logs).children(Icon(h, 'script'), 'View logs'),
            h.button
              .key('copy')
              .class('btn')
              .attr('type', 'button')
              .on('click', SessionMessage.ClickedCopy())
              .children(Icon(h, 'copy'), 'Copy id'),
          ],
        }),
        facts(h, s),
        items.length === 0
          ? Panel(h, {
              label: 'Timeline',
              children: [EmptyState(h, { title: 'Nothing recorded for this session in the window' })],
            })
          : h.div.class('session-frame').children(
              h.div
                .class('session-body')
                .attr('data-replay', s.replay ? '' : undefined)
                .children(
                  s.replay && range !== null
                    ? ReplayCard(h, {
                        key: `replay:${s.sid}`,
                        props: {
                          app,
                          stage,
                          sid: s.sid,
                          ...range,
                          span: { start, end },
                          markers,
                          seek: model.seek,
                        },
                        onEmit: { Time: ({ ts }) => SessionMessage.PlayedTo({ ts }) },
                      })
                    : null,
                  timeline(h, {
                    app,
                    here,
                    items,
                    start,
                    contained: s.replay,
                    now: s.replay ? model.now : null,
                    seekable: s.replay,
                  }),
                ),
            ),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// The header and the facts
// ---------------------------------------------------------------------------

const header = <M, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly sid: string;
    readonly utc: boolean;
    readonly session?: SessionSummary | undefined;
    /** The session couldn't be read: there's nothing to describe, so no line for it. */
    readonly failed?: boolean | undefined;
    readonly actions?: A | undefined;
  },
) => {
  const when = timeFormat(options.utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const s = options.session;
  return h.header.class('flex flex-wrap items-end gap-x-4 gap-y-2').children(
    // The title and its words keep room for themselves: on a phone, the actions wrap under them.
    h.div.class('grid min-w-0 flex-1 basis-[min(100%,20rem)] gap-0.5').children(
      h.h1
        .class('t-heading-xl flex min-w-0 flex-wrap items-baseline gap-x-2')
        .children(
          'Session ',
          h.span.class('mono t-secondary min-w-0 text-[18px] break-all').children(options.sid),
        ),
      s !== undefined
        ? h.p
            .class('t-secondary')
            .children(
              [
                when(s.start),
                fmtSpan(s.durationMs),
                countOf(s.pages, 'page', 'pages'),
                countOf(s.events, 'event', 'events'),
              ].join(' · '),
            )
        : options.failed
          ? null
          : // The description's own line box, so the header is as tall loading as loaded.
            h.p
              .class('flex items-center')
              .attr('aria-busy', 'true')
              .children('​', Skeleton(h, 'h-3.5 w-64 max-w-full')),
    ),
    options.actions === undefined
      ? null
      : h.div.class('flex flex-wrap items-center gap-2').children(options.actions),
  );
};

const FACT_LABELS = ['Entry', 'Came from', 'Where', 'Device', 'User', 'Errors'] as const;

/** Where the session entered and came from, where and on what, who, and its errors: cut to their cells, each whole as its title. */
const facts = (h: Html.H<SessionMessage>, s: SessionSummary) => {
  const device = [s.dev && valueLabel('device', s.dev), s.br, s.os].filter(Boolean).join(' · ');
  const values: Record<
    (typeof FACT_LABELS)[number],
    { readonly node: View.Input<SessionMessage>; readonly text: string }
  > = {
    Entry: { node: h.span.class('mono').children(s.entry), text: s.entry },
    'Came from':
      s.ref !== undefined
        ? { node: s.ref, text: s.ref }
        : s.ch !== undefined
          ? { node: valueLabel('channel', s.ch), text: valueLabel('channel', s.ch) }
          : { node: '—', text: 'Unknown' },
    Where:
      s.country !== undefined
        ? { node: ValueText(h, 'country', s.country), text: valueLabel('country', s.country) }
        : { node: 'Unknown', text: 'Unknown' },
    Device: { node: device || '—', text: device || 'Unknown' },
    User:
      s.user !== undefined
        ? { node: h.span.class('mono').children(s.user), text: s.user }
        : { node: 'Anonymous', text: 'Anonymous' },
    Errors: {
      node:
        s.errors > 0
          ? h.span
              .class('vital-value')
              .children(h.span.class('tone-dot').attr('data-tone', 'bad'), fmtNum(s.errors))
          : fmtNum(s.errors),
      text: countOf(s.errors, 'error', 'errors'),
    },
  };
  return h.dl
    .class('session-facts')
    .children(
      FACT_LABELS.map((label) =>
        h.div
          .key(label)
          .children(h.dt(label), h.dd.attr('title', values[label].text).children(values[label].node)),
      ),
    );
};

/** The page's shape while the session loads: its facts, and the replay's place beside the timeline's. */
const loading = (h: Html.H<SessionMessage>) => [
  h.div
    .key('facts')
    .class('session-facts')
    .attr('aria-busy', 'true')
    .children(
      FACT_LABELS.map((label) =>
        h.div
          .key(label)
          .children(h.span.class('t-secondary').children(label), Skeleton(h, 'h-3.5 w-20 my-[3px]')),
      ),
    ),
  h.div
    .key('body')
    .class('session-frame')
    .children(
      h.div
        .class('session-body')
        .attr('data-replay', '')
        .children(
          replayFrame(h, [Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')]),
          Panel(h, {
            title: 'Timeline',
            flush: true,
            children: [
              h.div
                .class('grid gap-3 px-5 py-4')
                .attr('aria-busy', 'true')
                .children(Array.from({ length: 6 }, (_, i) => Skeleton(h, 'h-4 w-full').key(String(i)))),
            ],
          }),
        ),
    ),
];

/** The replay's place while there's no player in it (loading, failed, gone): the player's proportions and its bar's height. */
const replayFrame = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.section
    .class('replay')
    .attr('aria-label', 'Replay')
    .children(
      h.div.class('replay-frame replay-frame-empty').children(children),
      h.div.class('replay-controls h-11'),
    );

// ---------------------------------------------------------------------------
// The replay, when the session was recorded
// ---------------------------------------------------------------------------

const ReplayCardEvents = UiSchema.TaggedEnum({ Time: { ts: Schema.Finite } });
const ReplayCardMessage = UiSchema.TaggedEnum({ PlayedTo: { ts: Schema.Finite } });

/** Reads the recording's chunks, then plays them; an expired one says so in the player's place. */
const ReplayCard = Html.component({
  name: 'SessionReplay',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    sid: Schema.String,
    from: Schema.Finite,
    to: Schema.Finite,
    span: Schema.Struct({ start: Schema.Finite, end: Schema.Finite }),
    markers: Schema.Array(ReplayMarker),
    seek: Schema.NullOr(ReplaySeek),
  }),
  model: Schema.Null,
  message: ReplayCardMessage,
  events: ReplayCardEvents,
  queries: {
    replay: {
      query: GetReplay,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        sid: props.sid,
        from: props.from,
        to: props.to,
      }),
    },
  },
}).make({
  init: () => null,
  update: ($, { ts }) => $.emit(ReplayCardEvents.Time({ ts })),
  view: (h) => {
    const result = h.queries.replay;
    const expired = () =>
      EmptyState(h, {
        icon: 'play',
        title: 'The recording has expired',
        children: ['Recordings are kept for 30 days.'],
      });
    if (AsyncResult.isSuccess(result)) {
      return result.value.chunks.length === 0
        ? replayFrame(h, [h.div.class('replay-cover').children(expired())])
        : ReplayPlayer(h, {
            key: h.props.sid,
            props: {
              chunks: result.value.chunks,
              markers: h.props.markers,
              span: h.props.span,
              seek: h.props.seek,
            },
            onEmit: { Time: ({ ts }) => ReplayCardMessage.PlayedTo({ ts }) },
          });
    }
    const failure = failureOf(result);
    return replayFrame(h, [
      failure === undefined
        ? Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')
        : h.div
            .class('replay-cover')
            .children(
              failure.kind === 'not_found'
                ? expired()
                : h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure)),
            ),
    ]);
  },
});

// ---------------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------------

interface Look {
  readonly icon: IconName;
  readonly tone: Tone;
  /** What happened, in a few words (also the replay marker's label). */
  readonly title: string;
  /** Shown on the replay's scrubber. */
  readonly mark: boolean;
}

const lookOf = (item: Item): Look => {
  const e = item.event;
  switch (e.t) {
    case 'view':
      return { icon: 'view-vertical', tone: 'info', title: `Viewed ${e.path}`, mark: true };
    case 'leave':
      return { icon: 'exit-full-screen', tone: 'muted', title: `Left ${e.path}`, mark: false };
    case 'track':
      return { icon: 'pointer', tone: 'muted', title: e.name, mark: true };
    case 'err':
      return { icon: 'status-warning', tone: 'bad', title: `${e.name}: ${e.message}`, mark: true };
    case 'call':
      return { icon: 'status-negative', tone: 'bad', title: `${e.method} ${e.route} failed`, mark: true };
    case 'exposure':
      return { icon: 'flag', tone: 'muted', title: `${e.flag} = ${e.variant}`, mark: false };
    case 'req':
      return {
        icon: 'arrow-right',
        tone: e.status >= 500 ? 'bad' : e.status >= 400 ? 'warn' : 'muted',
        title: `${e.method} ${e.route}`,
        mark: e.status >= 500,
      };
    // A session's own lines are its browser's and its requests'; anything else reads by its kind.
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'replay':
      break;
  }
  return { icon: 'script', tone: 'muted', title: e.t, mark: false };
};

/** The vitals a page reports as it's left; TTFB and FCP come with its view. */
const VITALS_OF_LEAVE = ['lcp', 'inp', 'cls'] as const;

const CALL_FAILURE: Record<'network' | 'abort' | 'timeout', string> = {
  network: 'never reached the server',
  abort: 'aborted',
  timeout: 'timed out',
};

/** Keeps the replay's moment in view as it plays: the list scrolls, never the page. */
const FollowMoment = Mount.makeStream(
  'FollowMoment',
  { args: { current: Schema.Finite } },
  (list: HTMLElement, initial, changes) => {
    const follow = (current: number) => {
      const scroller = list.parentElement;
      const li = current >= 0 ? list.children[current] : undefined;
      if (scroller === null || !(li instanceof HTMLElement) || scroller.scrollHeight <= scroller.clientHeight)
        return;
      const top = li.offsetTop - list.offsetTop;
      const bottom = top + li.offsetHeight;
      // A margin for the list's foot.
      if (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight - 48)
        scroller.scrollTo({
          top: Math.max(0, top - scroller.clientHeight / 3),
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        });
    };
    return Stream.fromEffect(Effect.sync(() => follow(initial.current))).pipe(
      Stream.concat(Stream.mapEffect(changes, ({ current }) => Effect.sync(() => follow(current)))),
      Stream.drain,
    );
  },
);

/** Items' keys, with the place of each repeat, so two lines alike are two rows. */
const keyed = (items: ReadonlyArray<Item>) => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = `${item.ts}:${item.stream}:${item.event.t}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: `${base}#${n}`, item };
  });
};

const timeline = (
  h: Html.H<SessionMessage>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly items: ReadonlyArray<Item>;
    readonly start: number;
    /** Beside the replay: it takes the replay's height and scrolls inside it. */
    readonly contained: boolean;
    readonly now: number | null;
    readonly seekable: boolean;
  },
) => {
  const { items, start, now, seekable } = options;
  const current = now === null ? -1 : items.findLastIndex((i) => Date.parse(i.ts) <= now);
  const count = countOf(items.length, 'entry', 'entries');
  return Panel(h, {
    title: 'Timeline',
    description: seekable ? `${count} · pick a time to play from there` : `${count}, oldest first`,
    flush: true,
    children: [
      h.div
        .class('session-timeline scrollbar-thin')
        .attr('data-contained', options.contained ? '' : undefined)
        .children(
          h.ol
            .class('flex flex-col pb-1')
            .attr('aria-label', 'Session timeline')
            .onMount(FollowMoment({ current }))
            .children(
              keyed(items).map(({ key, item }, i) => {
                const look = lookOf(item);
                const ts = Date.parse(item.ts);
                const offset = fmtOffset(ts - start);
                return h.li
                  .key(key)
                  .class('timeline-item')
                  .attrs({
                    'aria-current': i === current ? 'step' : undefined,
                    'data-tone': look.tone,
                    'data-ahead': now !== null && ts > now ? '' : undefined,
                  })
                  .children(
                    seekable
                      ? h.button
                          .class('timeline-at')
                          .attrs({ type: 'button', 'aria-label': `Play from ${offset}` })
                          .on('click', SessionMessage.PickedMoment({ ts }))
                          .children(offset)
                      : h.span.class('timeline-at').children(offset),
                    h.span
                      .class('timeline-icon')
                      .attrs({ 'aria-hidden': 'true', 'data-tone': look.tone })
                      .children(Icon(h, look.icon, 's')),
                    h.div.class('min-w-0').children(itemText(h, options.app, options.here, item)),
                  );
              }),
            ),
        ),
    ],
  });
};

const itemText = (h: Html.H<SessionMessage>, app: AppName, here: Here, item: Item) => {
  const e = item.event;
  switch (e.t) {
    case 'view':
      return h.div
        .class('flex min-w-0 flex-col')
        .children(
          h.span.class('truncate').children('Viewed ', h.span.class('mono').children(e.path)),
          e.ref !== undefined || e.ttfb !== undefined
            ? h.span
                .class('t-small t-secondary truncate')
                .children(
                  [
                    e.ref && `from ${e.ref}`,
                    e.ttfb !== undefined && `TTFB ${fmtMs(e.ttfb)}`,
                    e.fcp !== undefined && `FCP ${fmtMs(e.fcp)}`,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                )
            : null,
        );
    case 'leave':
      return h.div.class('flex min-w-0 flex-col gap-0.5').children(
        h.span
          .class('t-secondary truncate')
          .children(
            `${fmtSpan(e.ms)} on `,
            h.span.class('mono').children(e.path),
            e.scroll !== undefined ? `, scrolled ${Math.round(e.scroll)}%` : '',
            e.rage ? `, ${countOf(e.rage, 'rage click', 'rage clicks')}` : '',
          ),
        h.span.class('t-small flex flex-wrap gap-x-3').children(
          VITALS_OF_LEAVE.map((v) =>
            e[v] === undefined
              ? null
              : h.span
                  .key(v)
                  .class('inline-flex items-center gap-1')
                  .children(h.span.class('t-secondary').children(VITAL_LABELS[v]), VitalValue(h, v, e[v])),
          ),
        ),
      );
    case 'track':
      return h.span
        .class('flex min-w-0 flex-wrap items-baseline gap-x-2')
        .children(
          h.span.class('mono font-medium').children(e.name),
          e.props !== undefined && Object.keys(e.props).length > 0
            ? h.span.class('mono t-small t-secondary truncate').children(JSON.stringify(e.props))
            : null,
          e.src === 'server' ? h.span.class('t-small t-secondary').children('server') : null,
        );
    case 'err':
      // The message is what tells one error from another: two lines before it's cut.
      return h.span.class('flex min-w-0 flex-col').children(
        h.a
          .class('link timeline-error')
          .attrs({
            href: errorsHref(app, here, { fp: e.fingerprint, source: 'browser', status: 'all' }),
            title: `${e.name}: ${e.message}`,
          })
          .children(`${e.name}: ${e.message}`),
        e.path === undefined ? null : h.span.class('mono t-small t-secondary truncate').children(e.path),
      );
    case 'call':
      return h.span
        .class('flex min-w-0 flex-wrap items-baseline gap-x-2')
        .children(
          h.span
            .class('truncate')
            .children(
              h.span.class('mono t-small t-secondary').children(e.method),
              ' ',
              h.span.class('mono').children(e.route),
            ),
          h.span
            .class('text-[var(--bad)]')
            .children(e.reason === 'http' ? `answered ${e.status}` : CALL_FAILURE[e.reason]),
          h.span.class('t-small t-secondary tabular whitespace-nowrap').children(fmtMs(e.ms)),
        );
    case 'exposure':
      return h.span.class('t-secondary block truncate').children(
        'Flag ',
        h.a
          .class('link mono')
          .attrs({ href: flagHref(app, here, e.flag), 'data-plain': '' })
          .children(e.flag),
        ' read as ',
        h.span.class('mono text-[var(--text)]').children(e.variant),
      );
    case 'req':
      return h.span.class('flex min-w-0 items-baseline gap-x-2').children(
        h.span
          .class('min-w-0 truncate')
          .children(
            h.span.class('mono t-small t-secondary').children(e.method),
            ' ',
            h.span.class('mono').children(e.route),
          ),
        h.span
          .class('tabular')
          .children(
            e.status >= 400
              ? h.span
                  .class('vital-value')
                  .children(
                    h.span.class('tone-dot').attr('data-tone', e.status >= 500 ? 'bad' : 'warn'),
                    String(e.status),
                  )
              : String(e.status),
          ),
        h.span.class('t-small t-secondary tabular whitespace-nowrap').children(fmtMs(e.dur)),
        e.trace === undefined
          ? null
          : h.a
              .class('link timeline-trace')
              .attrs({
                href: traceHref(app, here, e.trace, Date.parse(item.ts)),
                'aria-label': `Trace of ${e.method} ${e.route}`,
                'data-plain': '',
              })
              .children(Icon(h, 'waterfall', 's'), h.span.class('max-sm:sr-only').children('Trace')),
      );
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'replay':
      break;
  }
  return h.span.class('t-secondary').children(e.t);
};
