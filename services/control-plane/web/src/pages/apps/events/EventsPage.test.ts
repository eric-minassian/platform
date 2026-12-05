import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { stageMemory } from '../../../queries/remembered.ts';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

/** How many events a stage's table listed, read back as its next load does. */
const rows = stageMemory('event-rows', Schema.Finite);

/** A browser's storage, for the page to remember what it showed in. */
const storage = () => {
  const items: Record<string, string> = {};
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => items[key] ?? null,
      setItem: (key: string, value: string) => {
        items[key] = value;
      },
    },
    configurable: true,
    writable: true,
  });
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

const view = (name: string) =>
  HtmlLocator.role('button', { name }).pipe(
    Locator.inside(HtmlLocator.role('group', { name: 'Events view' })),
  );

describe('events', () => {
  it.live('trends list each event; picking one breaks it down by a prop', () =>
    withConsole('/apps/atlas/events', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('cell', { name: 'search.run' }));
        expect((yield* currentRoute).search).toMatchObject({ event: 'search.run' });
        // The props its latest lines carry, the most carried first.
        yield* play.expect(HtmlLocator.role('list', { name: 'search.run by results' })).toExist();
        yield* play.click(HtmlLocator.role('combobox', { name: 'Prop' }));
        yield* play.click(HtmlLocator.role('option', { name: 'layout' }));
        expect((yield* currentRoute).search).toMatchObject({ prop: 'layout' });
        yield* play.expect(HtmlLocator.role('list', { name: 'search.run by layout' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // Closing the props leaves the event behind.
        yield* play.click(HtmlLocator.role('button', { name: 'Close the props' }));
        expect((yield* currentRoute).search).not.toHaveProperty('event');
      }),
    ),
  );

  it.live('the table remembers how many events it listed, so its next load holds as many rows', () => {
    storage();
    return withConsole('/apps/atlas/events', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table', { name: 'Events' });
        yield* play
          .expect(HtmlLocator.role('row', { name: /item\.saved/ }).pipe(Locator.inside(table)))
          .toExist();
        const listed = Locator.all(play.root.container, HtmlLocator.role('row').pipe(Locator.inside(table)));
        // Its header's row, then one for each event.
        expect(rows.read('atlas/prod')).toBe(listed.length - 1);
      }),
    );
  });

  it.live('a funnel of steps converts, and its steps live in the URL', () =>
    withConsole('/apps/atlas/events?tab=funnels', (play) =>
      Effect.gen(function* () {
        const funnel = HtmlLocator.role('list', { name: 'Funnel' });
        yield* play.expect(funnel).toExist();
        expect(
          Locator.all(play.root.container, HtmlLocator.role('listitem').pipe(Locator.inside(funnel))).length,
        ).toBeGreaterThanOrEqual(2);
        yield* play.expect(Locator.text('100%', { exact: true }).pipe(Locator.inside(funnel))).toExist();
        for (const [role, name] of [
          ['combobox', 'Step 1'],
          ['combobox', 'Step 2'],
          ['group', 'Within'],
          ['button', 'Remove step 1'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(
          HtmlLocator.role('button', { name: '1 day' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Within' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ within: '1d' });
        yield* play.click(HtmlLocator.role('button', { name: 'Step' }));
        const route = yield* currentRoute;
        expect('steps' in route.search ? route.search.steps : undefined).toHaveLength(3);
      }),
    ),
  );

  it.live('a step menu lists events and page views by name, as its trigger shows the step', () =>
    withConsole('/apps/atlas/events?tab=funnels', (play) =>
      Effect.gen(function* () {
        const step = HtmlLocator.role('combobox', { name: 'Step 1' });
        // The default funnel starts at the home page, before the stage's events and pages are listed.
        yield* play.expect(step).toHaveText('Viewed /');
        yield* play.click(step);
        const texts = Locator.all(play.root.container, HtmlLocator.role('option')).map((o) =>
          Locator.textOf(o).trim(),
        );
        expect(texts).toContain('$dead_click');
        expect(texts).toContain('Viewed /search');
        expect(texts.filter((t) => /^(event|page):/.test(t))).toEqual([]);
      }),
    ),
  );

  it.live('retention is a cohort triangle of signed-in users', () =>
    withConsole('/apps/atlas/events?tab=retention', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table');
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'Week 0' }).pipe(Locator.inside(table)))
          .toExist();
        expect(
          Locator.all(play.root.container, HtmlLocator.role('rowheader').pipe(Locator.inside(table))).length,
        ).toBeGreaterThan(1);
        expect(
          Locator.all(play.root.container, Locator.text('100%', { exact: true }).pipe(Locator.inside(table)))
            .length,
        ).toBeGreaterThan(1);
        for (const [role, name] of [
          ['group', 'Period'],
          ['combobox', 'Cohort step'],
          ['combobox', 'Return step'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("switching views leaves the other views' choices behind", () =>
    withConsole('/apps/atlas/events?tab=retention&period=day', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('table')).toExist();
        yield* play.click(view('Trends'));
        const trends = (yield* currentRoute).search;
        expect(trends).not.toHaveProperty('tab');
        expect(trends).not.toHaveProperty('period');
        yield* play.click(view('Retention'));
        const back = (yield* currentRoute).search;
        expect(back).toMatchObject({ tab: 'retention' });
        expect(back).not.toHaveProperty('period');
      }),
    ),
  );

  it.live("retention reads its own window and leaves the console's range alone", () =>
    withConsole('/apps/atlas/events?tab=retention&range=1h', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('table')).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /^Time range/ })).toBeAbsent();
        yield* play
          .expect(Locator.text('Weekly cohorts need 8 weeks of data, so this tab uses the last 8 weeks.'))
          .toExist();
        yield* play.click(
          HtmlLocator.role('button', { name: 'Daily' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Period' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ period: 'day', range: '1h' });
      }),
    ),
  );
});

describe('events, when their read fails', () => {
  it.live('one message, in the chart, for the chart and the table; the table is never also empty', () =>
    withConsole(
      '/apps/atlas/events',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the events", { exact: true })).toExist();
          expect(
            Locator.all(play.root.container, Locator.text("Couldn't load the events", { exact: true })),
          ).toHaveLength(1);
          yield* play.expect(Locator.text("Couldn't load the trend")).toBeAbsent();
          yield* play.expect(Locator.text('No events in this range')).toBeAbsent();
          yield* play.expect(HtmlLocator.role('table', { name: 'Events' })).toBeAbsent();
        }),
      { failing: /\/apps\/atlas\/events\?/ },
    ),
  );
});
