/**
 * One browser session: who it was and on what, its replay when it was recorded, the visit page by
 * page under it, and beside both its timeline, which is every page view and how it loaded, the calls
 * its pages made, what went wrong, what was clicked and what the app tracked. Picking a moment plays
 * the replay from there; as it plays, the timeline and the journey follow it. On a phone the replay
 * is a strip above them that opens the player in a sheet.
 */
import '../../../styles/sessions.css';
import type { SessionResponse } from '@ericminassian/platform-core';
import { Clock, Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Mount, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { countOf, countryName, fmtOffset } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { momentFormat, visitorName } from '#domain/format';
import { resolveWindow, timeFormat } from '#domain/time';
import { valueLabel } from '../../../features/analytics/parts.ts';
import { Recording } from '../../../features/replay/recording.ts';
import { RecordedSize, type ReplayMark, ReplaySeek } from '../../../features/replay/ReplayPlayer.ts';
import { Journey, JourneyLoading } from '../../../features/sessions/Journey.ts';
import {
  isFailed,
  journeyOf,
  type Moment as SessionMoment,
  momentsOf,
  troubleOf,
} from '../../../features/sessions/moments.ts';
import {
  NotRecorded,
  ReplayLoading,
  ReplaySheet,
  ReplayStripLoading,
  SessionReplay,
} from '../../../features/sessions/Replay.ts';
import { Show, Timeline, TimelineLoading } from '../../../features/sessions/Timeline.ts';
import { hereOf, logsHref, pageTitle, sessionsHref, stageOf, timeOf } from '../../../links.ts';
import {
  GetSession,
  sessionAround,
  SessionShape,
  sessionKey,
  sessionShapes,
} from '../../../queries/sessions.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { PHONE, phoneNow } from '../../../shell/viewport.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { Status } from '../../../ui/parts.ts';

const SessionRoute = AppRoute.subset(['Session']);
type SessionRoute = typeof SessionRoute.Type;

const Range = Schema.Struct({ from: Schema.Finite, to: Schema.Finite });
type Range = typeof Range.Type;

/** The range the session's reads cover: around its moment from a link, else the window the page opened with. */
const rangeOf = (route: SessionRoute, opened: Range | null): Range | null =>
  route.search.at === undefined ? opened : sessionAround(route.search.at);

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

const shapeOf = (
  data: SessionResponse,
  recorded: SessionShape['recorded'],
  { clicks, idle }: Said,
): SessionShape => ({
  replay: data.session.replay,
  recorded,
  timeline: {
    rows: momentsOf(data.items, clicks).length,
    ...(clicks === undefined ? {} : { clicks: clicks.map(({ ts }) => ts) }),
    ...(idle === undefined ? {} : { idle }),
  },
});

type Said = Partial<Pick<Recording, 'clicks' | 'idle'>>;
/** What the recording says, or, until it's read, what it said last: when its clicks were, not on what. */
const saidOf = (recording: Recording | null, shape: SessionShape | null): Said => {
  if (recording !== null) return recording;
  const { clicks, idle } = shape?.timeline ?? {};
  return {
    ...(clicks === undefined ? {} : { clicks: clicks.map((ts) => ({ ts, target: '' })) }),
    ...(idle === undefined ? {} : { idle }),
  };
};

const sameShape = (a: SessionShape, b: SessionShape) =>
  a.replay === b.replay &&
  a.timeline?.rows === b.timeline?.rows &&
  a.timeline?.clicks?.join() === b.timeline?.clicks?.join() &&
  a.timeline?.idle?.length === b.timeline?.idle?.length &&
  a.recorded?.width === b.recorded?.width &&
  a.recorded?.height === b.recorded?.height;

/** Reads the clock: without a moment from a link, a relative window is resolved once, when the page opens. */
const ReadNow = Command.make('ReadSessionNow', {}, () => Clock.currentTimeMillis);

const SessionMessage = UiSchema.TaggedEnum({
  ReadClock: { now: Schema.Finite },
  /** `opener`: the id of the moment's button, which focus goes back to when a sheet it opened closes. */
  PickedMoment: { ts: Schema.Finite, opener: Schema.String },
  PickedKind: { show: Show },
  PlayedTo: { ts: Schema.Finite },
  PickedMenu: { value: Schema.String },
  CompletedCopy: { ok: Schema.Boolean },
  ReadShape: { shape: Schema.NullOr(SessionShape) },
  ChangedSession: {},
  ReadRecording: { recorded: RecordedSize, recording: Recording },
  /** `focused`: focus was in the replay's place (or its sheet) as the window crossed a phone's width. */
  ChangedPhone: { phone: Schema.Boolean, focused: Schema.Boolean },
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
    /** A moment picked on the timeline or the journey, for the replay to play from. */
    seek: Schema.NullOr(ReplaySeek),
    /** The replay's moment, once it's been moved or played. */
    now: Schema.NullOr(Schema.Finite),
    /** What the recording says beyond its picture, once it's read: clicks, idle time. */
    recording: Schema.NullOr(Recording),
    show: Show,
    /** What this browser remembers of the session's shape. */
    shape: Schema.NullOr(SessionShape),
    phone: Schema.Boolean,
    /** The replay's sheet is open, on a phone. */
    sheet: Schema.Boolean,
    /** The sheet has been opened: its player stays (paused while it's closed), so it opens as it was left. */
    kept: Schema.Boolean,
    /** The id of the moment that opened the sheet, for focus to go back to; else the strip's. */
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
    const model = {
      opened: null,
      seek: null,
      now: null,
      recording: null,
      show: 'all' as const,
      shape: sessionShapes.read(keyOf($.props.route)),
      phone: phoneNow(),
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
      Stream.fromEffect(Effect.sync(() => SessionMessage.ReadShape({ shape: sessionShapes.read(key) }))),
    ),
  ],
  update: ($, message) => {
    // What the page saw of the session, and of its recording once that's measured.
    const remember = (recorded: RecordedSize | null, recording = $.model.recording) => {
      const result = $.queries.session;
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.evolve({ recording });
      const was = $.model.shape;
      const shape = shapeOf(result.value, recorded ?? was?.recorded ?? null, saidOf(recording, was));
      return was !== null && sameShape(was, shape)
        ? $.evolve({ recording })
        : $.evolve({ shape, recording }).run(
            RememberShape.make({ key: keyOf($.props.route), shape }).pipe(Command.asNoop),
          );
    };
    // Plays the replay from `ts`: on a phone in its sheet, opened for it.
    const playFrom = (ts: number, opener: string | null) =>
      $.evolve({
        seek: { ts, nonce: ($.model.seek?.nonce ?? 0) + 1 },
        ...($.model.phone ? { sheet: true, kept: true, opener } : {}),
      });
    return SessionMessage.match(message, {
      ReadClock: (msg) => {
        const w = resolveWindow(timeOf($.props.route), msg.now);
        return $.evolve({ opened: { from: w.from, to: w.to } });
      },
      PickedMoment: (msg) => playFrom(msg.ts, msg.opener),
      PickedKind: ({ show }) => $.evolve({ show }),
      PlayedTo: (msg) => $.evolve({ now: msg.ts }),
      PickedMenu: ({ value }) =>
        value === 'copy'
          ? $.run(
              CopyText.make({ text: $.props.route.params.sid }).pipe(
                Command.map((ok) => SessionMessage.CompletedCopy({ ok })),
              ),
            )
          : $.model,
      CompletedCopy: (msg) =>
        $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: msg.ok
            ? { id: 'copied-session', title: 'Copied the session id', type: 'success' }
            : { id: 'copied-session', title: 'Couldn’t copy to the clipboard', type: 'error' },
        }),
      ReadShape: ({ shape }) => (shape === null || $.model.shape !== null ? $.model : $.evolve({ shape })),
      ChangedSession: () => remember(null),
      ReadRecording: ({ recorded, recording }) => remember(recorded, recording),
      // The player in place and the one in a sheet are two: crossing a phone's width mounts the other,
      // which starts where a new one does, not playing from the last moment picked for the first.
      // Focus that was in the old place goes to the new one rather than falling to the page's body.
      ChangedPhone: ({ phone, focused }) => {
        if (phone === $.model.phone) return $.model;
        const next = $.evolve({ phone, seek: null, now: null, sheet: false, kept: false, opener: null });
        return focused ? next.run(FocusReplay.make().pipe(Command.asNoop)) : next;
      },
      // The strip plays on from where the replay was left, or from the start once it has ended.
      OpenedSheet: () => {
        const result = $.queries.session;
        if (!AsyncResult.isSuccess(result)) return $.model;
        const start = Date.parse(result.value.session.start);
        const end = Date.parse(result.value.session.end);
        const now = $.model.now;
        return playFrom(now !== null && now < end - 1_000 ? now : start, null);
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
          : `Session ${visitorName(props.route.params.sid)}`,
        props.route,
      ),
    ),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const { app, sid } = route.params;
    const { f } = route.search;
    const stage = stageOf(route);
    const here = hereOf(route);
    const result = h.queries.session;
    const range = rangeOf(route, model.opened);
    const utc = h.reads.prefs?.utc ?? false;
    const data = AsyncResult.isSuccess(result) ? result.value : undefined;
    // A refresh that fails keeps what the page showed; a first read that fails says why.
    const failure = data === undefined ? failureOf(result) : undefined;
    if (failure?.kind === 'not_found') {
      return Page(h, {
        title: 'Session',
        children: NotFound(h, {
          title: missing(h, 'session', sid, `on ${stage}`),
          body: 'It may be older than the stage keeps its sessions, or it belongs to another stage.',
          action: { href: sessionsHref(app, here, f), label: 'All sessions' },
        }),
      });
    }
    // The session's logs are searched for its id over its own span, or while that isn't known the
    // window its read covered.
    const logs = (window: Range | undefined, user: string | undefined) =>
      MenuButton(h, {
        key: 'more',
        props: {
          look: 'icon',
          icon: 'ellipsis',
          label: 'More',
          align: 'end',
          entries: [
            {
              value: 'logs',
              label: 'View its logs',
              icon: 'logs',
              href: logsHref(app, { time: window ?? here.time, stage: here.stage }, { q: sid }),
            },
            ...(user === undefined
              ? []
              : [
                  {
                    value: 'user',
                    label: 'Sessions of this user',
                    icon: 'users' as const,
                    href: sessionsHref(app, here, { user }),
                  },
                ]),
            { value: 'copy', label: 'Copy session id', icon: 'copy' },
          ],
        },
        onEmit: { Picked: ({ value }) => SessionMessage.PickedMenu({ value }) },
      });
    const id = h.span.class('ses-id mono').children(sid);
    if (data === undefined) {
      const shape = model.shape;
      const recorded = shape?.replay ?? route.search.replay;
      return Page(h, {
        ...(failure === undefined
          ? { inspector: TimelineLoading(h, keyOf(route), shape?.timeline?.rows) }
          : {}),
        children: mainColumn(h, [
          ItemHeader(h, {
            title: failure === undefined && route.search.at !== undefined ? undefined : visitorName(sid),
            noun: 'Session',
            held: keyOf(route),
            beside: [id],
            facts: failure === undefined ? [undefined, undefined, undefined, undefined, undefined] : [],
            usualTitle: 130,
            usual: [80, 60, 120, 28, 0],
            actions: [logs(range ?? undefined, undefined)],
          }).key('head'),
          ...(failure === undefined
            ? [
                recorded === false
                  ? NotRecorded(h)
                  : model.phone
                    ? ReplayStripLoading(h)
                    : ReplayLoading(h, shape?.recorded ?? null),
                JourneyLoading(h, keyOf(route)),
              ]
            : [ErrorState(h, { key: 'error', props: { title: 'Couldn’t load the session', failure } })]),
        ]),
      });
    }
    const s = data.session;
    const start = Date.parse(s.start);
    const end = Date.parse(s.end);
    const said = saidOf(model.recording, model.shape);
    const moments = momentsOf(data.items, said.clicks);
    const legs = journeyOf(moments, end, said.idle);
    const rage = moments.filter((each) => each.kind === 'click' && each.how === 'rage').length;
    const trouble = troubleOf(s.errors, rage);
    const minute = momentFormat(utc, 'minute');
    const now = s.replay ? (model.now ?? start) : null;
    const at = legs.findLast(({ page }) => page.ts <= (now ?? start)) ?? legs[0];
    const browser = [s.br, s.os].filter(Boolean).join(' on ');
    const recorded = model.shape?.recorded ?? null;
    const player = (inSheet: boolean) =>
      SessionReplay(h, {
        key: `${inSheet ? 'sheet' : 'replay'}:${s.sid}`,
        props: {
          app,
          stage,
          sid: s.sid,
          ...(range ?? { from: start, to: end }),
          span: { start, end },
          pages: legs.map(({ page }) => ({ ts: page.ts, path: page.path })),
          marks: moments.flatMap(markOf),
          seek: model.seek,
          recorded,
          fill: inSheet,
          shown: !inSheet || model.sheet,
          utc,
        },
        onEmit: {
          Time: ({ ts }) => SessionMessage.PlayedTo({ ts }),
          Recorded: (read) => SessionMessage.ReadRecording(read),
        },
      });
    const play = (ts: number, opener: string) => SessionMessage.PickedMoment({ ts, opener });
    return Page(h, {
      inspector: Timeline(h, {
        held: keyOf(route),
        app,
        here,
        moments,
        start,
        now,
        recorded: s.replay,
        clicks: said.clicks !== undefined,
        show: model.show,
        onShow: (show) => SessionMessage.PickedKind({ show }),
        onPlay: play,
      }),
      children: mainColumn(h, [
        ItemHeader(h, {
          title: visitorName(s.sid, s.user),
          noun: 'Session',
          held: keyOf(route),
          beside: [id],
          facts: [
            h.span
              .class('tabular')
              .attr('title', `${minute(s.start)} to ${minute(s.end)}`)
              .children(minute(s.start)),
            s.country === undefined ? null : countryName(s.country),
            [
              browser === '' ? undefined : browser,
              s.dev === undefined ? undefined : valueLabel('device', s.dev),
            ]
              .filter((part) => part !== undefined)
              .join(', '),
            h.span.class('tabular').children(fmtOffset(s.durationMs)),
            trouble === undefined ? null : Status(h, 'bad', trouble),
          ],
          actions: [logs({ from: start - 60_000, to: end + 60_000 }, s.user)],
        }).key('head'),
        !s.replay
          ? NotRecorded(h)
          : model.phone
            ? ReplaySheet(h, {
                open: model.sheet,
                kept: model.kept,
                opener: model.opener,
                duration: s.durationMs,
                trouble,
                extent: `${countOf(s.pages, 'page', 'pages')} · ${countOf(s.events, 'event', 'events')}`,
                at:
                  model.now === null || model.now <= start || at === undefined
                    ? undefined
                    : { offset: fmtOffset(model.now - start), path: at.page.path },
                who: visitorName(s.sid, s.user),
                when: timeFormat(utc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })(s.start),
                path: at?.page.path ?? s.entry,
                onOpen: SessionMessage.OpenedSheet(),
                onClose: SessionMessage.ClosedSheet(),
                player: () => player(true),
              })
            : player(false),
        legs.length === 0
          ? null
          : Journey(h, { held: keyOf(route), legs, start, now, onPlay: s.replay ? play : undefined }),
      ]),
    });
  },
});

