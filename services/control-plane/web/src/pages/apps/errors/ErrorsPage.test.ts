import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, requested, unnamedControls, withConsole } from '../../../testing/console.ts';

const source = HtmlLocator.role('group', { name: 'Source' });
const status = HtmlLocator.role('group', { name: 'Status' });
const detail = HtmlLocator.role('region', { name: 'TypeError' });
const table = HtmlLocator.role('table', { name: 'Error groups' });
const inRange = HtmlLocator.role('region', { name: 'Errors in this range' });
/** The list's rows, less its header. */
const groupRows = (root: Parameters<typeof Locator.all>[0]) =>
  Locator.all(root, HtmlLocator.role('row').pipe(Locator.inside(table))).slice(1);
/** A count of events in a text, as the list, the panel and a group's own panel say it. */
const events = (text: string) => /(\d+) events?/.exec(text)?.[1];
/** The API reads of every group's events, and of one group's. */
const countReads = () => requested.filter((url) => /\/errors\/occurrences\?/.test(url));
const groupReads = () => requested.filter((url) => /\/errors\/[^/?]+\/occurrences/.test(url));

describe('errors', () => {
  it.live('a source filter, and a browser error shows its page, browser and session', () =>
    withConsole('/apps/atlas/errors', (play) =>
      Effect.gen(function* () {
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Browser' }).pipe(Locator.inside(source)));
        expect((yield* currentRoute).search).toMatchObject({ source: 'browser' });
        // Nothing opens by itself: the panel charts the listed groups until one is picked.
        yield* play.expect(inRange).toExist();
        yield* play.expect(detail).toBeAbsent();
        const rows = groupRows(play.root.container);
        expect(rows.length).toBeGreaterThan(0);
        yield* play.keydown(
          HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) }),
          'Enter',
        );
        yield* play.expect(detail).toExist();
        yield* play.expect(inRange).toBeAbsent();
        yield* play.expect(Locator.text('Page').pipe(Locator.inside(detail))).toExist();
        expect(Locator.textOf(Locator.get(play.root.container, detail))).toMatch(
          /Chrome|Safari|Firefox|Edge/,
        );
        yield* play
          .expect(HtmlLocator.role('link', { name: 'View session' }).pipe(Locator.inside(detail)))
          .toHaveAttribute('href', /^\/apps\/atlas\/sessions\/[^/?]+\?/);
        yield* play.click(HtmlLocator.role('button', { name: 'Server' }).pipe(Locator.inside(source)));
        expect((yield* currentRoute).search).toMatchObject({ source: 'server' });
        yield* play
          .expect(HtmlLocator.role('region', { name: /Error/ }).pipe(Locator.and(Locator.text('Browser'))))
          .toBeAbsent();
      }),
    ),
  );

  it.live(
    "the list counts each error's events in the range, and the panel beside it agrees, in its order",
    () =>
      withConsole('/apps/atlas/errors?status=all', (play) =>
        Effect.gen(function* () {
          const ranked = HtmlLocator.role('list', { name: 'Errors in this range' });
          yield* play.expect(ranked).toExist();
          const said = Locator.all(
            play.root.container,
            HtmlLocator.role('button').pipe(Locator.inside(ranked)),
          ).map((n) => Locator.textOf(n));
          const rows = groupRows(play.root.container).map((n) => Locator.textOf(n));
          // The panel lists the rows with events in the range, in the list's order, with the rows' counts.
          const counted = rows.filter((row) => (events(row) ?? '0') !== '0');
          expect(said.length).toBeGreaterThan(1);
          expect(said.length).toBe(counted.length);
          said.forEach((entry, i) => {
            expect(events(entry)).toBeDefined();
            expect(events(counted[i]!)).toBe(events(entry));
            // Same group: the entry's name and message open its row.
            expect(counted[i]!.startsWith(entry.replace(/\s*\d+ events?$/, '').trim())).toBe(true);
          });
        }),
      ),
  );

  it.live("one read counts every group's events, whatever the filters show, as each group's own does", () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('list', { name: 'Errors in this range' })).toExist();
        expect(countReads()).toHaveLength(1);
        expect(groupReads()).toEqual([]);
        const rows = groupRows(play.root.container);
        expect(rows.length).toBeGreaterThan(1);
        for (const node of rows) {
          const name = HtmlLocator.nameOf(play.root.container, node);
          const said = events(Locator.textOf(node));
          expect(said).toBeDefined();
          yield* play.keydown(HtmlLocator.role('row', { name }), 'Enter');
          // The group's own panel reads its own, for the deployments they hit: the same events.
          const own = HtmlLocator.role('heading', { name: /^Occurrences/ });
          yield* play.expect(own).toHaveText(/\d+ events? in this range/);
          expect(events(Locator.textOf(Locator.get(play.root.container, own)))).toBe(said);
        }
        expect(groupReads()).toHaveLength(rows.length);
        yield* play.press('Escape');
        yield* play.click(HtmlLocator.role('button', { name: 'Open' }).pipe(Locator.inside(status)));
        expect((yield* currentRoute).search).not.toHaveProperty('status');
        yield* play.expect(HtmlLocator.role('list', { name: 'Errors in this range' })).toExist();
        expect(countReads()).toHaveLength(1);
      }),
    ),
  );

  it.live('a list with nothing to count reads no counts', () =>
    withConsole('/apps/atlas/errors?status=ignored', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No ignored errors')).toExist();
        yield* play.expect(Locator.text('No errors in this range')).toExist();
        expect(countReads()).toEqual([]);
      }),
    ),
  );

  it.live('a group picked from the list opens in the split panel, its fingerprint in the URL', () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inRange).toExist();
        const rows = groupRows(play.root.container);
        expect(rows.length).toBeGreaterThan(1);
        // By the name's start: its "40s ago" can turn over between reading it and the next step.
        const stable = HtmlLocator.nameOf(play.root.container, rows[1]!).split(' · ')[0]!;
        const second = HtmlLocator.role('row', {
          name: new RegExp(`^${stable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
        });
        yield* play.keydown(second, 'Enter');
        expect((yield* currentRoute).search).toHaveProperty('fp');
        yield* play.expect(second).toHaveAttribute('aria-selected', 'true');
        for (const name of ['Resolve', 'Ignore', 'View logs']) {
          yield* play.expect(HtmlLocator.role(name === 'View logs' ? 'link' : 'button', { name })).toExist();
        }
        yield* play.press('Escape');
        yield* play.expect(HtmlLocator.role('button', { name: 'Resolve' })).toBeAbsent();
        expect((yield* currentRoute).search).not.toHaveProperty('fp');
        yield* play.expect(inRange).toExist();
      }),
    ),
  );

  it.live("a group's name is its own link, keeping the filters, and a click on it picks it in place", () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inRange).toExist();
        const row = groupRows(play.root.container)[0]!;
        const link = Locator.get(row, HtmlLocator.role('link'));
        const href = new URL(link.attrs?.['href'] ?? '', 'https://console.test');
        expect(href.pathname).toBe('/apps/atlas/errors');
        expect(href.searchParams.get('status')).toBe('all');
        expect(href.searchParams.get('fp')).not.toBeNull();
        // By its href as well as its name: two groups can share a name (the demo's browser and
        // server `TypeError`s), and which of them is first moves with the demo's clock.
        yield* play.click(
          HtmlLocator.role('link', { name: Locator.textOf(link) }).pipe(
            Locator.and(Locator.attr('href', link.attrs?.['href'] ?? '')),
            Locator.inside(table),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({
          status: 'all',
          fp: href.searchParams.get('fp'),
        });
      }),
    ),
  );

  it.live("errors that couldn't be read say so once, and the panel beside the list draws no rows", () =>
    withConsole(
      '/apps/atlas/errors',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the errors")).toExist();
          expect(Locator.all(play.root.container, HtmlLocator.role('alert'))).toHaveLength(1);
          yield* play.expect(HtmlLocator.role('list', { name: 'Errors in this range' })).toBeAbsent();
          yield* play.expect(Locator.text('No errors')).toBeAbsent();
        }),
      { failing: /\/apps\/atlas\/errors\?/ },
    ),
  );

  it.live('opening a group is a step Back undoes: Back closes its panel, not the page', () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inRange).toExist();
        const rows = groupRows(play.root.container);
        expect(rows.length).toBeGreaterThan(1);
        const row = (i: number) =>
          HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[i]!) });
        yield* play.keydown(row(0), 'Enter');
        yield* play.expect(row(0)).toHaveAttribute('aria-selected', 'true');
        // Another group in the open panel replaces its entry: one Back still closes it.
        yield* play.keydown(row(1), 'Enter');
        yield* play.expect(row(1)).toHaveAttribute('aria-selected', 'true');
        yield* Effect.flatMap(Router.Router, (router) => router.back);
        yield* play.expect(inRange).toExist();
        const route = yield* currentRoute;
        expect(route._tag).toBe('Errors');
        expect(route.search).not.toHaveProperty('fp');
        expect(route.search).toMatchObject({ status: 'all' });
      }),
    ),
  );

  it.live("closing a panel that pushed goes back, so the next Back doesn't land on the same list", () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inRange).toExist();
        const rows = groupRows(play.root.container);
        const picked = HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) });
        // By its name and message, not the "37s ago" its accessible name ends with.
        const named = Locator.textOf(
          Locator.get(play.root.container, Locator.className('error-summary').pipe(Locator.inside(picked))),
        );
        const row = HtmlLocator.role('row', {
          name: new RegExp(named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        });
        yield* play.keydown(row, 'Enter');
        yield* play.expect(row).toHaveAttribute('aria-selected', 'true');
        yield* play.press('Escape');
        yield* play.expect(row).toHaveAttribute('aria-selected', 'false');
        expect((yield* currentRoute).search).not.toHaveProperty('fp');
        // The entry the open pushed is still ahead: the close stepped back to the list's own.
        yield* Effect.flatMap(Router.Router, (router) => router.forward);
        yield* play.expect(row).toHaveAttribute('aria-selected', 'true');
        expect((yield* currentRoute).search).toHaveProperty('fp');
      }),
    ),
  );

  it.live('an ignored group can be undone from its toast', () =>
    withConsole('/apps/atlas/errors', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inRange).toExist();
        const rows = groupRows(play.root.container);
        expect(rows.length).toBeGreaterThan(0);
        const picked = HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) });
        const name = Locator.textOf(
          Locator.get(play.root.container, Locator.className('mono').pipe(Locator.inside(picked))),
        );
        // By its name, which the open list's groups don't share: its counts are read again as it returns.
        const first = HtmlLocator.role('row', { name: new RegExp(`^${name}`) });
        yield* play.keydown(first, 'Enter');
        expect((yield* currentRoute).search).toHaveProperty('fp');
        yield* play.click(HtmlLocator.role('button', { name: 'Ignore' }));
        yield* play.expect(Locator.text(`Ignored ${name}`)).toExist();
        // Ignored, it leaves the open list, and the panel goes back to the range.
        yield* play.expect(first).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Undo' }));
        yield* play.expect(Locator.text(`Reopened ${name}`)).toExist();
        yield* play.expect(first).toExist();
      }),
    ),
  );
});
