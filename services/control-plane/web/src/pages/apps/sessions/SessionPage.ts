/**
 * One browser session: where it came from and on what, its replay when it
 * was recorded, and its timeline, which is every page view and how it went
 * (time visible, vitals), every event, error, failed call and flag read, and
 * the server requests its pages made, each linking its trace. Picking a moment
 * on the timeline plays the replay from there; as the replay plays, the
 * timeline follows it. Where the replay can't sit beside the timeline (a
 * phone, a narrow window), it plays in a sheet that a strip above the
 * timeline opens.
 */
import { SESSION_MAX_MS, type SessionResponse, type SessionSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Mount, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Drawer, ToastProvider } from 'effect/ui/kit';
import { countOf, fmtOffset, fmtSpan, fmtVital, VITAL_LABELS } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, momentFormat, type Tone } from '#domain/format';
import { resolveWindow } from '#domain/time';
import { spansKept } from '#domain/trace';
import { ValueText, valueLabel } from '../../../features/analytics/parts.ts';
import { VitalValue } from '../../../features/analytics/Vitals.ts';
import {
  fillStyle,
  frameStyle,
  HoldRoom,
  RecordedSize,
  ReplayMarker,
  ReplayPlayer,
  ReplaySeek,
} from '../../../features/replay/ReplayPlayer.ts';
import {
  errorsHref,
  flagHref,
  type Here,
  hereOf,
  logsHref,
  pageHref,
  pageTitle,
  stageOf,
  timeOf,
  traceHref,
} from '../../../links.ts';
import { GetReplay, GetSession, SessionShape, sessionKey, sessionShapes } from '../../../queries/sessions.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon, type IconName } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, Ghost, Panel, Skeleton, SkeletonText } from '../../../ui/parts.ts';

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

const keyOf = (route: SessionRoute) => sessionKey(route.params.app, stageOf(route), route.params.sid);

/** What a page saw of the session; the recorded page's size is kept until a read measures it again. */
const RememberShape = Command.make(
  'RememberSessionShape',
  { args: { key: Schema.String, shape: SessionShape } },
  ({ key, shape }) =>
    sessionShapes.writeAll([
      { key, shown: (was) => ({ ...shape, recorded: shape.recorded ?? was?.recorded ?? null }) },
    ]),
);

/** The timeline's items: every line of the session but its replay's chunks. */
const timelineOf = (data: SessionResponse) => data.items.filter((i) => i.event.t !== 'replay');

const shapeOf = (data: SessionResponse, recorded: SessionShape['recorded']): SessionShape => ({
  replay: data.session.replay,
  recorded,
  timeline: { rows: timelineOf(data).length },
});

const sameShape = (a: SessionShape, b: SessionShape) =>
  a.replay === b.replay &&
  a.timeline?.rows === b.timeline?.rows &&
  a.recorded?.width === b.recorded?.width &&
  a.recorded?.height === b.recorded?.height;

/** Reads the clock: without a moment from a link, a relative window is resolved once, when the page opens. */
const ReadNow = Command.make('ReadSessionNow', {}, () => Clock.currentTimeMillis);

