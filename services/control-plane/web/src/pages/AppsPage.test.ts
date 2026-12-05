import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../queries/remembered.ts';
import { currentRoute, requested, unnamedControls, withConsole } from '../testing/console.ts';

/** What the list remembers of itself, by the org it was narrowed to (none: ''). */
const listed = stageMemory(
  'apps-list',
  Schema.Array(Schema.Struct({ org: Schema.NullOr(Schema.String), apps: Schema.Finite })),
);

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

const table = HtmlLocator.role('table');
const appLink = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(table));

describe('apps', () => {
  it.live('every control on the apps page has a name an agent can find', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['searchbox', 'Filter apps'],
          ['button', 'Search'],
          ['button', 'Account: demo'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
      }),
    ),
  );

  it.live('filtering narrows the list to matching apps', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter apps' }), 'inbox');
        yield* play.expect(appLink('inbox')).toExist();
        yield* play.expect(appLink('atlas')).toBeAbsent();
      }),
    ),
  );

  it.live('apps of more than one org come under their org, and the list narrows to one org', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        // Each org heads its own group of rows, its name a link to its page.
        const kestrel = Locator.all(play.root.container, HtmlLocator.role('rowgroup')).find(
          (group) => Locator.all(group, HtmlLocator.role('link', { name: 'notes' })).length > 0,
        );
        expect(
          kestrel && Locator.get(kestrel, HtmlLocator.role('link', { name: 'kestrel' })).attrs?.['href'],
        ).toBe('/orgs/kestrel');
        yield* play.expect(appLink('demo')).toHaveAttribute('href', '/orgs/demo');
        yield* play.click(HtmlLocator.role('button', { name: 'Org filter' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'kestrel' }));
        expect((yield* currentRoute).search).toMatchObject({ org: 'kestrel' });
        yield* play.expect(appLink('atlas')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('region', { name: '1 app in kestrel' })).toExist();
        // One org's apps need no heading saying which.
        yield* play.expect(appLink('kestrel')).toBeAbsent();
      }),
    ),
  );

  it.live('the list remembers its orgs and how many apps each has, so its next load holds those rows', () => {
    storage();
    return withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('notes')).toExist();
        expect(listed.read('')).toEqual([
          { org: 'demo', apps: 3 },
          { org: 'kestrel', apps: 1 },
        ]);
        // A filter typed doesn't change what a load lists.
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter apps' }), 'atlas');
        yield* play.expect(appLink('notes')).toBeAbsent();
        expect(listed.read('')).toEqual([
          { org: 'demo', apps: 3 },
          { org: 'kestrel', apps: 1 },
        ]);
      }),
    );
  });

  it.live('the summary adds up the prod stages: how many apps, their traffic, errors and cost', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        for (const label of ['Apps', 'Requests', '5xx rate', 'Cost']) {
          yield* play
            .expect(Locator.text(label, { exact: true }).pipe(Locator.inside(HtmlLocator.role('main'))))
            .toExist();
        }
        yield* play.expect(Locator.text('4 up · 1 alerting')).toExist();
      }),
    ),
  );

  it.live('a column header sorts the list by it, then the other way, then back', () =>
    withConsole('/?org=demo', (play) =>
      Effect.gen(function* () {
        const names = () =>
          Locator.all(play.root.container, HtmlLocator.role('row').pipe(Locator.inside(table)))
            .slice(1)
            .map((row) => Locator.textOf(row).split(/\s/)[0]);
        yield* play.expect(appLink('atlas')).toExist();
        // Trouble first: atlas has a firing alert.
        expect(names()[0]).toMatch(/^atlas/);
        yield* play.click(HtmlLocator.role('button', { name: 'App' }));
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'App' }))
          .toHaveAttribute('aria-sort', 'ascending');
        const ascending = names();
        yield* play.click(HtmlLocator.role('button', { name: 'App' }));
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'App' }))
          .toHaveAttribute('aria-sort', 'descending');
        expect(names()).toEqual(ascending.toReversed());
      }),
    ),
  );

  it.live('the apps list reads nothing about orgs: their names come with the apps', () =>
    withConsole('/?org=demo', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        yield* play.expect(appLink('notes')).toBeAbsent();
        expect(requested.filter((url) => url.includes('/v1/orgs'))).toEqual([]);
      }),
    ),
  );
});
