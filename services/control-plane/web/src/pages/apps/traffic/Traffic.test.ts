import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';

const f = (filters: ReadonlyArray<{ readonly dim: string; readonly value: string }>) =>
  encodeURIComponent(JSON.stringify(filters));

const region = (name: string) => HtmlLocator.role('region', { name });
const within = (name: string) => Locator.inside(region(name));

describe('traffic', () => {
  it.live('the figures chart themselves, and the pages, sources, countries and devices are listed', () =>
    withConsole('/apps/atlas/traffic', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Traffic', level: 1 })).toExist();
        yield* play.expect(Locator.text('online')).toExist();
        for (const label of ['Visitors', 'Page views', 'Bounce rate', 'Sessions', 'Time per session'])
          yield* play.expect(HtmlLocator.role('tab', { name: new RegExp(`^${label}`) })).toExist();
        const pages = HtmlLocator.role('table', { name: 'Pages' });
        yield* play
          .expect(HtmlLocator.role('button', { name: '/sources' }).pipe(Locator.inside(pages)))
          .toExist();
        for (const name of ['Channels', 'Countries', 'Devices'])
          yield* play.expect(HtmlLocator.role('list', { name: `${name} by visitors` })).toExist();
        yield* play.click(HtmlLocator.role('tab', { name: /^Bounce rate/ }));
        expect((yield* currentRoute).search).toMatchObject({ chart: 'bounce' });
        yield* play
          .expect(HtmlLocator.role('tab', { name: /^Bounce rate/ }))
          .toHaveAttribute('aria-selected', 'true');
        // One stop for Tab in all of them: the one that's picked, which the arrows move from.
        const figures = Locator.all(
          play.root.container,
          HtmlLocator.role('tab').pipe(Locator.inside(HtmlLocator.role('tablist', { name: /by figure$/ }))),
        );
        expect(figures.map((figure) => figure.attrs?.['tabindex'])).toEqual(['-1', '-1', '0', '-1', '-1']);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a row narrows the page by it; a press again takes it off, and so does its chip', () =>
    withConsole('/apps/atlas/traffic', (play) =>
      Effect.gen(function* () {
        const germany = HtmlLocator.role('button', { name: /^Germany/ }).pipe(
          Locator.inside(HtmlLocator.role('list', { name: 'Countries by visitors' })),
        );
        yield* play.click(germany);
        expect((yield* currentRoute).search).toMatchObject({ f: [{ dim: 'country', value: 'DE' }] });
        yield* play.expect(germany).toHaveAttribute('aria-pressed', 'true');
        yield* play.click(germany);
        expect((yield* currentRoute).search).not.toHaveProperty('f');
        yield* play.click(germany);
        yield* play.click(
          HtmlLocator.role('button', { name: '/search' }).pipe(
            Locator.inside(HtmlLocator.role('table', { name: 'Pages' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({
          f: [{ dim: 'country' }, { dim: 'page', value: '/search' }],
        });
        yield* play.click(HtmlLocator.role('button', { name: 'Remove Country Germany' }));
        expect((yield* currentRoute).search).toMatchObject({ f: [{ dim: 'page', value: '/search' }] });
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        expect((yield* currentRoute).search).not.toHaveProperty('f');
      }),
    ),
  );

  it.live('a list is of what its heading picks, kept in the address', () =>
    withConsole('/apps/atlas/traffic', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: /^Channels/ }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Referrers' }));
        yield* play.click(HtmlLocator.role('button', { name: /^Pages/ }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Entry pages' }));
        expect((yield* currentRoute).search).toMatchObject({ sources: 'referrer', pages: 'entry' });
        yield* play.expect(HtmlLocator.role('list', { name: 'Referrers by visitors' })).toExist();
        yield* play.expect(HtmlLocator.role('table', { name: 'Entry pages' })).toExist();
      }),
    ),
  );

  it.live("a page's errors open their issue, and its vitals its speed", () =>
    withConsole('/apps/atlas/traffic', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('link', { name: /TypeError/ }).pipe(within('Pages')))
          .toHaveAttribute('href', /\/apps\/atlas\/issues\//);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Speed of /sources' }))
          .toHaveAttribute('href', /tab=speed&page=%2Fsources/);
      }),
    ),
  );

  it.live('a stage without analytics says how to turn it on', () =>
    withConsole('/apps/inbox/traffic', (play) =>
      play.expect(Locator.text('inbox has no analytics on prod')).toExist(),
    ),
  );

  it.live('figures that couldn’t be read say so once, with Retry', () =>
    withConsole(
      '/apps/atlas/traffic',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          const alerts = Locator.all(
            play.root.container,
            HtmlLocator.role('alert').pipe(Locator.inside(HtmlLocator.role('main'))),
          );
          expect(alerts).toHaveLength(1);
          yield* play.expect(HtmlLocator.role('list', { name: 'Countries by visitors' })).toExist();
        }),
      { failing: /\/analytics\?/ },
    ),
  );
});

describe('speed', () => {
  it.live('the picked vital ranks the pages, the worst first, and each opens its own', () =>
    withConsole('/apps/atlas/traffic?tab=speed', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Speed' }))
          .toHaveAttribute('aria-current', 'page');
        for (const vital of ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'])
          yield* play.expect(HtmlLocator.role('tab', { name: new RegExp(`^${vital}`) })).toExist();
        const table = HtmlLocator.role('table', { name: 'Pages' });
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'LCP ratings' }).pipe(Locator.inside(table)))
          .toExist();
        yield* play.click(HtmlLocator.role('tab', { name: /^INP/ }));
        expect((yield* currentRoute).search).toMatchObject({ vital: 'inp' });
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'INP ratings' }).pipe(Locator.inside(table)))
          .toExist();
        const links = Locator.all(
          play.root.container,
          HtmlLocator.role('link', { name: /^\// }).pipe(Locator.inside(table)),
        );
        expect(HtmlLocator.nameOf(play.root.container, links[0]!)).toBe('/sources');
        yield* play
          .expect(HtmlLocator.role('link', { name: '/sources' }).pipe(Locator.inside(table)))
          .toHaveAttribute('href', /vital=inp&page=%2Fsources/);
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a filter Speed isn’t measured by stays, drawn as doing nothing here', () =>
    withConsole(
      `/apps/atlas/traffic?tab=speed&f=${f([
        { dim: 'country', value: 'DE' },
        { dim: 'channel', value: 'search' },
      ])}`,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text(', Speed isn’t measured by channel')).toExist();
          yield* play.expect(Locator.text('worst LCP first · Germany')).toExist();
          yield* play.click(HtmlLocator.role('button', { name: 'Remove Channel Search' }));
          expect((yield* currentRoute).search).toMatchObject({ f: [{ dim: 'country', value: 'DE' }] });
        }),
    ),
  );

  it.live('vitals that couldn’t be read say so once, with Retry, and the figures why they’re missing', () =>
    withConsole(
      '/apps/atlas/traffic?tab=speed',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          const main = HtmlLocator.role('main');
          expect(
            Locator.all(play.root.container, HtmlLocator.role('alert').pipe(Locator.inside(main))),
          ).toHaveLength(1);
          expect(
            Locator.all(
              play.root.container,
              HtmlLocator.role('button', { name: 'Retry' }).pipe(Locator.inside(main)),
            ),
          ).toHaveLength(1);
        }),
      { failing: /\/vitals\?/ },
    ),
  );
});

