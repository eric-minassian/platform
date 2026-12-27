import { describe, expect, it } from '@effect/vitest';
import type { EventPropsResponse } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  answerHeld,
  currentRoute,
  holdAnswers,
  linksToNowhere,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const view = (name: string) =>
  HtmlLocator.role('link', { name }).pipe(
    Locator.inside(HtmlLocator.role('navigation', { name: 'Events views' })),
  );

const region = (name: string) => HtmlLocator.role('region', { name });

describe('events', () => {
  it.live('every event is a row that opens its own page, its trend, change and users beside it', () =>
    withConsole('/apps/atlas/events', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table', { name: 'Events' });
        yield* play
          .expect(HtmlLocator.role('link', { name: 'search.run' }).pipe(Locator.inside(table)))
          .toHaveAttribute('href', /\/apps\/atlas\/events\?event=search\.run/);
        for (const name of ['Event', 'Events', 'Change', 'Users'])
          yield* play
            .expect(HtmlLocator.role('columnheader', { name }).pipe(Locator.inside(table)))
            .toExist();
        yield* play.expect(Locator.text('K visitors')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('the text narrows the events, and says so when none match', () =>
    withConsole('/apps/atlas/events', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'search.run' })).toExist();
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter events' }), 'nothing-like-it');
        yield* play.expect(Locator.text('No events match “nothing-like-it”')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        yield* play.expect(HtmlLocator.role('link', { name: 'search.run' })).toExist();
      }),
    ),
  );

  it.live('one message for a failed read, in the table, and never “no events” too', () =>
    withConsole(
      '/apps/atlas/events',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the events', { exact: true })).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: /^Retry/ })).toExist();
          yield* play.expect(Locator.text('No events in this range')).toBeAbsent();
        }),
      { failing: /\/apps\/atlas\/events\?/ },
    ),
  );

  it.live('a stage that tracks nothing says how to start', () =>
    withConsole('/apps/shortlinks/events', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No events in this range')).toExist();
        yield* play.expect(HtmlLocator.role('searchbox', { name: 'Filter events' })).toBeAbsent();
      }),
    ),
  );
});

