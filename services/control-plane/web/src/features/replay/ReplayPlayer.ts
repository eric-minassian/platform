/**
 * A recorded session, played with rrweb's own replayer (loaded only when a
 * session has a recording), scaled to the panel or at its recorded size
 * (scrolling), in place, in a sheet or full screen, over a track of the session's
 * pages with its clicks, calls and errors marked. A moment picked outside (`seek`) plays from there;
 * as it plays, it reports the moment on screen (`Time`), so a timeline follows it. Space plays and
 * pauses it and the arrows step five seconds, from anywhere on the page that has no use for them.
 *
 * Chunks are JSON arrays of rrweb events. The replay bucket stores them with
 * `Content-Encoding: gzip`, so the browser hands them over decoded; a body
 * that still starts with gzip's magic bytes (served without that header) is
 * decompressed here. Chunks of a multi-page session sort by `seq`, and each
 * page's first chunk carries its full snapshot, which is all the replayer
 * needs to cross from one page to the next.
 *
 * The clock and scrubber read on the session's time: the recording starts
 * with the first page view and stops at the last flush, a little inside the
 * session, so the player's length is the header's and its time is the
 * timeline's.
 */
import type { Replayer } from '@rrweb/replay';
import { Effect, Predicate, Queue, Schema, Stream } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtOffset } from '#domain/analytics';
import { ApiFailure } from '#domain/errors';
import { timeFormat } from '#domain/time';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { scrollerOf } from '../../ui/scroll.ts';
import { readRecording, Recording } from './recording.ts';

type RecordedEvent = Exclude<ConstructorParameters<typeof Replayer>[0][number], string>;

/** An rrweb event as the replayer needs it: a time and a type (the replayer reads the rest). */
const RecordedEventSchema = Schema.declare(
  (u): u is RecordedEvent =>
    Predicate.isObject(u) && Predicate.isNumber(u['timestamp']) && Predicate.isNumber(u['type']),
);
const decodeChunk = Schema.decodeUnknownEffect(Schema.Array(RecordedEventSchema));

/** The recorded page's size, from a meta event or the replayer's resize. */
const isSize = Schema.is(Schema.Struct({ width: Schema.Finite, height: Schema.Finite }));

export const ReplayChunk = Schema.Struct({ seq: Schema.Finite, bytes: Schema.Finite, url: Schema.String });
export type ReplayChunk = typeof ReplayChunk.Type;

/** What's marked on the track: a click above it, a call below it, an error across it. */
export const ReplayMark = Schema.Struct({
  /** Epoch ms. */
  ts: Schema.Finite,
  kind: Schema.Literals(['click', 'network', 'error']),
  label: Schema.String,
});
export type ReplayMark = typeof ReplayMark.Type;

/** A page of the session, from when it was opened until the next. */
export const ReplayPage = Schema.Struct({ ts: Schema.Finite, path: Schema.String });
export type ReplayPage = typeof ReplayPage.Type;

/** A moment to jump to and play from; a new `nonce` jumps again to the same moment. */
export const ReplaySeek = Schema.Struct({ ts: Schema.Finite, nonce: Schema.Finite });
export type ReplaySeek = typeof ReplaySeek.Type;

const SPEEDS = [1, 2, 4, 8] as const;
const Speed = Schema.Literals(SPEEDS);
type Speed = typeof Speed.Type;

/** Scaled to fit the frame, or at the size it was recorded (the frame then scrolls). */
const Zoom = Schema.Literals(['fit', 'actual']);
type Zoom = typeof Zoom.Type;
const ZOOMS: ReadonlyArray<{ readonly value: Zoom; readonly label: string }> = [
  { value: 'fit', label: 'Fit' },
  { value: 'actual', label: 'Actual size' },
];

/** What the buttons beside Play step by, and the arrow keys, ms. */
const JUMP_MS = 10_000;
export const STEP_MS = 5_000;

/** Full screen, a recording may scale up to fill it, this far. */
const MAX_FULL_SCALE = 2;

/** Chunks fetched at once. */
const PARALLEL = 4;

/** What a play or pause asked of the replayer: where, and a `nonce` so the same ask twice is two. */
const Control = Schema.Struct({ play: Schema.Boolean, at: Schema.Finite, nonce: Schema.Finite });

// ---------------------------------------------------------------------------
// The replayer, in a mount: it loads the chunks, builds the player, and follows its clock
// ---------------------------------------------------------------------------

export const Report = UiSchema.TaggedEnum({
  Loaded: { loaded: Schema.Finite },
  Ready: {
    start: Schema.Finite,
    total: Schema.Finite,
    width: Schema.Finite,
    height: Schema.Finite,
    recording: Recording,
  },
  /** `failure`: a part that couldn't be fetched, worth asking again; else what's wrong with the recording. */
  Failed: { reason: Schema.String, failure: Schema.optional(ApiFailure) },
  /** Its clock, as it plays: ms into the recording. */
  Ticked: { at: Schema.Finite },
  /** It reached the end. */
  Finished: {},
  /** It's paused at `at`, or playing from it, after a control or a seek. */
  Moved: { at: Schema.Finite, playing: Schema.Boolean },
  Resized: { width: Schema.Finite, height: Schema.Finite },
});
export type Report = typeof Report.Type;

