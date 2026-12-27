import { describe, expect, it } from '@effect/vitest';
import { ReplayResponse, SESSION_MAX_MS, SessionResponse } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { fmtOffset } from '#domain/analytics';
import { PlayerKeys, PlayRecording, Report, STEP_MS } from '../../../features/replay/ReplayPlayer.ts';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';
import { FollowPhone } from './SessionPage.ts';

type Play = Parameters<Parameters<typeof withConsole>[1]>[0];

/** The list's rows, each one its session's link. */
const rows = HtmlLocator.role('link', { name: /^(Visitor|User) / }).pipe(
  Locator.inside(HtmlLocator.role('list', { name: 'Sessions, newest first' })),
);

const search = (filters: object) => `/apps/atlas/sessions?f=${encodeURIComponent(JSON.stringify(filters))}`;

/** Follows the first of the list's rows whose link is wanted, as a browser does. */
const openRow = (play: Play, wanted: (href: string) => boolean = () => true) =>
  Effect.gen(function* () {
    yield* play.expect(rows).toExist();
    const hrefs = Locator.all(play.root.container, rows).map((row) => row.attrs?.['href'] ?? '');
    const href = hrefs.find(wanted)!;
    expect(href).toMatch(/^\/apps\/atlas\/sessions\/[^/?]+\?(.*&)?at=\d+/);
    const router = yield* Router.Router;
    yield* router.navigate(href);
    yield* TestHost.settle;
  });

const timeline = HtmlLocator.role('list', { name: 'Moments' });
const journey = HtmlLocator.role('region', { name: 'Journey' });
/** Its picture says nothing in a test: no clicks, never idle. */
const recording = { host: 'atlas.example.com', idle: [], clicks: [] };

/** The open session and its recording, as the page read them: around the moment the list opened it at. */
const readOpened = Effect.gen(function* () {
  const route = yield* currentRoute;
  const opened = route._tag === 'Session' ? { sid: route.params.sid, at: route.search.at } : undefined;
  const sid = opened?.sid ?? '';
  const moment = opened?.at ?? 0;
  const around = SESSION_MAX_MS + 3_600_000;
  const query = `stage=prod&from=${moment - around}&to=${moment + around}`;
  const http = yield* HttpClient.HttpClient;
  const read = <A, I>(schema: Schema.Codec<A, I>, path: string) =>
    http.get(path).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.orDie,
    );
  const session = yield* read(SessionResponse, `/v1/apps/atlas/sessions/${sid}?${query}`);
  const replay = yield* read(ReplayResponse, `/v1/apps/atlas/sessions/${sid}/replay?${query}`);
  const start = Date.parse(session.session.start);
  return { at: opened?.at, session, replay, start, total: Date.parse(session.session.end) - start };
});

/** The timeline's "Play from" moments, the last of them, and when it is. */
const lastMoment = (play: Play, opened: Effect.Success<typeof readOpened>) => {
  const moments = HtmlLocator.role('button', { name: /^Play from / }).pipe(Locator.inside(timeline));
  const at = Locator.textOf(Locator.all(play.root.container, moments).at(-1)!).trim();
  const ts = opened.session.items
    .filter(({ event }) => event.t !== 'replay' && event.t !== 'leave')
    .findLast((i) => fmtOffset(Date.parse(i.ts) - opened.start) === at)!.ts;
  return {
    at,
    ts: Date.parse(ts),
    button: Locator.make('the last moment', (root) => Locator.all(root, moments).slice(-1)),
  };
};

