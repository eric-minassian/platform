import { describe, expect, it } from '@effect/vitest';
import { ReplayResponse, SESSION_MAX_MS, SessionResponse } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { fmtOffset } from '#domain/analytics';
import { PlayRecording, Report } from '../../../features/replay/ReplayPlayer.ts';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';
import { ReplayBeside } from './SessionPage.ts';

/** A session's start, as the list's link names it: `Dec 2, 14:05`. */
const started = HtmlLocator.role('link', { name: /^[A-Z][a-z]{2} \d+, \d\d:\d\d$/ });

/** A session's duration, as its cell reads: `48s`, `1m 16s`, `1h 02m`. */
const duration = /^(\d+s|\d+m \d\ds|\d+h \d\dm)$/;

/** Opens the list's first session by its row, checking its start links to the same place. */
const openFirst = (play: Parameters<Parameters<typeof withConsole>[1]>[0]) =>
  Effect.gen(function* () {
    yield* play.expect(started).toExist();
    const link = Locator.all(play.root.container, started)[0]!;
    expect(link.attrs?.['href']).toMatch(/^\/apps\/atlas\/sessions\/[^/?]+\?(.*&)?at=\d+/);
    // Sessions can start in the same minute: the first row is the first duration in the table.
    const durations = HtmlLocator.role('cell', { name: duration }).pipe(
      Locator.inside(HtmlLocator.role('table', { name: 'Sessions' })),
    );
    yield* play.click(
      Locator.make("the first session's duration", (root) => Locator.all(root, durations).slice(0, 1)),
    );
  });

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
const lastMoment = (
  play: Parameters<Parameters<typeof withConsole>[1]>[0],
  opened: Effect.Success<typeof readOpened>,
) => {
  const timeline = HtmlLocator.role('list', { name: 'Session timeline' });
  const moments = Locator.all(
    play.root.container,
    HtmlLocator.role('button', { name: /^Play from / }).pipe(Locator.inside(timeline)),
  );
  const at = Locator.textOf(moments.at(-1)!).trim();
  const ts = opened.session.items
    .filter((i) => i.event.t !== 'replay')
    .findLast((i) => fmtOffset(Date.parse(i.ts) - opened.start) === at)!.ts;
  return {
    at,
    ts: Date.parse(ts),
    button: HtmlLocator.role('button', { name: `Play from ${at}` }).pipe(Locator.inside(timeline)),
  };
};