/** One chunk's events: the body as the browser hands it over, decompressed when it's still gzip. */
const chunkEvents = (http: HttpClient.HttpClient, chunk: ReplayChunk) =>
  http.get(chunk.url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    // A part that couldn't be fetched is a read that failed, said as any is; one that came but can't
    // be played (below) is the recording's own problem, which reading it again won't change.
    Effect.mapError((error) => {
      const status = error.response?.status;
      return status === undefined || status < 400
        ? new ApiFailure({
            kind: 'unreachable',
            message: `Couldn’t load part ${chunk.seq} of the recording`,
          })
        : new ApiFailure({
            kind: status >= 500 ? 'server' : 'refused',
            status,
            message: `Part ${chunk.seq} of the recording was refused.`,
          });
    }),
    Effect.flatMap((buffer) => {
      const bytes = new Uint8Array(buffer);
      const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
      return gzipped
        ? Effect.tryPromise({
            try: () =>
              new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text(),
            catch: () => `Part ${chunk.seq} of the recording couldn’t be unpacked.`,
          })
        : Effect.succeed(new TextDecoder().decode(bytes));
    }),
    Effect.flatMap((text) =>
      Effect.try({
        try: (): unknown => JSON.parse(text),
        catch: () => `Part ${chunk.seq} of the recording isn’t JSON.`,
      }),
    ),
    Effect.flatMap((json) =>
      decodeChunk(json).pipe(
        Effect.mapError(() => `Part ${chunk.seq} of the recording isn’t a list of events.`),
      ),
    ),
  );

/**
 * Plays the recording in the element. Its args carry what the player asks for: the speed, whether
 * idle time is skipped, a play or pause at a moment (`control`), and a moment picked outside
 * (`seek`), each acted on once per `nonce`, while the player is in sight (`shown`).
 */
export const PlayRecording = Mount.makeStream(
  'PlayRecording',
  {
    args: {
      chunks: Schema.Array(ReplayChunk),
      speed: Speed,
      skipIdle: Schema.Boolean,
      control: Schema.NullOr(Control),
      seek: Schema.NullOr(ReplaySeek),
      shown: Schema.Boolean,
    },
  },
  (root: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(HttpClient.HttpClient, (client) =>
        Stream.callback<Report>((queue) =>
          Effect.gen(function* () {
            const report = (r: Report) => Queue.offerUnsafe(queue, r);
            // Presigned links to another origin: a `traceparent` would make every chunk a preflighted request.
            const http = client.pipe(
              HttpClient.transform((effect) =>
                Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false),
              ),
            );
            let latest = initial;
            let handledControl = initial.control?.nonce ?? null;
            let handledSeek: number | null = null;
            let replayer: Replayer | null = null;
            let meta = { start: 0, total: 0 };
            let playing = false;
            let frame = 0;

            const follow = () => {
              let last = -1;
              const tick = () => {
                if (replayer === null || !playing) return;
                const at = Math.min(replayer.getCurrentTime(), meta.total);
                // A tenth of a second is as fine as the clock, the scrubber and the timeline need.
                if (Math.abs(at - last) >= 100) {
                  last = at;
                  report(Report.Ticked({ at }));
                }
                frame = requestAnimationFrame(tick);
              };
              cancelAnimationFrame(frame);
              frame = requestAnimationFrame(tick);
            };
            const move = (at: number, play: boolean) => {
              if (replayer === null) return;
              const clamped = Math.max(0, Math.min(at, meta.total));
              if (play) replayer.play(clamped);
              else replayer.pause(clamped);
              playing = play;
              if (play) follow();
              else cancelAnimationFrame(frame);
              report(Report.Moved({ at: clamped, playing: play }));
            };
            const apply = () => {
              if (replayer === null) return;
              replayer.setConfig({ speed: latest.speed, skipInactive: latest.skipIdle });
              // Out of sight (a sheet that closed), it rests where it was; a pick waits until it's shown.
              if (!latest.shown) {
                if (playing) move(replayer.getCurrentTime(), false);
                return;
              }
              const { control, seek } = latest;
              if (control !== null && control.nonce !== handledControl) {
                handledControl = control.nonce;
                move(control.at, control.play);
              }
              // A moment picked on the timeline plays from there, once per pick; with the timeline under
              // the player, the pick may be a screen below it, so the player comes back into view.
              if (seek !== null && seek.nonce !== handledSeek) {
                handledSeek = seek.nonce;
                move(seek.ts - meta.start, true);
                const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                root
                  .closest('section')
                  ?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
              }
            };
            yield* Stream.runForEach(changes, (args) =>
              Effect.sync(() => {
                latest = args;
                apply();
              }),
            ).pipe(Effect.forkScoped);
            yield* Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)));

            const ordered = initial.chunks.toSorted((a, b) => a.seq - b.seq);
            let loaded = 0;
            const loading = Effect.all(
              [
                Effect.promise(() => import('@rrweb/replay')),
                Effect.forEach(
                  ordered,
                  (chunk) =>
                    chunkEvents(http, chunk).pipe(
                      Effect.tap(() => Effect.sync(() => report(Report.Loaded({ loaded: ++loaded })))),
                    ),
                  { concurrency: PARALLEL },
                ),
                Effect.promise(() => import('@rrweb/replay/dist/style.css')),
              ],
              { concurrency: 'unbounded' },
            );
            const built = yield* loading.pipe(
              Effect.flatMap(([{ Replayer: ReplayerClass }, parts]) => {
                const events = parts.flat().toSorted((a, b) => a.timestamp - b.timestamp);
                if (events.length < 2) return Effect.fail('This recording is too short to play.');
                return Effect.acquireRelease(
                  Effect.sync(() => {
                    const r = new ReplayerClass(events, {
                      root,
                      skipInactive: initial.skipIdle,
                      speed: initial.speed,
                      mouseTail: false,
                      showWarning: false,
                      triggerFocus: false,
                    });
                    // The first event with a size is the recording's meta event: the page's size as recorded.
                    const recorded = events.map((e) => e.data).find(isSize);
                    return {
                      r,
                      size: recorded ?? { width: 1280, height: 800 },
                      recording: readRecording(events),
                    };
                  }),
                  ({ r }) => Effect.sync(() => r.destroy()),
                );
              }),
              Effect.catch((reason: string | ApiFailure) =>
                Effect.sync(() =>
                  report(
                    typeof reason === 'string'
                      ? Report.Failed({ reason })
                      : Report.Failed({ reason: reason.message, failure: reason }),
                  ),
                ).pipe(Effect.as(null)),
              ),
            );
            if (built === null) return yield* Effect.never;
            const { r, size, recording } = built;
            r.on('resize', (d) => {
              if (isSize(d)) report(Report.Resized({ width: d.width, height: d.height }));
            });
            const m = r.getMetaData();
            meta = { start: m.startTime, total: m.totalTime };
            r.on('finish', () => {
              playing = false;
              cancelAnimationFrame(frame);
              report(Report.Finished());
            });
            // Draws the first frame without playing.
            r.pause(0);
            replayer = r;
            report(
              Report.Ready({
                start: meta.start,
                total: meta.total,
                width: size.width,
                height: size.height,
                recording,
              }),
            );
            apply();
            return yield* Effect.never;
          }),
        ),
      ),
    ),
);

