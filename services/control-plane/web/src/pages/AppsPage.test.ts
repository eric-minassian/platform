import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { stageMemory } from '../queries/remembered.ts';
import {
  confirmButton,
  currentRoute,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../testing/console.ts';
import { forgetsLocal, keepsLocal } from '../testing/storage.ts';

/** What the list remembers of itself, by the org whose apps it lists (every org's: ':all'). */
const listed = stageMemory(
  'apps-list',
  Schema.Array(Schema.Struct({ org: Schema.String, apps: Schema.Finite })),
);

afterEach(forgetsLocal);

const main = HtmlLocator.role('main');
const appLink = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(main));
const search = HtmlLocator.role('searchbox', { name: 'Filter apps' });

/** Each app's card or row, as its text. */
const listing = (root: Parameters<typeof Locator.all>[0], role: 'listitem' | 'row') =>
  Locator.all(root, HtmlLocator.role(role).pipe(Locator.inside(main))).map((item) => Locator.textOf(item));

describe('apps', () => {
  it.live('every control on the page has a name, and every link somewhere to go', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['searchbox', 'Filter apps'],
          ['button', 'Sort by: Last deployed'],
          ['button', 'New app'],
          ['button', 'More for atlas'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
      }),
    ),
  );

  it.live('a card says what is live, its day, what needs attention and what it cost', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(Locator.text('Rank exact title matches first').pipe(Locator.inside(main)))
          .toExist();
        const cards = listing(play.root.container, 'listitem');
        const card = (name: string) => cards.find((text) => text.slice(1).startsWith(name));
        expect(card('atlas')).toMatch(/atlas\.example\.com.*issues.*requests · 24h.*Deployed .* in [A-Z]/s);
        // One that is up says nothing about its health.
        expect(card('inbox')).not.toMatch(/issue|Down|Up/);
        // One never deployed has no figures to show, and leads to its first deployment.
        expect(card('moodboard')).toMatch(/No requests yet.*No deployments yet.*Created .*Deploy/s);
        yield* play.expect(appLink('moodboard')).toHaveAttribute('href', /^\/apps\/moodboard\/deployments/);
        // Prod asks who comes in on notes; atlas protects only its previews.
        expect(card('notes')).toContain('prod is protected');
        expect(card('atlas')).not.toContain('prod is protected');
      }),
    ),
  );

  it.live('searching narrows the list by name, description, repository or domain', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.type(search, 'go.example');
        yield* play.expect(appLink('shortlinks')).toExist();
        yield* play.expect(appLink('atlas')).toBeAbsent();
        expect((yield* currentRoute).search).toMatchObject({ q: 'go.example' });
        yield* play.type(search, 'nothing like it');
        yield* play.expect(Locator.text('No apps match “nothing like it”')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
        yield* play.expect(appLink('atlas')).toExist();
        expect((yield* currentRoute).search).not.toHaveProperty('q');
      }),
    ),
  );

  it.live('apps come under their orgs, each a link to its page, and an address narrows them to one', () =>
    withConsole('/?org=kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('notes')).toExist();
        yield* play.expect(appLink('kestrel')).toHaveAttribute('href', '/orgs/kestrel');
        yield* play.expect(appLink('atlas')).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Remove Org kestrel' }));
        yield* play.expect(appLink('atlas')).toExist();
        yield* play.expect(appLink('demo')).toHaveAttribute('href', '/orgs/demo');
        expect((yield* currentRoute).search).not.toHaveProperty('org');
      }),
    ),
  );

  it.live(
    'the list remembers its orgs and how many apps each has, so its next load holds their places',
    () => {
      keepsLocal();
      return withConsole('/', (play) =>
        Effect.gen(function* () {
          const every = [
            { org: 'demo', apps: 3 },
            { org: 'design-lab', apps: 1 },
            { org: 'kestrel', apps: 1 },
          ];
          yield* play.expect(appLink('notes')).toExist();
          expect(listed.read(':all')).toEqual(every);
          // A filter typed doesn't change what a load lists.
          yield* play.type(search, 'atlas');
          yield* play.expect(appLink('notes')).toBeAbsent();
          expect(listed.read(':all')).toEqual(every);
        }),
      );
    },
  );

  it.live('narrowed to an org, it remembers that org’s apps alone', () => {
    keepsLocal();
    return withConsole('/?org=kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('notes')).toExist();
        expect(listed.read('kestrel')).toEqual([{ org: 'kestrel', apps: 1 }]);
        expect(listed.read(':all')).toBeNull();
      }),
    );
  });

  it.live('they sort by what deployed last, by name, or by cost', () =>
    withConsole('/?org=demo&view=list', (play) =>
      Effect.gen(function* () {
        const names = () =>
          listing(play.root.container, 'row').flatMap(
            (text) => /^[AIS](atlas|inbox|shortlinks)/.exec(text)?.[1] ?? [],
          );
        const sortBy = (now: string, next: string) =>
          play
            .click(HtmlLocator.role('button', { name: `Sort by: ${now}` }))
            .pipe(Effect.andThen(play.click(HtmlLocator.role('menuitem', { name: next }))));
        yield* play.expect(appLink('atlas')).toExist();
        expect(names()).toEqual(['atlas', 'inbox', 'shortlinks']);
        yield* sortBy('Last deployed', 'Cost');
        yield* play.expect(HtmlLocator.role('button', { name: 'Sort by: Cost' })).toExist();
        expect((yield* currentRoute).search).toMatchObject({ sort: 'cost' });
        expect(names()).toEqual(['atlas', 'inbox', 'shortlinks']);
      }),
    ),
  );

  it.live('cards or a list is a choice this browser keeps', () => {
    keepsLocal();
    return withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        yield* play.expect(HtmlLocator.role('table')).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'List' }));
        yield* play.expect(HtmlLocator.role('columnheader', { name: 'Live deployment' })).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'List' }))
          .toHaveAttribute('aria-pressed', 'true');
        expect(stageMemory('apps-look', Schema.Unknown).read('')).toBe('list');
      }),
    );
  });

  it.live('the orgs are read once, to be counted in the card: their names come with the apps', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(appLink('atlas')).toExist();
        yield* play.expect(Locator.text('5 apps · 3 orgs')).toExist();
        expect(requested.filter((url) => url.includes('/v1/orgs'))).toHaveLength(1);
      }),
    ),
  );

  it.live('an address can ask for a new app: the two commands that make one, to copy', () =>
    withConsole('/?new=true', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('plat init my-app')).toExist();
        yield* play.expect(Locator.text('plat apps create my-app --repo')).toExist();
      }),
    ),
  );

  it.live('an app is deleted from its menu once its name is typed, and leaves the list', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'More for moodboard' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete app' }));
        yield* play.expect(confirmButton('Delete moodboard')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(
          HtmlLocator.role('textbox').pipe(Locator.inside(HtmlLocator.role('alertdialog'))),
          'moodboard',
        );
        yield* play.click(confirmButton('Delete moodboard'));
        yield* play.expect(appLink('moodboard')).toBeAbsent();
        yield* play.expect(appLink('atlas')).toExist();
      }),
    ),
  );

  it.live('a list that can’t be read says so in its place, with the toolbar still there', () =>
    withConsole(
      '/',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the apps')).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'New app' })).toExist();
        }),
      { failing: /\/v1\/apps$/ },
    ),
  );
});
