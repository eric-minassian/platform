import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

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

  it.live('switching views leaves the other views’ choices behind', () =>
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

  it.live('switching retention to days moves a long range to the nearest the picker offers, and back', () =>
    withConsole('/apps/atlas/events?tab=retention&range=84d', (play) =>
      Effect.gen(function* () {
        const period = (name: string) =>
          HtmlLocator.role('button', { name }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Period' })),
          );
        yield* play.click(period('Daily'));
        expect((yield* currentRoute).search).toMatchObject({ period: 'day', range: '30d' });
        yield* play.click(period('Weekly'));
        const back = (yield* currentRoute).search;
        expect(back).toMatchObject({ range: '84d' });
        expect(back).not.toHaveProperty('period');
      }),
    ),
  );
});