/** The phone's bar of destinations (`.bottom-bar` in shell.css). */
const PHONE_BAR = 64;

/**
 * The room the recording may be drawn in, in place: below the frame's top in the page's scroller,
 * less the controls under it, so a session opens with the whole player in view, Play included; at
 * least 240px, where little fits (a phone), and the page scrolls.
 */
const roomOf = (frame: HTMLElement) => {
  const scroller = scrollerOf(frame);
  const own = scroller instanceof HTMLElement && scroller !== frame.ownerDocument.scrollingElement;
  // The document scrolls on a phone, under the bar at its foot.
  const view = own ? scroller.clientHeight : window.innerHeight - PHONE_BAR;
  const top = layoutTop(frame) - (own ? layoutTop(scroller) : 0);
  const player = frame.closest<HTMLElement>('.replay');
  const controls = player === null ? 120 : player.offsetHeight - frame.offsetHeight;
  return Math.max(240, view - top - controls - 24);
};

/**
 * A box's top in the document as laid out, which no scrolling or transform moves: a place measured
 * while the page slides in (its entrance) is as far down as the player measured once it's in.
 */
const layoutTop = (node: HTMLElement) => {
  let top = 0;
  for (let n: Element | null = node; n instanceof HTMLElement; n = n.offsetParent) {
    top += n.offsetTop + (n.offsetParent?.clientTop ?? 0);
  }
  return top;
};

/** The room, where the frame's style reads it (`frameStyle`) before the player has measured. */
const holdRoom = (frame: HTMLElement, room: number) => frame.style.setProperty('--replay-room', `${room}px`);

/**
 * How big the recording may be drawn: the frame's width, and in place its room (`roomOf`). The
 * first measure is in the commit that draws the frame, so its first paint is as tall as the player
 * will draw it.
 */
const FitFrame = Mount.makeStream('FitFrame', { args: {} }, (frame: HTMLElement) =>
  Stream.callback<{ readonly width: number; readonly height: number; readonly room: number }>((queue) =>
    Effect.gen(function* () {
      const measure = () => {
        const room = roomOf(frame);
        holdRoom(frame, room);
        Queue.offerUnsafe(queue, { width: frame.clientWidth, height: frame.clientHeight, room });
      };
      measure();
      // Measures in the next frame: what it reports resizes the frame, and a size changed in the
      // observer's own callback is a "ResizeObserver loop" the browser reports as an error.
      let pending = 0;
      const observer = new ResizeObserver(() => {
        if (pending !== 0) return;
        pending = requestAnimationFrame(() => {
          pending = 0;
          measure();
        });
      });
      observer.observe(frame);
      // A taller or shorter window changes the room, not the frame's width.
      window.addEventListener('resize', measure);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect();
          cancelAnimationFrame(pending);
          window.removeEventListener('resize', measure);
        }),
      );
    }),
  ),
);

