import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

const lines = HtmlLocator.role('listbox', { name: 'Log lines' });

describe('logs', () => {
  it.live('search, the three modes, facets by name, and the lines', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Logs' })).toExist();
        yield* play.expect(lines).toExist();
        for (const [role, name] of [
          ['group', 'Mode'],
          ['searchbox', 'Search log lines'],
          ['checkbox', 'error'],
          ['checkbox', 'worker'],
          ['checkbox', '5xx'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        expect(unnamedControls(play.root.container)).toEqual([]);
        // Saved views and dashboards are gone.
        yield* play
          .expect(HtmlLocator.role('button', { name: /save view|saved views|add to dashboard/i }))
          .toBeAbsent();
      }),
    ),
  );

  it.live('a facet becomes a filter in the URL', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('checkbox', { name: 'error' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { levels: ['error'] } });
      }),
    ),
  );

  it.live('a picked level keeps its siblings listed, counted, so another can be added', () =>
    withConsole(`/apps/atlas/logs?f=${encodeURIComponent(JSON.stringify({ levels: ['error'] }))}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('checkbox', { name: 'error' })).toBeChecked();
        for (const level of ['warn', 'info']) {
          yield* play
            .expect(HtmlLocator.role('checkbox', { name: level }))
            .toHaveAttribute('aria-description', /^[1-9][\d.,]*[KM]? lines$/);
        }
        yield* play.click(HtmlLocator.role('checkbox', { name: 'warn' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { levels: ['error', 'warn'] } });
      }),
    ),
  );

  it.live('a facet folds to its title, and opens again', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const level = HtmlLocator.role('button', { name: 'Level' }).pipe(
          Locator.inside(HtmlLocator.role('complementary', { name: 'Filters' })),
        );
        yield* play.expect(level).toHaveAttribute('aria-expanded', 'true');
        yield* play.click(level);
        yield* play.expect(level).toHaveAttribute('aria-expanded', 'false');
        yield* play.expect(HtmlLocator.role('checkbox', { name: 'error' })).toBeAbsent();
        yield* play.expect(HtmlLocator.role('checkbox', { name: 'worker' })).toExist();
        yield* play.click(level);
        yield* play.expect(HtmlLocator.role('checkbox', { name: 'error' })).toExist();
      }),
    ),
  );

  it.live('on a narrow screen the facets open from a Filters button that counts them', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const toggle = HtmlLocator.role('button', { name: 'Filters' });
        yield* play.expect(toggle).toHaveAttribute('aria-expanded', 'false');
        yield* play.click(toggle);
        yield* play.expect(toggle).toHaveAttribute('aria-expanded', 'true');
        yield* play.click(HtmlLocator.role('checkbox', { name: 'error' }));
        yield* play.expect(HtmlLocator.role('button', { name: 'Filters, 1 applied' })).toExist();
      }),
    ),
  );

  it.live('a line opens in the split panel, and ↓ moves to the next one; Escape closes it', () =>
    withConsole('/apps/atlas/logs', (play) =>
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
        const panel = HtmlLocator.role('region', { name: 'Log line' });
        yield* play
          .expect(HtmlLocator.role('heading', { name: 'Raw' }).pipe(Locator.inside(panel)))
          .toExist();
        for (const name of ['Show context', 'Copy the line as JSON']) {
          yield* play.expect(HtmlLocator.role('button', { name }).pipe(Locator.inside(panel))).toExist();
        }
        yield* play.press('ArrowDown');
        yield* play
          .expect(HtmlLocator.role('option', { name: second }))
          .toHaveAttribute('aria-selected', 'true');
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );

  it.live("Insights takes a query of the stage's own log groups, and a link that carries one runs it", () =>
    Effect.gen(function* () {
      yield* withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          yield* play.click(
            HtmlLocator.role('button', { name: 'Insights' }).pipe(
              Locator.inside(HtmlLocator.role('group', { name: 'Mode' })),
            ),
          );
          expect((yield* currentRoute).search).toHaveProperty('insights');
          yield* play.expect(HtmlLocator.role('textbox', { name: 'Log query' })).toExist();
          yield* play.expect(HtmlLocator.role('heading', { name: 'Results' })).toBeAbsent();
        }),
      );
      yield* withConsole(
        `/apps/atlas/logs?insights=${encodeURIComponent('stats count(*) by bin(1h)')}`,
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('heading', { name: 'Results' })).toExist();
            yield* play.expect(HtmlLocator.role('table')).toExist();
          }),
      );
    }),
  );

  it.live('live: lines stream in, and Pause holds the list while new ones wait', () =>
    withConsole('/apps/atlas/logs?live=true', (play) =>
      Effect.gen(function* () {
        const state = HtmlLocator.role('status').pipe(
          Locator.inside(HtmlLocator.role('region', { name: 'Live lines' })),
        );
        yield* play.expect(state).toHaveText('Streaming new lines as they arrive');
        yield* play.expect(HtmlLocator.role('listbox', { name: 'Live log lines' })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Pause' }));
        yield* play.expect(HtmlLocator.role('button', { name: 'Resume' })).toExist();
        yield* play.expect(state).toHaveText(/^Paused · \d+ new lines? waiting$/);
      }),
    ),
  );
});