describe('sessions', () => {
  it.live('filters live in the URL, and a session opens with its moment and the list it came from', () =>
    withConsole('/apps/atlas/sessions', (play) =>
      Effect.gen(function* () {
        yield* play.expect(rows).toExist();
        const filters = HtmlLocator.role('group', { name: 'Filters' });
        for (const name of ['With errors', 'With replay', 'Page', 'Country', 'Device'])
          yield* play.expect(HtmlLocator.role('button', { name }).pipe(Locator.inside(filters))).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);

        yield* play.click(HtmlLocator.role('button', { name: 'With replay' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { replay: true } });
        yield* play.click(HtmlLocator.role('button', { name: 'Device' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: /Desktop/ }));
        expect((yield* currentRoute).search).toMatchObject({ f: { replay: true, device: 'desktop' } });
        yield* play
          .expect(HtmlLocator.role('button', { name: 'With replay' }))
          .toHaveAttribute('aria-pressed', 'true');

        yield* openRow(play);
        const route = yield* currentRoute;
        expect(route._tag).toBe('Session');
        expect(route.search).toMatchObject({ f: { replay: true, device: 'desktop' } });
        expect(route.search).toHaveProperty('at');
        // Back to the list, as it was filtered.
        const back = HtmlLocator.role('link', { name: 'Sessions' }).pipe(
          Locator.inside(HtmlLocator.role('navigation', { name: 'Breadcrumb' })),
        );
        expect(Locator.all(play.root.container, back)[0]!.attrs?.['href']).toContain('f=');
      }),
    ),
  );

  it.live('one user’s sessions are a filter set from a session, taken off as any other', () =>
    withConsole(search({ errors: true, user: '438b7996' }), (play) =>
      Effect.gen(function* () {
        const off = HtmlLocator.role('button', { name: /^Remove .*User/ });
        yield* play.expect(off).toExist();
        yield* play.click(off);
        expect((yield* currentRoute).search).toMatchObject({ f: { errors: true } });
        expect((yield* currentRoute).search).not.toHaveProperty('f.user');
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        expect((yield* currentRoute).search).not.toHaveProperty('f');
      }),
    ),
  );

  it.live('a filter nothing matches says so in its own words, with the way back', () =>
    withConsole(search({ errors: true, user: '0000aaaa', country: 'DE' }), (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No sessions of this user')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        yield* play.expect(rows).toExist();
      }),
    ),
  );

  it.live('fifty at a time, to the newest hundred it reads', () =>
    withConsole('/apps/atlas/sessions', (play) =>
      Effect.gen(function* () {
        yield* play.expect(rows).toExist();
        expect(Locator.all(play.root.container, rows)).toHaveLength(50);
        yield* play.click(HtmlLocator.role('button', { name: 'Show 50 more' }));
        expect(Locator.all(play.root.container, rows)).toHaveLength(100);
      }),
    ),
  );

  it.live('a list that can’t be read says so, and is read again', () =>
    withConsole(
      '/apps/atlas/sessions',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
          expect(Locator.all(play.root.container, rows)).toEqual([]);
        }),
      { failing: /\/v1\/apps\/atlas\/sessions\?/ },
    ),
  );
});

