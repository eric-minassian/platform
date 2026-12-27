import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import {
  answerHeld,
  currentRoute,
  holdAnswers,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';
import { HoldInspector } from '../../../ui/Inspector.ts';

const lines = HtmlLocator.role('listbox', { name: 'Log lines' });
const panel = HtmlLocator.role('complementary', { name: 'Log line' });
const inPanel = (locator: Locator.Locator) => locator.pipe(Locator.inside(panel));
const box = (name: string) => HtmlLocator.role('checkbox', { name });
const linesAt = (search: object) =>
  `/apps/atlas/logs?view=lines&f=${encodeURIComponent(JSON.stringify(search))}`;

describe('log lines', () => {
  it.live('are listed under a chart of them, with the views, the filters and no control unnamed', () =>
    withConsole('/apps/atlas/logs?view=lines', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Logs' })).toExist();
        yield* play.expect(lines).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Lines over time' })).toExist();
        for (const [role, name] of [
          ['link', 'Requests'],
          ['link', 'Live'],
          ['link', 'Insights'],
          ['textbox', 'Filter logs'],
          ['button', 'Filters'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Lines' }))
          .toHaveAttribute('aria-current', 'page');
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live(
    'a value picked in Filters goes in the address, counted on the button, its siblings still there',
    () =>
      withConsole('/apps/atlas/logs?view=lines', (play) =>
        Effect.gen(function* () {
          yield* play.click(HtmlLocator.role('button', { name: 'Filters' }));
          yield* play.click(box('Error'));
          expect((yield* currentRoute).search).toMatchObject({ f: { levels: ['error'] } });
          yield* play.expect(HtmlLocator.role('button', { name: 'Filters, 1 on' })).toExist();
          yield* play.expect(box('Error')).toBeChecked();
          for (const level of ['Warning', 'Info'])
            yield* play
              .expect(box(level))
              .toHaveAttribute('aria-description', /^[1-9][\d.,]*[KM]? in this range$/);
          yield* play.click(box('Warning'));
          expect((yield* currentRoute).search).toMatchObject({ f: { levels: ['error', 'warn'] } });
        }),
      ),
  );

  it.live('a filter is dropped from its chip, and Clear filters drops the lot', () =>
    withConsole(linesAt({ levels: ['error', 'warn'], streams: ['worker'] }), (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Remove level warn' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { levels: ['error'], streams: ['worker'] } });
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        const { search } = yield* currentRoute;
        expect(search).toMatchObject({ view: 'lines' });
        expect(search).not.toHaveProperty('f');
      }),
    ),
  );

  it.live('a line’s way on names what it’s part of: a job’s line its run, a request’s its request', () =>
    Effect.gen(function* () {
      for (const [search, whole] of [
        [{ streams: ['worker'], levels: ['error'] }, 'run'],
        [{ streams: ['web'], status: ['5xx'] }, 'request'],
      ] as const)
        yield* withConsole(linesAt(search), (play) =>
          Effect.gen(function* () {
            const [first] = Locator.all(
              play.root.container,
              HtmlLocator.role('option').pipe(Locator.inside(lines)),
            );
            yield* play.click(
              HtmlLocator.role('option', { name: HtmlLocator.nameOf(play.root.container, first!) }),
            );
            yield* play.expect(inPanel(HtmlLocator.role('link', { name: `Open its ${whole}` }))).toExist();
          }),
        );
    }),
  );

  it.live('a line opens in the inspector, ↓ moves to the next one, Escape closes it', () =>
    withConsole('/apps/atlas/logs?view=lines', (play) =>
      Effect.gen(function* () {
        const options = Locator.all(
          play.root.container,
          HtmlLocator.role('option').pipe(Locator.inside(lines)),
        );
        expect(options.length).toBeGreaterThan(1);
        const second = HtmlLocator.nameOf(play.root.container, options[1]!);
        yield* play.click(
          HtmlLocator.role('option', { name: HtmlLocator.nameOf(play.root.container, options[0]!) }),
        );
        yield* play.expect(panel).toExist();
        yield* play.expect(inPanel(HtmlLocator.role('button', { name: 'Copy the line as JSON' }))).toExist();
        yield* play.press('ArrowDown');
        yield* play
          .expect(HtmlLocator.role('option', { name: second }))
          .toHaveAttribute('aria-selected', 'true');
        yield* play.mounted(HoldInspector, 'escape-key');
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );

  it.live('lines nothing matches name what was asked, and offer to clear it', () =>
    withConsole('/apps/atlas/logs?view=lines&q=nothing-says-this', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No lines match “nothing-says-this”')).toExist();
        yield* play.expect(lines).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        yield* play.expect(lines).toExist();
      }),
    ),
  );

  it.live('lines and counts that could not be read each say so, where they would be', () =>
    withConsole(
      '/apps/atlas/logs?view=lines',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Couldn’t load the lines')).toExist();
          yield* play.expect(Locator.text('Couldn’t load the counts')).toExist();
          yield* play.expect(HtmlLocator.role('textbox', { name: 'Filter logs' })).toExist();
        }),
      { failing: /\/apps\/atlas\/logs/ },
    ),
  );
});

describe('live lines', () => {
  it.live('stream in, and Pause holds the list while new ones are counted', () =>
    withConsole('/apps/atlas/logs?live=true', (play) =>
      Effect.gen(function* () {
        const note = Locator.className('logs-live-note');
        // What a screen reader is told: that it follows or is paused, never the count at each line.
        const said = HtmlLocator.role('status').pipe(Locator.inside(Locator.attr('class', 'subbar-end')));
        yield* play.expect(HtmlLocator.role('listbox', { name: 'Lines as they arrive' })).toExist();
        yield* play.expect(note).toHaveText(/^[\d.,]+K? lines? since \d\d:\d\d$/);
        yield* play.expect(said).toHaveText('Following new lines');
        yield* play.click(HtmlLocator.role('button', { name: 'Pause' }));
        yield* play.expect(note).toHaveText(/^Paused · \d+ new$/);
        yield* play.expect(said).toHaveText('Paused');
        yield* play.click(HtmlLocator.role('button', { name: 'Resume' }));
        yield* play.expect(HtmlLocator.role('button', { name: 'Pause' })).toExist();
      }),
    ),
  );

  it.live('are the stage’s on screen: another’s start over, with none held from this one', () =>
    withConsole('/apps/atlas/logs?live=true', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Pause' }));
        yield* play.expect(Locator.className('logs-live-note')).toHaveText(/^Paused/);
        yield* (yield* Router.Router).navigate('/apps/atlas/logs?live=true&stage=pr-41');
        yield* play.expect(HtmlLocator.role('button', { name: 'Pause' })).toExist();
        yield* play.expect(Locator.className('logs-live-note')).toHaveText(/ since /);
      }),
    ),
  );
});

describe('insights', () => {
  it.live("opens with nothing run, over the stage's own log groups", () =>
    withConsole('/apps/atlas/logs?insights=', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Logs Insights query' })).toExist();
        yield* play.expect(Locator.text('/platform/apps/atlas/prod/*')).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Results' })).toBeAbsent();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a query to start from runs as it is picked, and goes in the address', () =>
    withConsole('/apps/atlas/logs?insights=', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: /^Failed runs by job/ }));
        const { search } = yield* currentRoute;
        expect(search).toHaveProperty('insights', expect.stringContaining('t = "job"'));
        yield* play.expect(HtmlLocator.role('region', { name: 'Results' })).toExist();
        yield* play.expect(HtmlLocator.role('table')).toExist();
      }),
    ),
  );

  it.live('a link that carries a query runs it, and one by time and level is drawn as a chart', () =>
    withConsole(
      `/apps/atlas/logs?insights=${encodeURIComponent('stats count(*) as n by bin(1h), level')}`,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('region', { name: 'Results' })).toExist();
          yield* play.expect(HtmlLocator.role('list', { name: 'Series' })).toExist();
        }),
    ),
  );

  it.live('an answer is drawn as its own query asked until the next one’s is here', () =>
    withConsole(
      `/apps/atlas/logs?insights=${encodeURIComponent('stats count(*) as n by bin(1h), level')}`,
      (play) =>
        Effect.gen(function* () {
          const series = HtmlLocator.role('list', { name: 'Series' });
          yield* play.expect(series).toExist();
          holdAnswers(/\/insights/);
          yield* play.click(HtmlLocator.role('button', { name: /^Failed runs by job/ }));
          yield* play.expect(HtmlLocator.role('button', { name: 'Running…' })).toExist();
          yield* play.expect(series).toExist();
          yield* play.expect(HtmlLocator.role('table')).toBeAbsent();
          answerHeld();
          yield* play.expect(HtmlLocator.role('table')).toExist();
          yield* play.expect(series).toBeAbsent();
        }),
    ),
  );
});