const SessionMessage = UiSchema.TaggedEnum({
  ReadClock: { now: Schema.Finite },
  /** `opener`: the id of the moment's button, which focus goes back to when a sheet it opened closes. */
  PickedMoment: { ts: Schema.Finite, opener: Schema.String },
  PlayedTo: { ts: Schema.Finite },
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
  ReadShape: { key: Schema.String, shape: Schema.NullOr(SessionShape) },
  ChangedSession: {},
  MeasuredReplay: { recorded: RecordedSize },
  /** `focused`: focus was in the replay's place (or its sheet) as the layout crossed the line. */
  LaidOut: { beside: Schema.Boolean, focused: Schema.Boolean },
  OpenedSheet: {},
  ClosedSheet: {},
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
    /** What this browser remembers of the session's shape (`key`: its app, stage and id). */
    shape: Schema.NullOr(Schema.Struct({ key: Schema.String, shape: SessionShape })),
    /**
     * The session was known not to be recorded as the page opened (its link said so, or this browser
     * saw it): the timeline takes the wide column. Decided then, so nothing is re-arranged as it loads.
     */
    plain: Schema.Boolean,
    /**
     * Whether the replay's column is beside the timeline (`ReplayBeside`); until the page has laid
     * out, its CSS draws the replay's place both ways and shows the one that fits.
     */
    beside: Schema.NullOr(Schema.Boolean),
    /** The replay's sheet is open, where the replay isn't beside the timeline. */
    sheet: Schema.Boolean,
    /** The sheet has been opened: its player stays (paused while it's closed), so it opens as it was left. */
    kept: Schema.Boolean,
    /** The id of the timeline moment that opened the sheet, for focus to go back to; else the strip's. */
    opener: Schema.NullOr(Schema.String),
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
      onChange: () => SessionMessage.ChangedSession(),
    },
  },
}).make({
  // The session's shape is read before the first paint, so its loading state draws it.
  init: ($) => {
    const key = keyOf($.props.route);
    const shape = sessionShapes.read(key);
    const model = {
      opened: null,
      seek: null,
      now: null,
      shape: shape === null ? null : { key, shape },
      plain: (shape?.replay ?? $.props.route.search.replay) === false,
      beside: null,
      sheet: false,
      kept: false,
      opener: null,
    };
    return $.props.route.search.at !== undefined
      ? $.set(model)
      : $.set(model).run(ReadNow.make().pipe(Command.map((now) => SessionMessage.ReadClock({ now }))));
  },
  subscriptions: ({ props }) => [
    Subscription.make('shape', keyOf(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => SessionMessage.ReadShape({ key, shape: sessionShapes.read(key) }))),
    ),
  ],
  update: ($, message) => {
    // What the page saw of the session, and of its recording once that's measured.
    const remember = (recorded: RecordedSize | null) => {
      const result = $.queries.session;
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
      const key = keyOf($.props.route);
      const was = $.model.shape?.key === key ? $.model.shape.shape : null;
      const shape = shapeOf(result.value, recorded ?? was?.recorded ?? null);
      return was !== null && sameShape(was, shape)
        ? $.model
        : $.evolve({ shape: { key, shape } }).run(RememberShape.make({ key, shape }).pipe(Command.asNoop));
    };
    // Plays the replay from `ts`: where it isn't beside the timeline, in its sheet, opened for it.
    const playFrom = (ts: number, sheet: { readonly opener: string | null } | null) =>
      $.evolve({
        seek: { ts, nonce: ($.model.seek?.nonce ?? 0) + 1 },
        ...(sheet === null ? {} : { sheet: true, kept: true, opener: sheet.opener }),
      });
    return SessionMessage.match(message, {
      ReadClock: (msg) => {
        const w = resolveWindow(timeOf($.props.route), msg.now);
        return $.evolve({ opened: { from: w.from, to: w.to } });
      },
      PickedMoment: (msg) => playFrom(msg.ts, $.model.beside === false ? { opener: msg.opener } : null),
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
      ReadShape: ({ key, shape }) =>
        shape === null || $.model.shape?.key === key ? $.model : $.evolve({ shape: { key, shape } }),
      ChangedSession: () => remember(null),
      MeasuredReplay: ({ recorded }) => remember(recorded),
      // Beside the timeline the player is drawn in place: a sheet's player, open or kept, goes. A
      // window resized across the line mounts a new player, which starts where a new one does, not
      // playing from the last moment picked for the old one. Focus that was in the old place (the
      // sheet, the strip, the player) goes to the new one rather than falling to the page's body.
      LaidOut: ({ beside, focused }) => {
        if (beside === $.model.beside) return $.model;
        if ($.model.beside === null) return $.evolve({ beside });
        const next = $.evolve({
          beside,
          seek: null,
          now: null,
          ...(beside ? { sheet: false, kept: false } : {}),
        });
        return focused ? next.run(FocusReplayPlace.make().pipe(Command.asNoop)) : next;
      },
      // "Play replay" plays on from where the replay was left, or from the start once it has ended.
      OpenedSheet: () => {
        const result = $.queries.session;
        if (!AsyncResult.isSuccess(result)) return $.model;
        const start = Date.parse(result.value.session.start);
        const end = Date.parse(result.value.session.end);
        const now = $.model.now;
        return playFrom(now !== null && now < end - 1_000 ? now : start, { opener: null });
      },
      ClosedSheet: () => $.evolve({ sheet: false }),
    });
  },
  // A session the stage has no record of is titled as not found, not by the id.
  head: ({ props, queries }) => [
    Head.title(
      pageTitle(
        AsyncResult.isFailure(queries.session) && failureOf(queries.session)?.kind === 'not_found'
          ? 'Not found'
          : `Session ${props.route.params.sid}`,
        props.route,
      ),
    ),
  ],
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
      if (failure === undefined) {
        const shape = model.shape?.key === keyOf(route) ? model.shape.shape : null;
        return Page(h, {
          children: [
            // The actions are drawn from the first paint: on a phone they wrap under the title. The
            // logs' link needs the session's span; the id is known.
            header(h, {
              sid,
              utc,
              actions: [
                Ghost(h, 'rounded-(--radius-control)', [
                  h.span.class('btn').children(Icon(h, 'script'), 'View logs'),
                ]).key('logs'),
                copyButton(h),
              ],
            }),
            loading(h, { shape, recorded: route.search.replay, plain: model.plain }),
          ],
        });
      }
      return Page(h, {
        children: [
          // The actions as they loaded, so the header doesn't change: the session's logs are searched
          // for its id over the window its read covered.
          header(h, {
            sid,
            utc,
            failed: true,
            actions: [
              h.a
                .key('logs')
                .class('btn')
                .attr('href', logsHref(app, { time: range ?? here.time, stage: here.stage }, { q: sid }))
                .children(Icon(h, 'script'), 'View logs'),
              copyButton(h),
            ],
          }),
          // Keyed: it mounts where the page's body was drawn, not by moving a loading card there.
          Panel(h, {
            label: 'Session',
            children: [
              failure.kind === 'not_found'
                ? EmptyState(h, {
                    icon: 'play',
                    title: `No session ${sid} on ${stage}`,
                    children: [
                      "It may be older than the stage's log retention, or from another stage. ",
                      h.a
                        .class('link')
                        .attr('href', pageHref(app, 'Sessions', here))
                        .children('All sessions'),
                    ],
                  }).class('wrap-anywhere')
                : ErrorState(h, {
                    key: 'error',
                    props: { title: "Couldn't load the session", failure: failure },
                  }),
            ],
          }).key('failed'),
        ],
      });
    }
    const s = data.session;
    const start = Date.parse(s.start);
    const end = Date.parse(s.end);
    const items = timelineOf(data);
    const markers = items.flatMap((i): ReplayMarker[] => {
      const look = lookOf(i);
      return look.mark ? [{ ts: Date.parse(i.ts), tone: look.tone, label: look.title }] : [];
    });
    const logs = logsHref(
      app,
      { time: { from: start - 60_000, to: end + 60_000 }, stage: here.stage },
      { q: s.sid },
    );
    const recordedSize = model.shape?.key === keyOf(route) ? model.shape.shape.recorded : null;
    return Page(h, {
      children: [
        header(h, {
          sid: s.sid,
          utc,
          session: s,
          actions: [
            h.a.key('logs').class('btn').attr('href', logs).children(Icon(h, 'script'), 'View logs'),
            copyButton(h),
          ],
        }),
        body(h, {
          plain: model.plain,
          side: [
            facts(h, s),
            ...(s.replay && range !== null
              ? replayPlace(h, {
                  beside: model.beside,
                  sheet: model.sheet,
                  kept: model.kept,
                  opener: model.opener,
                  duration: s.durationMs,
                  recorded: recordedSize,
                  player: (inSheet) =>
                    ReplayCard(h, {
                      // Its own in the sheet: going from beside the timeline to above it is a new player.
                      key: `${inSheet ? 'sheet' : 'replay'}:${s.sid}`,
                      props: {
                        app,
                        stage,
                        sid: s.sid,
                        ...range,
                        span: { start, end },
                        markers,
                        seek: model.seek,
                        recorded: recordedSize,
                        fill: inSheet,
                        shown: !inSheet || model.sheet,
                      },
                      onEmit: {
                        Time: ({ ts }) => SessionMessage.PlayedTo({ ts }),
                        Recorded: ({ recorded }) => SessionMessage.MeasuredReplay({ recorded }),
                      },
                    }),
                })
              : [notRecorded(h)]),
          ],
          timeline: [
            items.length === 0
              ? Panel(h, {
                  label: 'Timeline',
                  children: [
                    EmptyState(h, {
                      icon: 'history',
                      title: 'Nothing recorded for this session in the window',
                    }),
                  ],
                })
              : timeline(h, {
                  app,
                  here,
                  items,
                  start,
                  now: s.replay ? model.now : null,
                  seekable: s.replay,
                }),
          ],
        }),
      ],
    });
  },
});