/** What the player marks on its track: clicks, calls and errors; pages are the track's own stretches. */
const markOf = (moment: SessionMoment): ReadonlyArray<ReplayMark> => {
  switch (moment.kind) {
    case 'click':
      return [
        {
          ts: moment.ts,
          kind: 'click',
          label: [
            moment.how === 'rage' ? 'Rage click' : 'Click',
            ...(moment.target === undefined ? [] : [`on ${moment.target}`]),
          ].join(' '),
        },
      ];
    case 'network':
      return [
        {
          ts: moment.ts,
          kind: isFailed(moment.line) ? 'error' : 'network',
          label: `${moment.line.method} ${moment.line.route}`,
        },
      ];
    case 'error':
      return [{ ts: moment.ts, kind: 'error', label: moment.line.name }];
    case 'page':
    case 'event':
      return [];
    default:
      return moment satisfies never;
  }
};

/** The page's main column, at a width the recording reads well at, beside the timeline. */
const mainColumn = <C extends View.Children<SessionMessage>>(h: Html.H<SessionMessage>, children: C) =>
  h.div
    .class('ses-stage')
    .onMount(FollowPhone().pipe(Mount.map((crossed) => SessionMessage.ChangedPhone(crossed))))
    .children(children);

/** The replay's place, on a phone and off it, and its sheet. */
const REPLAY_PLACE = '.replay, .ses-strip, .ses-sheet';