/** Where the pointer is along the scrubber, as a share of it; -1 once it leaves. */
const TrackPointer = Mount.makeStream('TrackPointer', { args: {} }, (scrubber: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      const onMove = (event: PointerEvent) => {
        const rect = scrubber.getBoundingClientRect();
        if (rect.width > 0)
          Queue.offerUnsafe(queue, Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)));
      };
      const onLeave = () => Queue.offerUnsafe(queue, -1);
      scrubber.addEventListener('pointermove', onMove);
      scrubber.addEventListener('pointerleave', onLeave);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          scrubber.removeEventListener('pointermove', onMove);
          scrubber.removeEventListener('pointerleave', onLeave);
        }),
      );
    }),
  ),
);

/** What has its own use for Space and the arrows. */
const TAKES_KEYS =
  'input, textarea, select, button, a[href], summary, video, [contenteditable], [role="tab"], [role="menu"], [role="listbox"]';

/**
 * Space and the arrows, from anywhere on the page but a control with its own use for them, or
 * anything open over the player.
 */
export const PlayerKeys = Mount.makeStream('PlayerKeys', { args: {} }, (player: HTMLElement) =>
  Stream.callback<'toggle' | 'back' | 'forward'>((queue) =>
    Effect.gen(function* () {
      const document = player.ownerDocument;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
          return;
        const { target } = event;
        if (target instanceof Element && target.closest(TAKES_KEYS) !== null) return;
        // What's open over the page takes its own keys. A closed menu stays in the page, undrawn.
        const over = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')];
        if (over.some((each) => each.getClientRects().length > 0 && !each.contains(player))) return;
        const asked =
          event.key === ' '
            ? 'toggle'
            : event.key === 'ArrowLeft'
              ? 'back'
              : event.key === 'ArrowRight'
                ? 'forward'
                : undefined;
        if (asked === undefined) return;
        // Space would scroll the page.
        event.preventDefault();
        Queue.offerUnsafe(queue, asked);
      };
      document.addEventListener('keydown', onKeyDown);
      yield* Effect.addFinalizer(() => Effect.sync(() => document.removeEventListener('keydown', onKeyDown)));
    }),
  ),
);

/**
 * Full screen for the player: offered where the browser has element full screen (not an iPhone's
 * Safari), entered and left on each new `request`, and followed when the browser leaves it (Escape).
 */