/**
 * The page under its header, the same loading as loaded, recorded or not, so neither outcome moves
 * anything: the timeline, and beside it (where the page is wide enough for both, `.session-body`)
 * or above it, the session's facts and its replay, or a line saying it wasn't recorded. Beside, the
 * replay stays in view as the timeline scrolls the page; for a session known from the start not to
 * be recorded (`plain`), the timeline takes the wider column.
 */
const body = <S extends View.Children<SessionMessage>, T extends View.Children<SessionMessage>>(
  h: Html.H<SessionMessage>,
  parts: { readonly plain: boolean; readonly side: S; readonly timeline: T },
) =>
  h.div
    .key('body')
    .class('session-frame')
    .onMount(ReplayBeside().pipe(Mount.map((laid: LaidOut) => SessionMessage.LaidOut(laid))))
    .children(
      h.div
        .class('session-body')
        .attr('data-plain', parts.plain ? '' : undefined)
        .children(h.div.class('session-side').children(parts.side), parts.timeline),
    );

interface LaidOut {
  readonly beside: boolean;
  readonly focused: boolean;
}

/**
 * Whether the replay's column is beside the timeline, as the frame's CSS lays it out by its width
 * (the column sticks there), followed as the frame resizes: beside, the player is drawn in place;
 * above, a strip opens it in a sheet. Each change also says whether focus was in the replay's place
 * or its sheet, read before the page redraws that place.
 */
