import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('analytics', () => {
  it.live('five figures against the previous period, a chart, the live count and the breakdowns', () =>
    withConsole('/apps/atlas/analytics', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Traffic', level: 1 })).toExist();
        yield* play.expect(Locator.text(' online')).toHaveText(/^[\d.,]+K? visitors? online$/);
        for (const label of ['Visitors', 'Page views', 'Sessions', 'Bounce rate', 'Time per session'])
          yield* play.expect(Locator.text(label)).toExist();
        for (const card of ['Pages', 'Sources', 'Countries', 'Devices', 'Browsers and OS'])
          yield* play.expect(HtmlLocator.role('region', { name: card })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Page by views' })).toExist();
        // Devices, a few values, split one bar: each a share, and a filter.
        const devices = HtmlLocator.role('list', { name: 'Device by visitors' });
        yield* play
          .expect(HtmlLocator.role('button', { name: /^Desktop: \d+%/ }).pipe(Locator.inside(devices)))
          .toExist();
        for (const name of ['Chart', 'Pages', 'Sources', 'Browsers and OS'])
          yield* play.expect(HtmlLocator.role('group', { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live(
    'clicking a row filters the whole page, read from logs; again takes it off, and the chip does too',
    () =>
      withConsole('/apps/atlas/analytics', (play) =>
        Effect.gen(function* () {
          const countries = HtmlLocator.role('list', { name: 'Country by visitors' });
          const rows = Locator.all(
            play.root.container,
            HtmlLocator.role('button').pipe(Locator.inside(countries)),
          );
          // A row is named by its value, then its counts, which the filter changes.
          const country = /^\D+/.exec(HtmlLocator.nameOf(play.root.container, rows[0]!))![0];
          const row = HtmlLocator.role('button', { name: new RegExp(`^${country}\\d`) }).pipe(
            Locator.inside(countries),
          );
          yield* play.click(row);
          expect((yield* currentRoute).search).toMatchObject({ f: [{ dim: 'country' }] });
          yield* play.expect(Locator.text('Read from logs')).toExist();
          yield* play.expect(row).toHaveAttribute('aria-pressed', 'true');
          // Clicking the filtered row again takes its filter off.
          yield* play.click(row);
          expect((yield* currentRoute).search).not.toHaveProperty('f');
          yield* play.click(row);
          const filters = HtmlLocator.role('list', { name: 'Filters' });
          yield* play.click(
            HtmlLocator.role('button', { name: /^Remove filter Country / }).pipe(Locator.inside(filters)),
          );
          expect((yield* currentRoute).search).not.toHaveProperty('f');
        }),
      ),
  );

  it.live('the chart and each card keep their choice in the URL', () =>
    withConsole('/apps/atlas/analytics', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('list', { name: 'Page by views' })).toExist();
        yield* play.click(
          HtmlLocator.role('button', { name: 'Page views' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Chart' })),
          ),
        );
        yield* play.click(
          HtmlLocator.role('button', { name: 'UTM' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Sources' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ chart: 'views', sources: 'utm_source' });
        yield* play.click(HtmlLocator.role('combobox', { name: 'UTM tag' }));
        yield* play.click(HtmlLocator.role('option', { name: 'Campaign' }));
        expect((yield* currentRoute).search).toMatchObject({ sources: 'utm_campaign' });
      }),
    ),
  );

  it.live('a stage without analytics says how to turn it on', () =>
    withConsole('/apps/inbox/analytics', (play) =>
      play.expect(Locator.text('inbox has no analytics on prod')).toExist(),
    ),
  );

  it.live('the Overview’s visitors and Core Web Vitals’ p75 link to their pages', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Visitors' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/analytics/);
        for (const vital of ['LCP p75', 'INP p75', 'CLS p75'])
          yield* play
            .expect(HtmlLocator.role('link', { name: vital }))
            .toHaveAttribute('href', /^\/apps\/atlas\/vitals/);
      }),
    ),
  );
});