/**
 * Whether the window is a phone's, followed as it's resized or turned on its side. Each change says
 * whether focus was in the replay's place or its sheet, read before the page redraws that place.
 */
export const FollowPhone = Mount.makeStream('SessionFollowPhone', { args: {} }, (column: HTMLElement) =>
  Stream.callback<{ readonly phone: boolean; readonly focused: boolean }>((queue) =>
    Effect.gen(function* () {
      const query = window.matchMedia(PHONE);
      const report = () =>
        Queue.offerUnsafe(queue, {
          phone: query.matches,
          focused: column.ownerDocument.activeElement?.closest(REPLAY_PLACE) != null,
        });
      report();
      query.addEventListener('change', report);
      yield* Effect.addFinalizer(() => Effect.sync(() => query.removeEventListener('change', report)));
    }),
  ),
);

/** How long focus follows the replay's place as it settles: its player comes once its recording's parts are listed. */
const FOLLOW_FRAMES = 180;

/**
 * Focus to the replay's place as the page redrew it: a phone's strip, or the player (focusable by
 * script only). The player's place may first be drawn loading and then replaced by the player, which
 * would drop focus again: it follows the place, a frame at a time, until the player or the strip holds
 * focus, or focus has gone elsewhere, for a few seconds at most.
 */
const FocusReplay = Command.make('FocusSessionReplay', {}, () =>
  Effect.callback<void>((resume) => {
    const document = globalThis.document;
    if (document === undefined) return resume(Effect.void);
    let frames = 0;
    let frame = 0;
    const step = () => {
      const active = document.activeElement;
      const free = active === null || active === document.body || active.closest('[inert]') !== null;
      const place = document.querySelector<HTMLElement>('.ses-stage :is(.replay, .ses-strip)');
      if (free && place !== null) {
        if (place.matches('.replay')) place.setAttribute('tabindex', '-1');
        place.focus({ preventScroll: true });
      }
      const held = document.activeElement;
      // Held by the place's loading frame, or by nothing yet: the player may still take its place.
      const settling = held === null || held === document.body || held.matches('.replay:not(#replay)');
      if (!settling || ++frames > FOLLOW_FRAMES) return resume(Effect.void);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return Effect.sync(() => cancelAnimationFrame(frame));
  }),
);