export const ReplayBeside = Mount.makeStream('SessionReplayBeside', { args: {} }, (frame: HTMLElement) =>
  Stream.callback<LaidOut>((queue) =>
    Effect.gen(function* () {
      const document = frame.ownerDocument;
      // Where focus last landed by the keyboard or a script: the strip is hidden by the width that
      // crosses the line, which drops its focus to the body before this hears of the change. A press
      // elsewhere lets focus go on purpose.
      let landed: Element | null = null;
      const onFocusIn = (event: FocusEvent) => {
        landed = event.target instanceof Element ? event.target : null;
      };
      const onPointerDown = () => {
        landed = null;
      };
      document.addEventListener('focusin', onFocusIn);
      document.addEventListener('pointerdown', onPointerDown, true);
      let last: boolean | undefined;
      const check = () => {
        const side = frame.querySelector('.session-side');
        if (side === null) return;
        const beside = getComputedStyle(side).position === 'sticky';
        if (beside === last) return;
        last = beside;
        const inPlace = (el: Element | null) =>
          el !== null && (side.contains(el) || el.closest('.replay-sheet') !== null);
        const active = document.activeElement;
        const focused = inPlace(active) || ((active === null || active === document.body) && inPlace(landed));
        Queue.offerUnsafe(queue, { beside, focused });
      };
      check();
      const observer = new ResizeObserver(check);
      observer.observe(frame);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect();
          document.removeEventListener('focusin', onFocusIn);
          document.removeEventListener('pointerdown', onPointerDown, true);
        }),
      );
    }),
  ),
);

/** How long focus follows the replay's place as it settles: its player comes once its recording's parts are listed. */
const FOLLOW_FRAMES = 180;

/**
 * Focus to the replay's place as the page redrew it across the line: the strip above the timeline
 * that opens the sheet, or the player beside it (focusable by script only). Beside, the place may
 * first be drawn loading and then replaced by the player, which would drop focus again: it follows
 * the place, a frame at a time, until the player or the strip holds focus, or focus has gone
 * elsewhere, for a few seconds at most.
 */
const FocusReplayPlace = Command.make('FocusSessionReplayPlace', {}, () =>
  Effect.callback<void>((resume) => {
    const document = globalThis.document;
    if (document === undefined) return resume(Effect.void);
    let frames = 0;
    let frame = 0;
    const step = () => {
      const active = document.activeElement;
      const free = active === null || active === document.body || active.closest('[inert]') !== null;
      const place = document.querySelector<HTMLElement>(
        '.session-side .replay, .session-side button.session-strip',
      );
      if (free && place !== null) {
        if (place.matches('.replay')) place.setAttribute('tabindex', '-1');
        place.focus({ preventScroll: true });
      }
      const held = document.activeElement;
      // Held by the place's loading frame, or by nothing yet: the player may still take its place.
      const settling =
        held === null || held === document.body || held.matches('.session-side .replay:not(#replay)');
      if (!settling || ++frames > FOLLOW_FRAMES) return resume(Effect.void);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return Effect.sync(() => cancelAnimationFrame(frame));
  }),
);

// ---------------------------------------------------------------------------
// The header and the facts
// ---------------------------------------------------------------------------

const copyButton = (h: Html.H<SessionMessage>) =>
  h.button
    .key('copy')
    .class('btn')
    .attr('type', 'button')
    .on('click', SessionMessage.ClickedCopy())
    .children(Icon(h, 'copy'), 'Copy id');

const header = <M, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly sid: string;
    readonly utc: boolean;
    readonly session?: SessionSummary | undefined;
    /** The session couldn't be read: there's nothing to describe, so its line is empty. */
    readonly failed?: boolean | undefined;
    readonly actions?: A | undefined;
  },
) => {
  const when = momentFormat(options.utc, 'minute');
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
          ? // Its line box all the same: the header stays as tall as it loaded, and the failure takes
            // the place the page's body had.
            h.p.attr('aria-hidden', 'true').children('​')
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
    .key('facts')
    .class('session-facts')
    .children(
      FACT_LABELS.map((label) =>
        h.div
          .key(label)
          .children(h.dt(label), h.dd.attr('title', values[label].text).children(values[label].node)),
      ),
    );
};

/**
 * The page's shape while the session loads: its facts, its replay's place when it has one
 * (`recorded`: what the link said of that) or the line saying it has none, and its timeline: as
 * many rows as this browser saw it with, else a few.
 */