describe('session', () => {
  it.live('its facts, its journey, the replay with its controls, and a timeline whose moments play', () =>
    withConsole(search({ replay: true, errors: true }), (play) =>
      Effect.gen(function* () {
        yield* openRow(play);
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^(Visitor|User) / })).toExist();
        yield* play.expect(timeline).toExist();
        yield* play.expect(journey).toExist();
        // A server request links its trace; a browser error links its issue.
        expect(
          Locator.all(
            play.root.container,
            HtmlLocator.role('link', { name: /^Trace of / }).pipe(Locator.inside(timeline)),
          ).length,
        ).toBeGreaterThan(0);
        yield* play
          .expect(HtmlLocator.role('link', { name: /^Issue of / }).pipe(Locator.inside(timeline)))
          .toHaveAttribute('href', /^\/apps\/atlas\/issues\/err%3Afp_health/);

        const opened = yield* readOpened;
        expect(opened.at).toBeTypeOf('number');
        const { start, total } = opened;
        const chunks = opened.replay.chunks;

        const player = HtmlLocator.role('region', { name: 'Replay' });
        const inPlayer = (role: Parameters<typeof HtmlLocator.role>[0], name: string) =>
          HtmlLocator.role(role, { name }).pipe(Locator.inside(player));
        yield* play.expect(inPlayer('switch', 'Skip idle')).toExist();
        // The recording loads in its mount; until then Play waits.
        yield* play.expect(inPlayer('button', 'Play')).toHaveAttribute('aria-disabled', 'true');
        yield* play.mounted(
          PlayRecording,
          Report.Ready({ start, total, width: 1280, height: 800, recording }),
        );
        yield* play.expect(inPlayer('button', 'Play')).toHaveAttribute('aria-disabled', false);
        expect(unnamedControls(play.root.container)).toEqual([]);

        // Play asks the replayer to play from where it is; as it plays, the timeline follows it.
        yield* play.click(inPlayer('button', 'Play'));
        yield* play.expectMount(
          PlayRecording({
            chunks,
            speed: 1,
            skipIdle: true,
            control: { play: true, at: 0, nonce: 1 },
            seek: null,
            shown: true,
          }),
        );
        yield* play.mounted(PlayRecording, Report.Moved({ at: 0, playing: true }));
        yield* play.expect(inPlayer('button', 'Pause')).toExist();
        yield* play.mounted(PlayRecording, Report.Ticked({ at: 1_000 }));
        // The timeline marks the moment the replay is at: one of its first second.
        const here = Locator.attr('aria-current', 'step');
        yield* play.expect(here.pipe(Locator.inside(timeline))).toHaveText(/^0:0[01]/);
        yield* play.expect(here.pipe(Locator.inside(journey))).toHaveText(/^0:00/);
        yield* play.click(inPlayer('button', 'Pause'));
        yield* play.mounted(PlayRecording, Report.Moved({ at: 1_000, playing: false }));
        yield* play.expect(inPlayer('button', 'Play')).toExist();

        // A moment on the timeline plays the replay from there.
        const { at, ts, button } = lastMoment(play, opened);
        yield* play.click(button);
        yield* play.expectMount(
          PlayRecording({
            chunks,
            speed: 1,
            skipIdle: true,
            control: { play: false, at: 1_000, nonce: 2 },
            seek: { ts, nonce: 1 },
            shown: true,
          }),
        );
        yield* play.mounted(PlayRecording, Report.Moved({ at: ts - start, playing: true }));
        yield* play
          .expect(inPlayer('slider', 'Position'))
          .toHaveAttribute('aria-valuetext', new RegExp(`^${at} of `));
        expect((yield* currentRoute)._tag).toBe('Session');
        yield* play.click(HtmlLocator.role('button', { name: 'More' }));
        for (const name of ['View its logs', 'Copy session id'])
          yield* play.expect(HtmlLocator.role('menuitem', { name })).toExist();
      }),
    ),
  );

  it.live('Space and the arrows work the player from anywhere on the page', () =>
    withConsole(search({ replay: true }), (play) =>
      Effect.gen(function* () {
        yield* openRow(play);
        yield* play.expect(timeline).toExist();
        const opened = yield* readOpened;
        const { start, total } = opened;
        yield* play.mounted(
          PlayRecording,
          Report.Ready({ start, total, width: 1280, height: 800, recording }),
        );
        const asked = (control: { play: boolean; at: number; nonce: number }) =>
          PlayRecording({
            chunks: opened.replay.chunks,
            speed: 1,
            skipIdle: true,
            control,
            seek: null,
            shown: true,
          });
        yield* play.mounted(PlayerKeys, 'toggle');
        yield* play.expectMount(asked({ play: true, at: 0, nonce: 1 }));
        yield* play.mounted(PlayRecording, Report.Moved({ at: 0, playing: true }));
        yield* play.mounted(PlayRecording, Report.Ticked({ at: 1_000 }));
        yield* play.mounted(PlayerKeys, 'forward');
        yield* play.expectMount(asked({ play: true, at: 1_000 + STEP_MS, nonce: 2 }));
      }),
    ),
  );

  it.live('the timeline narrows to one kind of moment', () =>
    withConsole(search({ replay: true, errors: true }), (play) =>
      Effect.gen(function* () {
        yield* openRow(play);
        yield* play.expect(timeline).toExist();
        const lines = () =>
          Locator.all(play.root.container, HtmlLocator.role('listitem').pipe(Locator.inside(timeline)))
            .length;
        const every = lines();
        const show = HtmlLocator.role('group', { name: 'Show' });
        yield* play.click(HtmlLocator.role('button', { name: /^Errors/ }).pipe(Locator.inside(show)));
        expect(lines()).toBeGreaterThan(0);
        expect(lines()).toBeLessThan(every);
        yield* play.click(HtmlLocator.role('button', { name: 'All' }).pipe(Locator.inside(show)));
        expect(lines()).toBe(every);
      }),
    ),
  );

  it.live('on a phone, a strip plays the replay in a sheet, which a moment on the timeline opens too', () =>
    withConsole(search({ replay: true }), (play) =>
      Effect.gen(function* () {
        yield* openRow(play);
        yield* play.expect(timeline).toExist();
        const opened = yield* readOpened;
        const { start, total } = opened;
        const chunks = opened.replay.chunks;

        // No player in the page: its place is a strip, and the recording isn't read until it's opened.
        yield* play.mounted(FollowPhone, { phone: true, focused: false });
        const strip = HtmlLocator.role('button', { name: /^Play the replay, \S/ });
        yield* play.expect(strip).toExist();
        expect(Locator.all(play.root.container, HtmlLocator.role('region', { name: 'Replay' }))).toEqual([]);

        // It opens the sheet, whose player plays from the start once it's read.
        yield* play.click(strip);
        const sheet = HtmlLocator.role('dialog');
        const inSheet = (role: Parameters<typeof HtmlLocator.role>[0], name: string) =>
          HtmlLocator.role(role, { name }).pipe(Locator.inside(sheet));
        yield* play.expect(inSheet('region', 'Replay')).toExist();
        yield* play.mounted(
          PlayRecording,
          Report.Ready({ start, total, width: 1280, height: 800, recording }),
        );
        const drawn = (seek: { ts: number; nonce: number }, shown: boolean) =>
          PlayRecording({ chunks, speed: 1, skipIdle: true, control: null, seek, shown });
        yield* play.expectMount(drawn({ ts: start, nonce: 1 }, true));
        yield* play.mounted(PlayRecording, Report.Moved({ at: 0, playing: true }));
        yield* play.mounted(PlayRecording, Report.Ticked({ at: 1_000 }));
        yield* play.expect(inSheet('button', 'Pause')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);

        // Closed, the sheet keeps its player, paused; the timeline marks where it was left.
        yield* play.click(inSheet('button', 'Close the replay'));
        yield* play.expectMount(drawn({ ts: start, nonce: 1 }, false));
        yield* play
          .expect(Locator.attr('aria-current', 'step').pipe(Locator.inside(timeline)))
          .toHaveText(/^0:0[01]/);

        // A moment on the timeline opens the sheet again, playing from there.
        const { ts, button } = lastMoment(play, opened);
        yield* play.click(button);
        yield* play.expectMount(drawn({ ts, nonce: 2 }, true));
        expect((yield* currentRoute)._tag).toBe('Session');
      }),
    ),
  );

  it.live("a session that wasn't recorded says so in its replay's place, with no player", () =>
    withConsole('/apps/atlas/sessions', (play) =>
      Effect.gen(function* () {
        yield* openRow(play, (href) => href.includes('replay=false'));
        yield* play.expect(timeline).toExist();
        yield* play.expect(Locator.text('This session wasn’t recorded')).toExist();
        for (const name of ['Play', /^Play from /])
          expect(Locator.all(play.root.container, HtmlLocator.role('button', { name }))).toEqual([]);
      }),
    ),
  );

  it.live('a session the stage has no record of says so, titled as not found, with the way back', () =>
    withConsole('/apps/atlas/sessions/nope-session', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('nope-session')).toExist();
        expect(play.root.head().title).toBe('Not found · atlas · Platform');
        const back = HtmlLocator.role('link', { name: 'All sessions' });
        yield* play.expect(back).toExist();
        expect(Locator.all(play.root.container, back)[0]!.attrs?.['href']?.split('?')[0]).toBe(
          '/apps/atlas/sessions',
        );
      }),
    ),
  );

  it.live('a session that can’t be read keeps its page and offers to read it again', () =>
    withConsole(
      '/apps/atlas/sessions/2705489c6fdemo',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Visitor 2705' })).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
        }),
      { failing: /\/sessions\/2705489c6fdemo/ },
    ),
  );
});