describe('an event', () => {
  it.live('is split by the prop it carries most, and a value narrows it until pressed again', () =>
    withConsole('/apps/atlas/events?event=search.run', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'search.run' })).toExist();
        yield* play.expect(Locator.text('by results')).toExist();
        const value = HtmlLocator.role('button', { name: /^11-50/ }).pipe(
          Locator.inside(HtmlLocator.role('list', { name: 'Values of results' })),
        );
        yield* play.expect(value).toHaveAttribute('aria-pressed', 'false');
        yield* play.click(value);
        expect((yield* currentRoute).search).toMatchObject({ where: { prop: 'results', value: '11-50' } });
        yield* play.expect(value).toHaveAttribute('aria-pressed', 'true');
        yield* play.expect(Locator.text('by results')).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        expect((yield* currentRoute).search).not.toHaveProperty('where');
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('what it counts and splits is of the prop and the value picked, or still to come', () =>
    withConsole('/apps/atlas/events?event=search.run', (play) =>
      Effect.gen(function* () {
        const legend = HtmlLocator.role('list', { name: 'Legend' });
        const figures = Locator.className('ev-figure');
        yield* play.expect(legend).toHaveText(/11-50/);
        yield* play.expect(figures).toHaveCount(2);
        holdAnswers(/\/events\/search\.run\/series\?/);
        yield* play.click(
          HtmlLocator.role('button', { name: 'layout' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Prop' })),
          ),
        );
        yield* play.expect(Locator.text('by layout')).toExist();
        yield* play.expect(Locator.text('11-50').pipe(Locator.inside(legend))).toBeAbsent();
        // The count is the list's own; who did it comes with the split.
        yield* play.expect(figures).toHaveCount(1);
        answerHeld();
        yield* play.expect(figures).toHaveCount(2);
        yield* play.expect(legend).toHaveText(/list|cards/);

        holdAnswers(/\/events\/search\.run\/series\?/);
        yield* play.click(
          HtmlLocator.role('button', { name: /^cards/ }).pipe(
            Locator.inside(HtmlLocator.role('list', { name: 'Values of layout' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ where: { prop: 'layout', value: 'cards' } });
        yield* play.expect(figures).toBeAbsent();
        answerHeld();
        yield* play.expect(figures).toHaveCount(2);
      }),
    ),
  );

  it.live('a value no query can hold is listed, not offered to narrow by', () =>
    withConsole(
      '/apps/atlas/events?event=search.run',
      (play) =>
        Effect.gen(function* () {
          const values = HtmlLocator.role('list', { name: 'Values of results' });
          const pressable = HtmlLocator.role('button').pipe(Locator.inside(values));
          yield* play.expect(Locator.text('say "hi"').pipe(Locator.inside(values))).toExist();
          yield* play.expect(pressable).toHaveCount(1);
          yield* play.expect(pressable).toHaveText(/plain/);
        }),
      {
        amended: {
          of: /\/props\?/,
          as: (answer) => ({
            ...(answer as EventPropsResponse),
            rows: ['say "hi"', 'C:\\temp', 'two\nlines', 'x'.repeat(201), 'plain'].map((value, i) => ({
              value,
              count: 9 - i,
            })),
          }),
        },
      },
    ),
  );

  it.live('another prop splits it, and its users are counted unsplit', () =>
    withConsole('/apps/atlas/events?event=search.run', (play) =>
      Effect.gen(function* () {
        yield* play.click(
          HtmlLocator.role('button', { name: 'layout' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Prop' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ prop: 'layout' });
        yield* play.expect(HtmlLocator.role('list', { name: 'Values of layout' })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Legend' })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Users' }));
        expect((yield* currentRoute).search).toMatchObject({ count: 'users' });
        yield* play.expect(HtmlLocator.role('list', { name: 'Legend' })).toBeAbsent();
      }),
    ),
  );

  it.live('its latest open the sessions they were in', () =>
    withConsole('/apps/atlas/events?event=search.run', (play) =>
      Effect.gen(function* () {
        const latest = HtmlLocator.role('list', { name: 'Latest' });
        yield* play.expect(latest).toExist();
        const links = Locator.all(play.root.container, HtmlLocator.role('link').pipe(Locator.inside(latest)));
        expect(links.length).toBeGreaterThan(3);
        for (const link of links) expect(link.attrs?.href).toMatch(/^\/apps\/atlas\/sessions\//);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('keeps its count over time when the split can’t be read, and says what couldn’t', () =>
    withConsole(
      '/apps/atlas/events?event=search.run',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role('img', { name: /^search\.run, per/ })).toExist();
          yield* play.expect(HtmlLocator.role('list', { name: 'Legend' })).toBeAbsent();
          yield* play.expect(Locator.text('Couldn’t load the properties')).toExist();
        }),
      { failing: /\/events\/search\.run\// },
    ),
  );

  it.live('one the stage doesn’t have is said, with the way back', () =>
    withConsole('/apps/atlas/events?event=never.tracked', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All events' }))
          .toHaveAttribute('href', '/apps/atlas/events');
        yield* play.expect(region('Over time')).toBeAbsent();
      }),
    ),
  );
});

describe('funnels', () => {
  it.live('a funnel converts, and its steps and span live in the URL', () =>
    withConsole('/apps/atlas/events?tab=funnels', (play) =>
      Effect.gen(function* () {
        const funnel = HtmlLocator.role('list', { name: 'Funnel' });
        yield* play.expect(funnel).toExist();
        yield* play.expect(Locator.text('Starting step').pipe(Locator.inside(funnel))).toExist();
        const steps = HtmlLocator.role('table', { name: 'Steps' });
        yield* play.expect(Locator.text('100%', { exact: true }).pipe(Locator.inside(steps))).toExist();
        // Two are the fewest a funnel has.
        yield* play.expect(HtmlLocator.role('button', { name: 'Remove step 1' })).toBeAbsent();
        yield* play.click(
          HtmlLocator.role('button', { name: '1 day' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Completed within' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ within: '1d' });
        yield* play.click(HtmlLocator.role('button', { name: 'Add step' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'item.saved' }));
        const route = yield* currentRoute;
        expect('steps' in route.search ? route.search.steps : undefined).toHaveLength(3);
        yield* play.expect(HtmlLocator.role('button', { name: 'Remove step 1' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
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
});

describe('retention', () => {
  it.live('is a cohort triangle of signed-in users under every cohort together', () =>
    withConsole('/apps/atlas/events?tab=retention', (play) =>
      Effect.gen(function* () {
        const cohorts = region('Cohorts');
        const table = HtmlLocator.role('table').pipe(Locator.inside(cohorts));
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: /Week 0/ }).pipe(Locator.inside(table)))
          .toExist();
        yield* play
          .expect(HtmlLocator.role('rowheader', { name: /^All cohorts/ }).pipe(Locator.inside(table)))
          .toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: /^Week 1 retention \d+%$/ })).toExist();
        for (const [role, name] of [
          ['group', 'Period'],
          ['combobox', 'What starts a cohort'],
          ['combobox', 'What counts as coming back'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("a view's tab leaves the other views' choices behind", () =>
    withConsole('/apps/atlas/events?tab=retention&period=day&stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.expect(view('Explore')).toHaveAttribute('href', '/apps/atlas/events?stage=pr-41');
        yield* play
          .expect(view('Funnels'))
          .toHaveAttribute('href', '/apps/atlas/events?stage=pr-41&tab=funnels');
      }),
    ),
  );

  it.live("reads its own window and leaves the console's range alone", () =>
    withConsole('/apps/atlas/events?tab=retention&range=1h', (play) =>
      Effect.gen(function* () {
        yield* play.expect(region('Cohorts')).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /^Time range/ })).toBeAbsent();
        yield* play.expect(Locator.text('Last 8 weeks')).toExist();
        yield* play.click(
          HtmlLocator.role('button', { name: 'Daily' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Period' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ period: 'day', range: '1h' });
      }),
    ),
  );

  it.live('is named by the period it was read for, until the other’s is here', () =>
    withConsole('/apps/atlas/events?tab=retention', (play) =>
      Effect.gen(function* () {
        const headed = (name: RegExp) => play.expect(HtmlLocator.role('heading', { name })).toExist();
        yield* headed(/^Week 1 retention \d+%$/);
        holdAnswers(/\/retention/);
        yield* play.click(HtmlLocator.role('button', { name: 'Daily' }));
        expect((yield* currentRoute).search).toMatchObject({ period: 'day' });
        yield* headed(/^Week 1 retention \d+%$/);
        yield* play.expect(HtmlLocator.role('columnheader', { name: /Day 1/ })).toBeAbsent();
        answerHeld();
        yield* headed(/^Day 1 retention \d+%$/);
      }),
    ),
  );
});