const loading = (
  h: Html.H<SessionMessage>,
  options: {
    readonly shape: SessionShape | null;
    readonly recorded: boolean | undefined;
    readonly plain: boolean;
  },
) => {
  const { shape } = options;
  // As this browser saw it, else as the link said; a bare link is nearly always one shared to watch
  // its replay, so beside the timeline the player's place is held at its usual size, and a guess that
  // was wrong moves nothing: the line takes the place under the facts the player would have had.
  // Above the timeline, the replay's place is a strip whatever the read finds.
  const known = shape?.replay ?? options.recorded;
  return body(h, {
    plain: options.plain,
    side: [
      // The facts' own list, labels and lines, so each cell is as tall as it will be.
      h.dl
        .key('facts')
        .class('session-facts')
        .attr('aria-busy', 'true')
        .children(
          FACT_LABELS.map((label) =>
            h.div
              .key(label)
              .children(h.dt(label), h.dd.class('flex items-center').children('​', Skeleton(h, 'h-3.5 w-20'))),
          ),
        ),
      ...(known === false
        ? [notRecorded(h)]
        : [
            besideOnly(h, frameLoading(h, shape?.recorded ?? null)),
            h.div
              .key('strip')
              .class('session-strip')
              .attrs({ 'data-above': '', 'aria-busy': 'true' })
              .children(
                Icon(h, 'play', 's'),
                // What the strip will say where the link or this browser knew it was recorded.
                known === true
                  ? h.span.children('Play replay ', SkeletonText(h, '· 1m 59s'))
                  : SkeletonText(h, 'Play replay · 1m 59s'),
              ),
          ]),
    ],
    timeline: [
      Panel(h, {
        title: 'Timeline',
        description: null,
        flush: true,
        children: [
          h.div
            .class('session-timeline')
            .attr('aria-busy', 'true')
            .children(
              h.ol
                .class('flex flex-col pb-1')
                .children(
                  Array.from({ length: rowsLoading(shape?.timeline ?? null) }, (_, i) => rowLoading(h, i)),
                ),
            ),
        ],
      }),
    ],
  });
};

/** The timeline is the page's last card: past a screen or two, rows while it loads are only work. */
const MOST_ROWS_LOADING = 40;

/** How many rows a timeline loads with: as many as it had, else a few. */
const rowsLoading = (timeline: SessionShape['timeline']) =>
  timeline === null ? 6 : Math.min(Math.max(timeline.rows, 1), MOST_ROWS_LOADING);

/** Words for the shimmers, so rows aren't all one length. */
const LOADING_WORDS = [
  'Viewed /pricing/compare · TTFB 120ms',
  'GET /api/projects 200 45ms',
  'Flag search-layout read as list',
  'search.run',
  '1m 20s on /pricing · LCP 1.2s',
];

/** A timeline row while it loads: one line, as every row is (`rowLine`), shimmers for its words. */
const rowLoading = (h: Html.H<SessionMessage>, i: number) =>
  h.li
    .key(String(i))
    .class('timeline-item')
    .children(
      h.span.class('timeline-at').children(SkeletonText(h, '0:00')),
      h.span.class('timeline-icon').children(Skeleton(h, 'size-3.5 rounded-full')),
      h.span.class('timeline-line').children(SkeletonText(h, LOADING_WORDS[i % LOADING_WORDS.length]!)),
    );

/**
 * The replay's place while there's no player in it (loading, failed, gone), and its bar, as tall as
 * the player's: its tallest control unseen, the "…" menu's where it's narrow, Zoom's where it's wide.
 * Loading, it has the player's proportions and room (`frameStyle`, `HoldRoom`); a cover has room for
 * what it says.
 */
const replayFrame = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  children: C,
  style: ReturnType<typeof frameStyle> | ReturnType<typeof fillStyle> | null,
  /** In a sheet, at the recording's proportions as the player will be (`fillStyle`). */
  fill = false,
) =>
  h.section
    .class('replay')
    .attrs({ 'aria-label': 'Replay', 'data-fill': fill ? '' : undefined })
    .children(
      h.div
        .class('replay-frame replay-frame-empty')
        .style(style ?? {})
        .onMount(HoldRoom({}))
        .children(children),
      h.div
        .class('replay-controls')
        .attr('aria-hidden', 'true')
        .children(
          h.span
            .class('replay-narrow-controls')
            .children(
              h.span.class('btn invisible').attr('data-variant', 'icon').children(Icon(h, 'ellipsis')),
            ),
          h.span
            .class('replay-wide-controls invisible')
            .children(h.span.class('seg').children(h.span.class('seg-item').children('Fit'))),
        ),
    );