const FullScreen = Mount.makeStream(
  'FullScreen',
  { args: { request: Schema.Finite } },
  (player: HTMLElement, initial, changes) =>
    Stream.callback<{ readonly supported: boolean; readonly full: boolean }>((queue) =>
      Effect.gen(function* () {
        const supported = document.fullscreenEnabled;
        const report = () =>
          Queue.offerUnsafe(queue, { supported, full: document.fullscreenElement === player });
        report();
        document.addEventListener('fullscreenchange', report);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => document.removeEventListener('fullscreenchange', report)),
        );
        let handled = initial.request;
        yield* Stream.runForEach(changes, ({ request }) =>
          Effect.sync(() => {
            if (request === handled) return;
            handled = request;
            if (document.fullscreenElement !== null) void document.exitFullscreen();
            else void player.requestFullscreen().catch(() => undefined);
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

// ---------------------------------------------------------------------------
// The player
// ---------------------------------------------------------------------------

const Status = UiSchema.TaggedEnum({
  Loading: { loaded: Schema.Finite },
  Ready: {},
  Failed: { reason: Schema.String, failure: Schema.optional(ApiFailure) },
});

const ReplayPlayerMessage = UiSchema.TaggedEnum({
  Reported: { report: Report },
  ClickedRetry: {},
  ClickedPlay: {},
  Jumped: { by: Schema.Finite },
  ScrubbedTo: { at: Schema.Finite },
  PickedSpeed: { speed: Speed },
  ClickedNextSpeed: {},
  ToggledSkipIdle: { on: Schema.Boolean },
  PickedOption: { value: Schema.String },
  ClickedFullScreen: {},
  MeasuredFrame: { width: Schema.Finite, height: Schema.Finite, room: Schema.Finite },
  ChangedFullScreen: { supported: Schema.Boolean, full: Schema.Boolean },
  PointedScrubber: { share: Schema.NullOr(Schema.Finite) },
});
type ReplayPlayerMessage = typeof ReplayPlayerMessage.Type;

export const ReplayPlayerEvents = UiSchema.TaggedEnum({
  /** The moment on screen (epoch ms), as it plays or after a jump. */
  Time: { ts: Schema.Finite },
  /**
   * The recorded page's size, once the recording is read (what its place is drawn at next time), and what
   * else it says.
   */
  Recorded: { width: Schema.Finite, height: Schema.Finite, recording: Recording },
});

/** A recorded page's size. */
export const RecordedSize = Schema.Struct({ width: Schema.Finite, height: Schema.Finite });
export type RecordedSize = typeof RecordedSize.Type;

/** A recording's size until it's read: the one remembered, else the most usual (a laptop's). */
const sizeOf = (recorded: RecordedSize | null) => recorded ?? { width: 1280, height: 800 };

/**
 * The frame's style while the recording is read, for its place before there's a player and the
 * player's before it measures: the recorded page's proportions (remembered, else a laptop's),
 * never drawn larger than it was, and up to its room (`HoldRoom`), as the player draws it.
 */
export const frameStyle = (recorded: RecordedSize | null) => {
  const size = sizeOf(recorded);
  return {
    aspectRatio: `${size.width} / ${size.height}`,
    minHeight: '0',
    maxHeight: `min(var(--replay-room, 62vh), ${size.height}px)`,
  };
};

/**
 * The frame's style in a sheet: the recorded page's proportions (as read, remembered, else guessed)
 * at the sheet's width, so the sheet is as tall as the page drawn across it, up to the screen,
 * rather than a band in a screen of empty frame (`.replay[data-fill]`).
 */
export const fillStyle = (recorded: RecordedSize | null) => {
  const size = sizeOf(recorded);
  return { aspectRatio: `${size.width} / ${size.height}` };
};

/**
 * A place for the player, drawn before it: its room, measured as the player will measure it, set
 * in the commit that draws it (so before it's painted), and again when the window's size changes.
 */
export const HoldRoom = Mount.make('HoldReplayRoom', { args: {} }, (frame: HTMLElement) =>
  Effect.gen(function* () {
    const hold = () => holdRoom(frame, roomOf(frame));
    hold();
    window.addEventListener('resize', hold);
    yield* Effect.addFinalizer(() => Effect.sync(() => window.removeEventListener('resize', hold)));
    // It holds the room for as long as the place is drawn; its Scope closes with the element.
    return yield* Effect.never;
  }),
);

export const ReplayPlayer = Html.component({
  name: 'ReplayPlayer',
  props: Schema.Struct({
    chunks: Schema.Array(ReplayChunk),
    pages: Schema.Array(ReplayPage),
    marks: Schema.Array(ReplayMark),
    /** The session's first and last moments (epoch ms): the clock's start and end. */
    span: Schema.Struct({ start: Schema.Finite, end: Schema.Finite }),
    seek: Schema.NullOr(ReplaySeek),
    /** The recorded page's size as this browser last read it, drawn until this read measures it. */
    recorded: Schema.NullOr(RecordedSize),
    /** In a sheet: the frame has the recording's proportions (`fillStyle`), up to the room the sheet has. */
    fill: Schema.optional(Schema.Boolean),
    /** Off while it's out of sight, kept for later (a sheet that closed): it pauses. */
    shown: Schema.optional(Schema.Boolean),
    /** The clock of the day reads in UTC. */
    utc: Schema.Boolean,
  }),
  model: Schema.Struct({
    status: Status,
    meta: Schema.Struct({ start: Schema.Finite, total: Schema.Finite }),
    size: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
    recording: Schema.NullOr(Recording),
    frame: Schema.Struct({ width: Schema.Finite, height: Schema.Finite, room: Schema.Finite }),
    playing: Schema.Boolean,
    /** Ms into the recording. */
    current: Schema.Finite,
    speed: Speed,
    skipIdle: Schema.Boolean,
    zoom: Zoom,
    full: Schema.Boolean,
    canFull: Schema.Boolean,
    fullRequest: Schema.Finite,
    control: Schema.NullOr(Control),
    /** Where the pointer is along the scrubber (a share of it), while it's there. */
    pointed: Schema.NullOr(Schema.Finite),
    /** The recording's loads so far: Retry loads it again, in a new player. */
    attempt: Schema.Finite,
  }),
  message: ReplayPlayerMessage,
  events: ReplayPlayerEvents,
  restore: false,
}).make({
  init: ({ props }) => ({
    status: Status.Loading({ loaded: 0 }),
    meta: { start: 0, total: 0 },
    size: sizeOf(props.recorded),
    recording: null,
    frame: { width: 0, height: 0, room: 240 },
    playing: false,
    current: 0,
    speed: 1,
    skipIdle: true,
    zoom: 'fit',
    full: false,
    canFull: false,
    fullRequest: 0,
    control: null,
    pointed: null,
    attempt: 0,
  }),
  update: ($, message) => {
    const m = $.model;
    const ask = (play: boolean, at: number) =>
      $.evolve({ control: { play, at, nonce: (m.control?.nonce ?? 0) + 1 } });
    const jump = (by: number) =>
      m.status._tag === 'Ready'
        ? ask(m.playing, Math.max(0, Math.min(m.meta.total, m.current + by)))
        : $.model;
    const toggle = () => {
      if (m.status._tag !== 'Ready') return $.model;
      return m.playing ? ask(false, m.current) : ask(true, m.current >= m.meta.total ? 0 : m.current);
    };
    return ReplayPlayerMessage.match(message, {
      Reported: ({ report }) =>
        Report.match(report, {
          Loaded: ({ loaded }) => $.evolve({ status: Status.Loading({ loaded }) }),
          Ready: (r) =>
            $.evolve({
              status: Status.Ready(),
              meta: { start: r.start, total: r.total },
              size: { width: r.width, height: r.height },
              recording: r.recording,
            }).emit(
              ReplayPlayerEvents.Recorded({ width: r.width, height: r.height, recording: r.recording }),
            ),
          Failed: ({ reason, failure }) =>
            $.evolve({ status: Status.Failed({ reason, ...(failure === undefined ? {} : { failure }) }) }),
          Ticked: ({ at }) =>
            $.evolve({ current: at }).emit(ReplayPlayerEvents.Time({ ts: m.meta.start + at })),
          Finished: () => $.evolve({ playing: false, current: m.meta.total }),
          Moved: ({ at, playing }) =>
            $.evolve({ playing, current: at }).emit(ReplayPlayerEvents.Time({ ts: m.meta.start + at })),
          Resized: ({ width, height }) => $.evolve({ size: { width, height } }),
        }),
      ClickedRetry: () =>
        m.status._tag === 'Failed'
          ? $.evolve({ status: Status.Loading({ loaded: 0 }), attempt: (n) => n + 1 })
          : $.model,
      ClickedPlay: toggle,
      Jumped: ({ by }) => jump(by),
      ScrubbedTo: (msg) => {
        if (m.status._tag !== 'Ready') return $.model;
        // The scrubber reads on the session's clock, which may start before the recording.
        const lead = m.meta.start - Math.min($.props.span.start, m.meta.start);
        return ask(m.playing, msg.at - lead);
      },
      PickedSpeed: ({ speed }) => $.evolve({ speed }),
      ClickedNextSpeed: () => $.evolve({ speed: SPEEDS[(SPEEDS.indexOf(m.speed) + 1) % SPEEDS.length] ?? 1 }),
      ToggledSkipIdle: (msg) => $.evolve({ skipIdle: msg.on }),
      PickedOption: (msg) => {
        const [kind, value] = msg.value.split(':');
        if (kind === 'skip') return $.evolve({ skipIdle: (on) => !on });
        if (kind === 'zoom' && (value === 'fit' || value === 'actual')) return $.evolve({ zoom: value });
        return $.model;
      },
      ClickedFullScreen: () => $.evolve({ fullRequest: (n) => n + 1 }),
      MeasuredFrame: (msg) => $.evolve({ frame: { width: msg.width, height: msg.height, room: msg.room } }),
      ChangedFullScreen: (msg) => $.evolve({ full: msg.full, canFull: msg.supported }),
      PointedScrubber: (msg) => $.evolve({ pointed: msg.share }),
    });
  },
  view: (h, model) => {
    const { chunks, pages, marks, span, utc } = h.props;
    const { meta, size, frame, status, recording } = model;
    // Full screen, the frame takes the height the controls leave; in a sheet, the recording's
    // proportions up to the sheet's room: the page fits the frame's height as well as its width.
    const filled = model.full || h.props.fill === true;
    const ready = status._tag === 'Ready';
    const ended = ready && !model.playing && meta.total > 0 && model.current >= meta.total;
    // The clock, in ms from `origin`: the session's start, or the recording's should it start first.
    // After the recording ends the page stays as it was, to the session's end.
    const origin = Math.min(span.start, meta.start === 0 ? span.start : meta.start);
    const lead = (meta.start === 0 ? span.start : meta.start) - origin;
    const length = Math.max(span.end - origin, lead + meta.total);
    // Whole seconds, as the header rounds the session's duration; at the end the clock reads it too.
    const lengthShown = Math.round(length / 1000) * 1000;
    const clock = ended ? length : lead + model.current;
    // Fit the recorded page into the frame's width and its room below, never enlarged in place or in
    // a sheet; full screen, into the screen above the controls, enlarged to fill it.
    const fitScale =
      frame.width === 0
        ? 0
        : Math.min(
            frame.width / size.width,
            (filled ? frame.height : frame.room) / size.height,
            model.full ? MAX_FULL_SCALE : 1,
          );
    const scale = model.zoom === 'actual' ? 1 : fitScale;
    const drawn = scale || 0.0001;
    // In place, the frame is as tall as the page it shows, up to its share of the window.
    const height = filled || fitScale === 0 ? undefined : Math.min(size.height * scale, frame.room);
    const share = length > 0 ? Math.min(1, clock / length) : 0;
    const playLabel = model.playing ? 'Pause' : ended ? 'Replay from the start' : 'Play';
    const page = pages.findLast((each) => each.ts <= origin + clock) ?? pages[0];
    return h.section
      .class('replay')
      .attrs({
        id: 'replay',
        'aria-label': 'Replay',
        'data-full': model.full ? '' : undefined,
        'data-fill': h.props.fill === true ? '' : undefined,
      })
      .onMount(
        FullScreen({ request: model.fullRequest }).pipe(
          Mount.map(({ supported, full }) => ReplayPlayerMessage.ChangedFullScreen({ supported, full })),
        ),
      )
      .children(
        h.div.class('replay-window').children(
          ReplayChrome(h, `${recording?.host ?? ''}${page?.path ?? ''}`),
          h.div
            .class('replay-frame')
            .attr('data-zoom', model.zoom)
            .style(
              model.full
                ? {}
                : h.props.fill === true
                  ? fillStyle(size)
                  : fitScale === 0
                    ? frameStyle(size)
                    : { height: height === undefined ? undefined : `${height}px` },
            )
            .onMount(
              FitFrame({}).pipe(
                Mount.map(({ width, height: h2, room }) =>
                  ReplayPlayerMessage.MeasuredFrame({ width, height: h2, room }),
                ),
              ),
            )
            .children(
              // The page at its scale takes this much room, centred while it's smaller than the frame.
              h.div
                .class('replay-stage')
                .style({ width: `${size.width * drawn}px`, height: `${size.height * drawn}px` })
                .children(
                  // Inert: the recorded page is a picture to watch, so its frame (and any link in it) takes
                  // no focus, which would land on nothing the keyboard can see or use.
                  h.div
                    // Keyed by the attempt: Retry mounts a new player, which loads the parts again.
                    .key(`root:${model.attempt}`)
                    .class('replay-root')
                    .attrs({ 'aria-hidden': 'true', inert: '' })
                    .style({
                      width: `${size.width}px`,
                      height: `${size.height}px`,
                      transform: `scale(${drawn})`,
                    })
                    .onMount(
                      PlayRecording({
                        chunks,
                        speed: model.speed,
                        skipIdle: model.skipIdle,
                        control: model.control,
                        seek: h.props.seek,
                        shown: h.props.shown ?? true,
                      }).pipe(Mount.map((report: Report) => ReplayPlayerMessage.Reported({ report }))),
                    ),
                ),
              status._tag === 'Loading'
                ? h.div.class('replay-cover').children(
                    h.div
                      .class('flex items-center gap-2.5 t-small t-secondary')
                      .attr('aria-live', 'polite')
                      .children(
                        h.span.class('spin inline-flex').children(Icon(h, 'loader-circle')),
                        `Loading the recording · ${status.loaded} of ${chunks.length}`,
                      ),
                  )
                : status._tag === 'Failed'
                  ? // A recording that can't be read is a failed read, not a failed action: quiet, in its place.
                    h.div.class('replay-cover').children(
                      status.failure === undefined
                        ? h.p.class('t-secondary').attr('role', 'alert').children(status.reason)
                        : ErrorState(h, {
                            key: 'error',
                            props: {
                              title: 'Couldn’t load the recording',
                              inline: true,
                              own: true,
                              failure: status.failure,
                            },
                            onEmit: { Retried: () => ReplayPlayerMessage.ClickedRetry() },
                          }),
                    )
                  : null,
            ),
        ),
        track(h, {
          clock,
          length,
          origin,
          share,
          pages,
          marks,
          idle: recording?.idle ?? [],
          ready,
          pointed: model.pointed,
        }),
        h.div
          .class('replay-controls')
          .onMount(
            PlayerKeys().pipe(
              Mount.map((asked: 'toggle' | 'back' | 'forward') =>
                asked === 'toggle'
                  ? ReplayPlayerMessage.ClickedPlay()
                  : ReplayPlayerMessage.Jumped({ by: asked === 'back' ? -STEP_MS : STEP_MS }),
              ),
            ),
          )
          .children(
            IconButton(h, { icon: 'skip-back', label: 'Back 10 seconds', size: 's', disabled: !ready }).on(
              'click',
              ReplayPlayerMessage.Jumped({ by: -JUMP_MS }),
            ),
            Button(h, {
              size: 's',
              icon: model.playing ? 'pause' : ended ? 'rotate-ccw' : 'play',
              disabled: !ready,
            })
              .class('replay-play')
              .attrs({ 'aria-label': playLabel, title: `${playLabel} (Space)` })
              .on('click', ReplayPlayerMessage.ClickedPlay()),
            IconButton(h, {
              icon: 'skip-forward',
              label: 'Forward 10 seconds',
              size: 's',
              disabled: !ready,
            }).on('click', ReplayPlayerMessage.Jumped({ by: JUMP_MS })),
            h.span
              .class('replay-clock')
              .children(h.b.children(fmtOffset(ended ? lengthShown : clock)), ` / ${fmtOffset(lengthShown)}`),
            h.span.class('replay-at').children(`${timeOfDay(utc)(origin + clock)}${utc ? ' UTC' : ''}`),
            h.span.class('grow'),
            // The label wraps the switch: it names it, and a press on its words toggles it.
            h.label.class('replay-skip').children(
              h.input
                .class('toggle')
                .attrs({ type: 'checkbox', role: 'switch', disabled: ready ? undefined : '' })
                .checked(model.skipIdle)
                .on('change', ({ checked }) => ReplayPlayerMessage.ToggledSkipIdle({ on: checked })),
              'Skip idle',
            ),
            h.span.class('replay-speeds').children(
              Segments(h, {
                label: 'Speed',
                value: String(model.speed),
                choices: SPEEDS.map((speed) => ({ value: String(speed), label: `${speed}×` })),
                onPick: (picked) =>
                  ReplayPlayerMessage.PickedSpeed({
                    speed: SPEEDS.find((speed) => String(speed) === picked) ?? 1,
                  }),
              }),
            ),
            // Where the player is narrow the speeds are one button that steps through them.
            Button(h, { size: 's', variant: 'link' })
              .class('replay-speed')
              .attrs({ 'aria-label': `Speed ${model.speed}×, change`, title: 'Playback speed' })
              .on('click', ReplayPlayerMessage.ClickedNextSpeed())
              .children(`${model.speed}×`),
            MenuButton(h, {
              key: 'options',
              props: {
                look: 'icon',
                icon: 'ellipsis',
                label: 'Playback options',
                align: 'end',
                size: 's',
                disabled: !ready,
                entries: [
                  ...ZOOMS.map((z) => ({
                    value: `zoom:${z.value}`,
                    label: z.label,
                    group: 'Page size',
                    ...(model.zoom === z.value ? { selected: true } : {}),
                  })),
                  {
                    value: 'skip:',
                    label: 'Skip idle',
                    separated: true,
                    ...(model.skipIdle ? { selected: true } : {}),
                  },
                ],
              },
              onEmit: { Picked: ({ value }) => ReplayPlayerMessage.PickedOption({ value }) },
            }),
            model.canFull
              ? IconButton(h, {
                  icon: model.full ? 'minimize-2' : 'maximize-2',
                  label: model.full ? 'Exit full screen' : 'Full screen',
                  size: 's',
                }).on('click', ReplayPlayerMessage.ClickedFullScreen())
              : null,
          ),
      );
  },
});

const timeOfDay = (utc: boolean) =>
  timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** The recorded browser's bar, with the page the replay is on. */
export const ReplayChrome = <M>(h: Html.H<M>, url: string) =>
  h.div.class('replay-chrome').children(
    h.span.class('replay-dots').attr('aria-hidden', 'true').children(h.i(), h.i(), h.i()),
    h.span
      .class('replay-url')
      .attr('title', url)
      .children(Icon(h, 'lock', 's'), h.span.children(url)),
  );

/**
 * The session from end to end: a stretch for each page, thin where the visitor sat idle, with clicks
 * above, calls below and errors across it. A range input over it takes the pointer and the keyboard
 * (arrows step a second, Page Up and Down ten). The input covers the marks, so a tip over the pointer
 * says when it points at, and which moment, when one is that close.
 */
const track = (
  h: Html.H<ReplayPlayerMessage>,
  options: {
    readonly clock: number;
    readonly length: number;
    readonly origin: number;
    readonly share: number;
    readonly pages: ReadonlyArray<ReplayPage>;
    readonly marks: ReadonlyArray<ReplayMark>;
    readonly idle: Recording['idle'];
    readonly ready: boolean;
    readonly pointed: number | null;
  },
) => {
  const { clock, length, origin, share, pages, marks, idle, ready, pointed } = options;
  const at = (ts: number) => Math.min(1, Math.max(0, length > 0 ? (ts - origin) / length : 0));
  const near =
    pointed === null || length <= 0
      ? undefined
      : [...marks, ...pages.map(({ ts, path }) => ({ ts, label: path }))]
          .map((m) => ({ m, d: Math.abs((m.ts - origin) / length - pointed) }))
          // Within a hundredth of the track: a few pixels at any width the player has.
          .filter((c) => c.d <= 0.01)
          .toSorted((a, b) => a.d - b.d)[0]?.m;
  const tip =
    pointed === null || !ready || length <= 0
      ? null
      : h.span
          .class('tip replay-tip tabular')
          .attr('aria-hidden', 'true')
          // Kept inside the track's ends, so a tip at either one isn't cut off by the player's edge.
          .style({ left: `clamp(48px, ${pointed * 100}%, calc(100% - 48px))` })
          .children(
            near === undefined
              ? fmtOffset(pointed * length)
              : `${fmtOffset(near.ts - origin)} · ${near.label}`,
          );
  // Before the first page's line, the track is its page's too.
  const stretches = pages.length === 0 ? [{ ts: origin, path: '' }] : pages;
  return h.div
    .class('replay-track')
    .attr('data-disabled', ready ? undefined : '')
    .onMount(
      TrackPointer().pipe(
        Mount.map((x: number) => ReplayPlayerMessage.PointedScrubber({ share: x < 0 ? null : x })),
      ),
    )
    .children(
      tip,
      h.div
        .class('replay-track-drawn')
        .attr('aria-hidden', 'true')
        .children(
          stretches.map(({ ts }, i) => {
            const from = i === 0 ? 0 : at(ts);
            const next = stretches[i + 1];
            const to = next === undefined ? 1 : at(next.ts);
            return h.span
              .key(`page:${i}`)
              .class('replay-stretch')
              .style({ left: `${from * 100}%`, width: `calc(${(to - from) * 100}% - 2px)` });
          }),
          idle.map(({ from, to }, i) =>
            h.span
              .key(`idle:${i}`)
              .class('replay-idle')
              .style({ left: `${at(from) * 100}%`, width: `${(at(to) - at(from)) * 100}%` }),
          ),
          h.span
            .key('done')
            .class('replay-done')
            .style({ width: `${share * 100}%` }),
          marks.map(({ ts, kind }, i) =>
            h.span
              .key(`${kind}:${ts}:${i}`)
              .class('replay-mark')
              .attr('data-kind', kind)
              .style({ left: `${at(ts) * 100}%` }),
          ),
          h.span
            .key('head')
            .class('replay-head')
            .style({ left: `${share * 100}%` }),
        ),
      h.input
        .class('replay-range')
        .attrs({
          type: 'range',
          'aria-label': 'Position',
          'aria-valuetext': `${fmtOffset(clock)} of ${fmtOffset(length)}`,
          min: '0',
          // Whole steps to the end: a step that ends short of it would leave End a second before it.
          max: String(Math.max(Math.ceil(length / 1000) * 1000, 1000)),
          step: '1000',
          disabled: ready ? undefined : '',
        })
        .value(String(Math.round(Math.min(clock, length))))
        .on('input', ({ value }) => ReplayPlayerMessage.ScrubbedTo({ at: Number(value) })),
    );
};