describe('sessions', () => {
  it.live('filters live in the URL, and a session opens with its moment', () =>
    withConsole('/apps/atlas/sessions', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('table', { name: 'Sessions' })).toExist();
        expect(Locator.all(play.root.container, started).length).toBeGreaterThan(0);
        for (const [role, name] of [
          ['switch', 'With errors'],
          ['switch', 'With replay'],
          ['combobox', 'Page'],
          ['combobox', 'Country'],
          ['combobox', 'Device'],
          ['searchbox', 'User hash'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('switch', { name: 'With replay' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { replay: true } });
        // A row opens its session at its moment; its start is a link there too (a new tab).
        yield* openFirst(play);
        const route = yield* currentRoute;
        expect(route._tag).toBe('Session');
        expect(route.search).toHaveProperty('at');
      }),
    ),
  );

  it.live("a user hash narrows the list once it's entered, and Clear filters takes every filter off", () =>
    withConsole('/apps/atlas/sessions?f=%7B%22errors%22%3Atrue%7D', (play) =>
      Effect.gen(function* () {
        const user = HtmlLocator.role('searchbox', { name: 'User hash' });
        yield* play.type(user, '886b2925');
        // Typing alone doesn't read again; submitting does.
        expect((yield* currentRoute).search).toMatchObject({ f: { errors: true } });
        yield* play.submit(user);
        expect((yield* currentRoute).search).toMatchObject({ f: { errors: true, user: '886b2925' } });
        yield* play.click(
          HtmlLocator.role('button', { name: 'Clear filters' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Filters' })),
          ),
        );
        expect((yield* currentRoute).search).not.toHaveProperty('f');
      }),
    ),
  );
});

describe('session', () => {
  it.live('its facts, the replay with its controls, and a timeline whose moments play from there', () =>
    withConsole('/apps/atlas/sessions?f=%7B%22replay%22%3Atrue%2C%22errors%22%3Atrue%7D', (play) =>
      Effect.gen(function* () {
        yield* openFirst(play);
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^Session / })).toExist();
        const timeline = HtmlLocator.role('list', { name: 'Session timeline' });
        yield* play.expect(timeline).toExist();
        expect(
          Locator.all(play.root.container, Locator.text('Viewed').pipe(Locator.inside(timeline))).length,
        ).toBeGreaterThan(0);
        // A server request links its trace; a browser error links its group.
        expect(
          Locator.all(
            play.root.container,
            HtmlLocator.role('link', { name: /^Trace of / }).pipe(Locator.inside(timeline)),
          ).length,
        ).toBeGreaterThan(0);
        yield* play
          .expect(HtmlLocator.role('link', { name: /^TypeError: / }).pipe(Locator.inside(timeline)))
          .toHaveAttribute('href', /fp=fp_health/);
        for (const [role, name] of [
          ['link', 'View logs'],
          ['button', 'Copy id'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();

        const opened = yield* readOpened;
        expect(opened.at).toBeTypeOf('number');
        const { start, total } = opened;
        const chunks = opened.replay.chunks;

        // Where the page has room for the replay beside the timeline, it's drawn in place.
        yield* play.mounted(ReplayBeside, { beside: true, focused: false });
        expect(
          Locator.all(play.root.container, HtmlLocator.role('button', { name: /^Play replay/ })),
        ).toEqual([]);
        const player = HtmlLocator.role('region', { name: 'Replay' });
        const inPlayer = (role: Parameters<typeof HtmlLocator.role>[0], name: string) =>
          HtmlLocator.role(role, { name }).pipe(Locator.inside(player));
        yield* play.expect(inPlayer('combobox', 'Speed')).toExist();
        yield* play.expect(inPlayer('switch', 'Skip idle')).toExist();
        // The recording loads in its mount; until then Play waits.
        yield* play.expect(inPlayer('button', 'Play')).toHaveAttribute('aria-disabled', 'true');
        yield* play.mounted(PlayRecording, Report.Ready({ start, total, width: 1280, height: 800 }));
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
        yield* play
          .expect(Locator.attr('aria-current', 'step').pipe(Locator.inside(timeline)))
          .toHaveText(/^0:0[01]/);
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
      }),
    ),
  );

  it.live(
    'above the timeline, a line plays the replay in a sheet, which a moment on the timeline opens too',
    () =>
      withConsole('/apps/atlas/sessions?f=%7B%22replay%22%3Atrue%7D', (play) =>
        Effect.gen(function* () {
          yield* openFirst(play);
          const timeline = HtmlLocator.role('list', { name: 'Session timeline' });
          yield* play.expect(timeline).toExist();
          const opened = yield* readOpened;
          const { start, total } = opened;
          const chunks = opened.replay.chunks;

          // No player in the page: its place is a line, and the recording isn't read until it's opened.
          yield* play.mounted(ReplayBeside, { beside: false, focused: false });
          const strip = HtmlLocator.role('button', { name: /^Play replay · \S/ });
          yield* play.expect(strip).toExist();
          expect(Locator.all(play.root.container, HtmlLocator.role('region', { name: 'Replay' }))).toEqual(
            [],
          );

          // "Play replay" opens the sheet, whose player plays from the start once it's read.
          yield* play.click(strip);
          const sheet = HtmlLocator.role('dialog', { name: 'Replay' });
          const inSheet = (role: Parameters<typeof HtmlLocator.role>[0], name: string) =>
            HtmlLocator.role(role, { name }).pipe(Locator.inside(sheet));
          yield* play.expect(inSheet('region', 'Replay')).toExist();
          yield* play.mounted(PlayRecording, Report.Ready({ start, total, width: 1280, height: 800 }));
          yield* play.expectMount(
            PlayRecording({
              chunks,
              speed: 1,
              skipIdle: true,
              control: null,
              seek: { ts: start, nonce: 1 },
              shown: true,
            }),
          );
          yield* play.mounted(PlayRecording, Report.Moved({ at: 0, playing: true }));
          yield* play.mounted(PlayRecording, Report.Ticked({ at: 1_000 }));
          yield* play.expect(inSheet('button', 'Pause')).toExist();
          expect(unnamedControls(play.root.container)).toEqual([]);

          // Closed, the sheet keeps its player, paused; the timeline marks where it was left.
          yield* play.click(inSheet('button', 'Close the replay'));
          yield* play.expectMount(
            PlayRecording({
              chunks,
              speed: 1,
              skipIdle: true,
              control: null,
              seek: { ts: start, nonce: 1 },
              shown: false,
            }),
          );
          yield* play
            .expect(Locator.attr('aria-current', 'step').pipe(Locator.inside(timeline)))
            .toHaveText(/^0:0[01]/);

          // A moment on the timeline opens the sheet again, playing from there.
          const { ts, button } = lastMoment(play, opened);
          yield* play.click(button);
          yield* play.expectMount(
            PlayRecording({
              chunks,
              speed: 1,
              skipIdle: true,
              control: null,
              seek: { ts, nonce: 2 },
              shown: true,
            }),
          );
          expect((yield* currentRoute)._tag).toBe('Session');
        }),
      ),
  );

  it.live("a session that wasn't recorded says so in its replay's place, with no player", () =>
    withConsole('/apps/atlas/sessions', (play) =>
      Effect.gen(function* () {
        yield* play.expect(started).toExist();
        yield* play.click(
          Locator.make("an unrecorded session's start", (root) =>
            Locator.all(root, started)
              .filter((link) => link.attrs?.['href']?.includes('replay=false'))
              .slice(0, 1),
          ),
        );
        yield* play.expect(HtmlLocator.role('list', { name: 'Session timeline' })).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Replay' })).toHaveText('Not recorded');
        for (const name of ['Play', /^Play from /])
          expect(Locator.all(play.root.container, HtmlLocator.role('button', { name }))).toEqual([]);
      }),
    ),
  );

  it.live('a session the stage has no record of says so, titled as not found, with the way back', () =>
    withConsole('/apps/atlas/sessions/nope-session', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No session nope-session on prod')).toExist();
        expect(play.root.head().title).toBe('Not found · atlas · Platform');
        const back = HtmlLocator.role('link', { name: 'All sessions' });
        yield* play.expect(back).toExist();
        expect(Locator.all(play.root.container, back)[0]!.attrs?.['href']?.split('?')[0]).toBe(
          '/apps/atlas/sessions',
        );
      }),
    ),
  );
});