/**
 * In the replay's place, for a session that wasn't recorded: one line, so the timeline isn't kept
 * from view, marked as no recording rather than with the strip's play, so it doesn't read as one.
 */
const notRecorded = (h: Html.H<SessionMessage>) =>
  h.section
    .key('unrecorded')
    .class('session-strip session-unrecorded')
    .attr('aria-label', 'Replay')
    .children(Icon(h, 'video-off', 's'), h.span.children('Not recorded'));

/** The player's place while its recording is read: as tall as the player will draw it. */
const frameLoading = (h: Html.H<SessionMessage>, recorded: RecordedSize | null) =>
  replayFrame(
    h,
    [Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')],
    frameStyle(recorded),
  );

/** What's drawn only where the replay is beside the timeline, while the page doesn't know if it is. */
const besideOnly = <R>(h: Html.H<SessionMessage>, child: View.Content<SessionMessage, R>) =>
  h.div.key('beside').class('session-beside').children(child);

/**
 * A recorded session's replay: beside the timeline, its player in place; above it (a phone, a
 * narrow window), a strip that opens the player in a sheet over the page, so the timeline has the
 * first screen and the read's answer moves nothing. The sheet's player stays once it's opened,
 * paused while the sheet is closed, and a moment picked on the timeline opens it there. Until the
 * page knows which it is (`beside` null), it draws both, and its CSS shows the one that fits.
 */
const replayPlace = <R>(
  h: Html.H<SessionMessage>,
  options: {
    readonly beside: boolean | null;
    readonly sheet: boolean;
    readonly kept: boolean;
    readonly opener: string | null;
    readonly duration: number;
    readonly recorded: RecordedSize | null;
    readonly player: (inSheet: boolean) => View.Content<SessionMessage, R>;
  },
) => {
  if (options.beside === true) return [options.player(false)];
  return [
    options.beside === null ? besideOnly(h, frameLoading(h, options.recorded)) : null,
    Drawer(h, {
      key: 'sheet',
      props: {
        open: options.sheet,
        swipeDirection: 'down',
        keepMounted: options.kept,
        // Closed, it gives focus back to what opened it: a moment on the timeline, or the strip.
        triggerId: options.opener,
      },
      onEmit: {
        RequestedOpen: () => SessionMessage.OpenedSheet(),
        RequestedClose: () => SessionMessage.ClosedSheet(),
        Settled: () => undefined,
        Snapped: () => undefined,
      },
      view: (drawer) =>
        h.div.class('contents').children(
          drawer
            .trigger(h.button.class('session-strip').attrs({ type: 'button', 'data-above': '' }))
            .children(
              Icon(h, 'play', 's'),
              h.span.children(
                'Play replay ',
                h.span.class('t-secondary tabular').children(`· ${fmtSpan(options.duration)}`),
              ),
            ),
          drawer.portal(h.div)?.children(
            drawer.backdrop(h.div.class('dlg-backdrop replay-sheet-backdrop')),
            drawer.viewport(h.div.class('replay-sheet-viewport')).children(
              drawer.popup(h.div.class('replay-sheet')).children(
                h.header.class('replay-sheet-header').children(
                  drawer.title(h.h2.class('drawer-title')).children('Replay'),
                  drawer
                    .close(
                      h.button.class('btn').attrs({
                        type: 'button',
                        'data-variant': 'icon',
                        'aria-label': 'Close the replay',
                      }),
                    )
                    .children(Icon(h, 'close')),
                ),
                options.kept ? options.player(true) : null,
              ),
            ),
          ) ?? null,
        ),
    }),
  ];
};

// ---------------------------------------------------------------------------
// The replay, when the session was recorded
// ---------------------------------------------------------------------------

const ReplayCardEvents = UiSchema.TaggedEnum({
  Time: { ts: Schema.Finite },
  Recorded: { recorded: RecordedSize },
});
const ReplayCardMessage = UiSchema.TaggedEnum({
  PlayedTo: { ts: Schema.Finite },
  Measured: { recorded: RecordedSize },
});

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
    /** The recorded page's size as this browser last read it: its place's proportions until it's read. */
    recorded: Schema.NullOr(RecordedSize),
    /** In a sheet, at the recording's proportions (`ReplayPlayer`'s `fill`). */
    fill: Schema.optional(Schema.Boolean),
    /** Off while its sheet is closed: the player pauses (`ReplayPlayer`'s `shown`). */
    shown: Schema.optional(Schema.Boolean),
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
  update: ($, message) =>
    ReplayCardMessage.match(message, {
      PlayedTo: ({ ts }) => $.emit(ReplayCardEvents.Time({ ts })),
      Measured: ({ recorded }) => $.emit(ReplayCardEvents.Recorded({ recorded })),
    }),
  view: (h) => {
    const result = h.queries.replay;
    const fill = h.props.fill === true;
    const expired = () =>
      EmptyState(h, {
        icon: 'video-off',
        title: 'The recording has expired',
        children: ['Recordings are kept for 30 days.'],
      });
    if (AsyncResult.isSuccess(result)) {
      return result.value.chunks.length === 0
        ? replayFrame(
            h,
            [h.div.class('replay-cover').children(expired())],
            fill ? fillStyle(h.props.recorded) : null,
            fill,
          )
        : ReplayPlayer(h, {
            key: h.props.sid,
            props: {
              chunks: result.value.chunks,
              markers: h.props.markers,
              span: h.props.span,
              seek: h.props.seek,
              recorded: h.props.recorded,
              fill,
              shown: h.props.shown ?? true,
            },
            onEmit: {
              Time: ({ ts }) => ReplayCardMessage.PlayedTo({ ts }),
              Recorded: (recorded) => ReplayCardMessage.Measured({ recorded }),
            },
          });
    }
    const failure = failureOf(result);
    return replayFrame(
      h,
      [
        failure === undefined
          ? Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')
          : h.div.class('replay-cover').children(
              failure.kind === 'not_found'
                ? expired()
                : // The frame's own row, in the room the recording took while it was read.
                  ErrorState(h, {
                    key: 'replay-error',
                    props: { title: "Couldn't load the replay", failure: failure, inline: true },
                  }),
            ),
      ],
      fill
        ? fillStyle(h.props.recorded)
        : failure !== undefined && failure.kind === 'not_found'
          ? null
          : frameStyle(h.props.recorded),
      fill,
    );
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
    // Neutral ink, as every step a session takes: only what went wrong is in a status colour.
    case 'view':
      return { icon: 'eye', tone: 'muted', title: `Viewed ${e.path}`, mark: true };
    case 'leave':
      return { icon: 'sign-out', tone: 'muted', title: `Left ${e.path}`, mark: false };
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

/**
 * Keeps the replay's moment in view as it plays, where the replay stays in view beside the timeline
 * (its column sticks): the page scrolls to it. Above the timeline, it would scroll the replay away.
 */
const FollowMoment = Mount.makeStream(
  'FollowMoment',
  { args: { current: Schema.Finite } },
  (list: HTMLElement, initial, changes) => {
    const follow = (current: number) => {
      const scroller = list.closest<HTMLElement>('.frame-body');
      const side = list.closest('.session-body')?.querySelector('.session-side');
      const li = current >= 0 ? list.children[current] : undefined;
      if (scroller === null || !(side instanceof HTMLElement) || !(li instanceof HTMLElement)) return;
      if (getComputedStyle(side).position !== 'sticky') return;
      const view = scroller.getBoundingClientRect();
      const row = li.getBoundingClientRect();
      // A margin at either edge, so the moment never sits on the frame's edge.
      if (row.top >= view.top + 48 && row.bottom <= view.bottom - 48) return;
      scroller.scrollTo({
        top: scroller.scrollTop + row.top - view.top - scroller.clientHeight / 3,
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
      h.div.class('session-timeline').children(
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
                        .attrs({
                          id: `session-moment-${i}`,
                          type: 'button',
                          'aria-label': `Play from ${offset}`,
                        })
                        .on('click', SessionMessage.PickedMoment({ ts, opener: `session-moment-${i}` }))
                        .children(offset)
                    : h.span.class('timeline-at').children(offset),
                  h.span
                    .class('timeline-icon')
                    .attrs({ 'aria-hidden': 'true', 'data-tone': look.tone })
                    .children(Icon(h, look.icon, 's')),
                  itemText(h, options.app, options.here, item),
                );
            }),
          ),
      ),
    ],
  });
};