describe("a page's speed", () => {
  const at = '/apps/atlas/traffic?tab=speed&page=/sources';

  it.live('its vitals, how its loads spread, the elements behind the poor ones and its slowest visits', () =>
    withConsole(at, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: '/sources', level: 1 })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Loads by LCP' })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Elements behind poor LCP' })).toExist();
        const slowest = HtmlLocator.role('list', { name: 'Slowest visits' });
        yield* play.expect(slowest).toExist();
        yield* play.click(HtmlLocator.role('tab', { name: /^TTFB/ }));
        expect((yield* currentRoute).search).toMatchObject({ vital: 'ttfb' });
        yield* play.expect(HtmlLocator.role('list', { name: 'Loads by TTFB' })).toExist();
        for (const visit of Locator.all(
          play.root.container,
          HtmlLocator.role('link').pipe(Locator.inside(slowest)),
        ))
          expect(visit.attrs?.href).toMatch(/^\/apps\/atlas\/sessions\/[^?]+\?.*at=/);
      }),
    ),
  );

  it.live('a page nobody loaded isn’t found, with the way to those that are', () =>
    withConsole('/apps/atlas/traffic?tab=speed&page=/nowhere', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('/nowhere')).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All pages' }))
          .toHaveAttribute('href', /traffic\?tab=speed$/);
      }),
    ),
  );
});