/** A row's details as its words read them, in order, the empty ones left out. */
const details = (...parts: ReadonlyArray<string | false | undefined>) => parts.filter(Boolean).join(' · ');

/**
 * A row's words on one line, whatever the row is: what happened, then its details in small type,
 * cut where they don't fit and whole in the line's title. Every row is as tall as every other, so
 * the rows a timeline loads with are as tall as the ones it shows, whatever kinds they turn out to be.
 */
const rowLine = <C extends View.Children<SessionMessage>>(
  h: Html.H<SessionMessage>,
  title: string,
  children: C,
) => h.span.class('timeline-line').attr('title', title).children(children);

const itemText = (h: Html.H<SessionMessage>, app: AppName, here: Here, item: Item) => {
  const e = item.event;
  switch (e.t) {
    // A view's timings before where it came from: the facts say where the session came from.
    case 'view': {
      const more = details(
        e.ttfb !== undefined && `TTFB ${fmtMs(e.ttfb)}`,
        e.fcp !== undefined && `FCP ${fmtMs(e.fcp)}`,
        e.ref && `from ${e.ref}`,
      );
      return rowLine(h, details(`Viewed ${e.path}`, more), [
        h.span.class('timeline-what').children('Viewed ', h.span.class('mono').children(e.path)),
        more === '' ? null : h.span.class('timeline-detail').children(more),
      ]);
    }
    // How the page went (its vitals, each in its rating's tone), then what was done on it.
    case 'leave': {
      const vitals = VITALS_OF_LEAVE.flatMap((v) => {
        const value = e[v];
        return value === undefined ? [] : [{ v, value }];
      });
      const rest = [
        e.rage ? countOf(e.rage, 'rage click', 'rage clicks') : undefined,
        e.scroll !== undefined ? `scrolled ${Math.round(e.scroll)}%` : undefined,
      ].filter((r) => r !== undefined);
      const parts = [
        ...vitals.map(({ v, value }) => h.span.children(`${VITAL_LABELS[v]} `, VitalValue(h, v, value))),
        ...rest,
      ];
      return rowLine(
        h,
        details(
          `${fmtSpan(e.ms)} on ${e.path}`,
          ...vitals.map(({ v, value }) => `${VITAL_LABELS[v]} ${fmtVital(v, value)}`),
          ...rest,
        ),
        [
          h.span
            .class('timeline-what t-secondary')
            .children(`${fmtSpan(e.ms)} on `, h.span.class('mono').children(e.path)),
          parts.length === 0
            ? null
            : h.span
                .class('timeline-detail')
                .children(parts.flatMap((part, i) => (i === 0 ? [part] : [' · ', part]))),
        ],
      );
    }
    case 'track': {
      const props =
        e.props !== undefined && Object.keys(e.props).length > 0 ? JSON.stringify(e.props) : undefined;
      return rowLine(h, details(e.name, props, e.src === 'server' && 'server'), [
        h.span.class('timeline-what mono font-medium').children(e.name),
        props === undefined ? null : h.span.class('timeline-detail mono').children(props),
        e.src === 'server' ? h.span.class('t-small t-secondary flex-none').children('server') : null,
      ]);
    }
    // The error's words take the line; its page follows where they leave room.
    case 'err':
      return rowLine(h, details(`${e.name}: ${e.message}`, e.path), [
        h.a
          .class('link timeline-error timeline-what')
          .attr('href', errorsHref(app, here, { fp: e.fingerprint, source: 'browser', status: 'all' }))
          .children(`${e.name}: ${e.message}`),
        e.path === undefined ? null : h.span.class('timeline-detail mono').children(e.path),
      ]);
    case 'call': {
      const failed = e.reason === 'http' ? `answered ${e.status}` : CALL_FAILURE[e.reason];
      return rowLine(h, details(`${e.method} ${e.route}`, failed, fmtMs(e.ms)), [
        h.span
          .class('timeline-what')
          .children(
            h.span.class('mono t-small t-secondary').children(e.method),
            ' ',
            h.span.class('mono').children(e.route),
          ),
        h.span
          .class('timeline-detail')
          .children(
            h.span.class('text-[var(--bad)]').children(failed),
            h.span.class('tabular').children(` · ${fmtMs(e.ms)}`),
          ),
      ]);
    }
    case 'exposure':
      return rowLine(h, `Flag ${e.flag} read as ${e.variant}`, [
        h.span.class('t-secondary min-w-0 truncate').children(
          'Flag ',
          h.a
            .class('link mono')
            .attrs({ href: flagHref(app, here, e.flag), 'data-plain': '' })
            .children(e.flag),
          ' read as ',
          h.span.class('mono text-[var(--text)]').children(e.variant),
        ),
      ]);
    // The route gives way first: the status, the time and the trace's link always show.
    case 'req':
      return rowLine(h, details(`${e.method} ${e.route}`, String(e.status), fmtMs(e.dur)), [
        h.span
          .class('min-w-0 truncate')
          .children(
            h.span.class('mono t-small t-secondary').children(e.method),
            ' ',
            h.span.class('mono').children(e.route),
          ),
        h.span
          .class('tabular flex-none')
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
        h.span.class('t-small t-secondary tabular flex-none').children(fmtMs(e.dur)),
        e.trace === undefined
          ? null
          : h.a
              .class('link timeline-trace')
              .attrs({
                href: traceHref(app, here, e.trace, Date.parse(item.ts), spansKept(e), 'req'),
                'aria-label': `Trace of ${e.method} ${e.route}`,
                'data-plain': '',
              })
              .children(Icon(h, 'waterfall', 's'), h.span.class('max-sm:sr-only').children('Trace')),
      ]);
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'replay':
      break;
  }
  return rowLine(h, e.t, [h.span.class('t-secondary').children(e.t)]);
};
