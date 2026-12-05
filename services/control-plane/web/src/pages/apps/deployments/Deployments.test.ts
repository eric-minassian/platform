import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../../../queries/remembered.ts';
import { confirmButton, currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

/** What a finished deployment's page remembers of its log, by its id. */
const logs = stageMemory(
  'deployment-log',
  Schema.Struct({
    events: Schema.Finite,
    lines: Schema.Array(Schema.Struct({ msg: Schema.String, resource: Schema.optional(Schema.String) })),
  }),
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

const list = HtmlLocator.role('list', { name: 'Deployments to prod' });
const rows = HtmlLocator.role('listitem').pipe(Locator.inside(list));

/** The demo's deployments, which a test may add to (a busier stage than the demo has). */
const demoData = (await import(
  /* @vite-ignore */ resolve(import.meta.dirname, '../../../../../src/demo/data.ts')
)) as {
  STAGE_DEPLOYMENTS: Record<string, ReadonlyArray<{ at: number; commit: string; message: string }>>;
};

/** Atlas's prod with three deployments older than its five, while `effect` runs. */
const busyProd = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const was = demoData.STAGE_DEPLOYMENTS['atlas/prod']!;
      const oldest = was.at(-1)!.at;
      demoData.STAGE_DEPLOYMENTS['atlas/prod'] = [
        ...was,
        ...[1, 2, 3].map((n) => ({
          at: oldest - n * 86_400_000,
          commit: String(n).repeat(10),
          message: `Older change ${n}`,
        })),
      ];
      return was;
    }),
    () => effect,
    (was) =>
      Effect.sync(() => {
        demoData.STAGE_DEPLOYMENTS['atlas/prod'] = was;
      }),
  );

/** The prod list's places, in order, by their words. */
const placesOf = (root: Parameters<typeof Locator.all>[0]) =>
  Locator.all(root, rows).map((row) => Locator.textOf(row));

describe('deployments', () => {
  it.live('every control on the deployments page has a name', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const name of [
          'Actions for 8c9jqmph',
          'Actions for tasgq7dp',
          'Actions for prod',
          'Actions for pr-41',
        ]) {
          yield* play.expect(HtmlLocator.role('button', { name })).toExist();
        }
      }),
    ),
  );

  it.live('each stage heads its deployments, and the search and stage filter narrow them', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Deployments to pr-41' })).toExist();
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter deployments' }), 'feed url');
        const shown = Locator.all(play.root.container, rows);
        expect(shown.map((row) => Locator.textOf(row))).toEqual([expect.stringContaining('8c9jqmph')]);
        yield* play.expect(Locator.text('1 deployment', { exact: true })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Stage filter' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^pr-41/ }));
        yield* play.expect(list).toBeAbsent();
        yield* play.expect(HtmlLocator.role('link', { name: 'prod' })).toBeAbsent();
        yield* play.expect(Locator.text('No deployment matches.')).toExist();
      }),
    ),
  );

  it.live('the live deployment is marked, and only older ones offer a rollback', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const all = Locator.all(play.root.container, rows);
        expect(Locator.textOf(all[0]!)).toContain('Current');
        expect(all.filter((row) => Locator.textOf(row).includes('Current'))).toHaveLength(1);
        const liveMenu = HtmlLocator.role('button', { name: 'Actions for tasgq7dp' });
        yield* play.click(liveMenu);
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Inspect deployment' })).toExist();
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Roll back to this' })).toBeAbsent();
        yield* play.click(liveMenu);
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for 8c9jqmph' }));
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Roll back to this' })).toExist();
      }),
    ),
  );

  it.live('rolling back asks first, sends the rollback only once confirmed, and says why it failed', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for 8c9jqmph' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Roll back to this' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Roll prod back to 8c9jqmph?' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)))
          .toExist();
        yield* play.expect(Locator.text("The demo API doesn't roll back stages.")).toBeAbsent();
        // An agent finds the confirm marked, so it stops for a person.
        yield* play.click(confirmButton('Roll back to 8c9jqmph'));
        // The demo API refuses changes: the dialog stays, saying why.
        yield* play
          .expect(Locator.text("The demo API doesn't roll back stages.").pipe(Locator.inside(dialog)))
          .toExist();
      }),
    ),
  );

  it.live("destroying a preview waits in its stage's menu, and asks first, naming the preview", () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        // Prod is never destroyed here.
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for prod' }));
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'View logs' })).toExist();
        yield* play.expect(HtmlLocator.role('menuitem', { name: /^Destroy/ })).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for prod' }));
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for pr-41' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Destroy pr-41…' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Destroy pr-41?' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(
            Locator.text('Removes the preview at atlas--pr-41.example.com').pipe(Locator.inside(dialog)),
          )
          .toExist();
        yield* play.expect(confirmButton('Destroy pr-41')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(Locator.text("The demo API doesn't destroy stages.")).toBeAbsent();
      }),
    ),
  );

  it.live('a deployment opens in the split panel with its events and manifest, and Escape closes it', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        // The id is the deployment's page, for a new tab; a plain click opens it beside the list.
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/deployments\/d01m7spq8r0s6q5t55a8c9jqmph(\?|$)/);
        yield* play.click(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }));
        const panel = HtmlLocator.role('region', { name: 'Deployment' });
        yield* play
          .expect(HtmlLocator.role('heading', { name: 'Event log' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open page' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );

  it.live('opening a deployment is a step Back undoes: Back closes the inspector, not the page', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const panel = HtmlLocator.role('region', { name: 'Deployment' });
        yield* play.click(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }));
        yield* play.expect(panel).toExist();
        // Another deployment in the open inspector replaces its entry: one Back still closes it.
        yield* play.click(HtmlLocator.role('link', { name: 'Open ajs2a4me' }));
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open ajs2a4me' }))
          .toHaveAttribute('aria-expanded', 'true');
        yield* Effect.flatMap(Router.Router, (router) => router.back);
        yield* play.expect(panel).toBeAbsent();
        const route = yield* currentRoute;
        expect(route._tag).toBe('Deployments');
        expect(route.search).not.toHaveProperty('deployment');
      }),
    ),
  );

  it.live('closing the inspector it opened goes back: Back never lands on the page as it is', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const panel = HtmlLocator.role('region', { name: 'Deployment' });
        yield* play.click(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }));
        yield* play.expect(panel).toExist();
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
        // The entry it pushed is still ahead: Forward opens it again.
        yield* Effect.flatMap(Router.Router, (router) => router.forward);
        yield* play.expect(panel).toExist();
        expect((yield* currentRoute).search).toHaveProperty('deployment');
      }),
    ),
  );

  it.live('an older deployment open in a busy stage keeps the last of its places, under Show more', () =>
    busyProd(
      Effect.gen(function* () {
        let id = '';
        yield* withConsole('/apps/atlas/deployments', (play) =>
          Effect.gen(function* () {
            yield* play.expect(list).toExist();
            // Five places: the newest four and how many more.
            expect(placesOf(play.root.container)).toEqual([
              expect.stringContaining('Rank exact title matches first'),
              expect.anything(),
              expect.anything(),
              expect.anything(),
              expect.stringContaining('Show 4 more'),
            ]);
            yield* play.click(HtmlLocator.role('button', { name: /^Show 4 more/ }));
            yield* play.click(Locator.text('Older change 1').pipe(Locator.inside(list)));
            const route = yield* currentRoute;
            id = route._tag === 'Deployments' ? (route.search.deployment ?? '') : '';
            // Folded back, the open one keeps a place: the last, under Show more.
            yield* play.click(HtmlLocator.role('button', { name: /^Show fewer/ }));
            expect(placesOf(play.root.container)).toEqual([
              expect.stringContaining('Rank exact title matches first'),
              expect.stringContaining('Guard missing feed URL'),
              expect.stringContaining('Refresh sources in parallel'),
              expect.stringContaining('Show 4 more'),
              expect.stringContaining('Older change 1'),
            ]);
          }),
        );
        expect(id).not.toBe('');
        // A link to it draws the stage in the places its loading held, the open one last.
        yield* withConsole(`/apps/atlas/deployments?deployment=${id}`, (play) =>
          Effect.gen(function* () {
            yield* play.expect(list).toExist();
            const places = placesOf(play.root.container);
            expect(places).toHaveLength(5);
            expect(places[3]).toContain('Show 4 more');
            expect(places[4]).toContain('Older change 1');
            // The pinned one is the open one.
            const open = HtmlLocator.role('link', { name: /^Open / }).pipe(
              Locator.inside(list),
              Locator.and(Locator.attr('aria-expanded', 'true')),
            );
            expect(Locator.all(play.root.container, open)).toHaveLength(1);
            const selected = Locator.all(
              play.root.container,
              rows.pipe(Locator.and(Locator.attr('data-selected'))),
            );
            expect(selected.map((row) => Locator.textOf(row))).toEqual([
              expect.stringContaining('Older change 1'),
            ]);
            // Closed from inside the panel, it keeps its place (no row swaps in under the pointer)
            // and its row takes focus back.
            const panel = HtmlLocator.role('region', { name: 'Deployment' });
            yield* play.focus(HtmlLocator.role('button', { name: 'Close' }).pipe(Locator.inside(panel)));
            yield* play.press('Escape');
            yield* play.expect(panel).toBeAbsent();
            expect(placesOf(play.root.container)).toEqual(places);
            yield* play.expect(open).toBeAbsent();
            yield* play
              .expect(
                HtmlLocator.role('link', { name: /^Open / }).pipe(
                  Locator.and(Locator.attr('href', new RegExp(id))),
                ),
              )
              .toBeFocused();
            // Opening one of the newest leaves it there too.
            yield* play.click(Locator.text('Rank exact title matches first').pipe(Locator.inside(list)));
            yield* play.expect(panel).toExist();
            expect(placesOf(play.root.container)).toEqual(places);
            // Show more puts those it hid in their places around it.
            yield* play.click(HtmlLocator.role('button', { name: /^Show 4 more/ }));
            const all = placesOf(play.root.container);
            expect(all).toHaveLength(9);
            expect(all[5]).toContain('Older change 1');
            expect(all[8]).toContain('Show fewer');
          }),
        );
      }),
    ),
  );

  it.live('the open deployment is in the URL, so a link or a reload opens it again', () =>
    Effect.gen(function* () {
      const id = 'd01m7spq8r0s6q5t55a8c9jqmph';
      yield* withConsole('/apps/atlas/deployments', (play) =>
        Effect.gen(function* () {
          yield* play.click(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }));
          expect((yield* currentRoute).search).toMatchObject({ deployment: id });
          yield* play.press('Escape');
          expect((yield* currentRoute).search).not.toHaveProperty('deployment');
        }),
      );
      yield* withConsole(`/apps/atlas/deployments?deployment=${id}`, (play) =>
        Effect.gen(function* () {
          const panel = HtmlLocator.role('region', { name: 'Deployment' });
          yield* play
            .expect(HtmlLocator.role('heading', { name: 'Event log' }).pipe(Locator.inside(panel)))
            .toExist();
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Open 8c9jqmph' }))
            .toHaveAttribute('aria-expanded', 'true');
        }),
      );
    }),
  );
});

describe('deployment', () => {
  it.live("a deployment's page shows where it came from, its events and manifest", () =>
    withConsole('/apps/atlas/deployments/d01m7spq8r0s6q5t55a8c9jqmph', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: '8c9jqmph' })).toExist();
        yield* play.expect(Locator.text('Guard missing feed URL', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Event log' })).toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Manifest' })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'c27d4b8' }))
          .toHaveAttribute('href', 'https://github.com/example/atlas/commit/c27d4b8a31');
        // Not live, so it can be rolled back to; the live one can't.
        yield* play.expect(HtmlLocator.role('button', { name: 'Roll prod back to this' })).toExist();
      }),
    ),
  );

  it.live(
    "a finished deployment's log is remembered, so its next load holds its lines in their words",
    () => {
      storage();
      return withConsole('/apps/atlas/deployments/d01m7spq8r0s6q5t55a8c9jqmph', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('3 events', { exact: true })).toExist();
          expect(logs.read('d01m7spq8r0s6q5t55a8c9jqmph')).toEqual({
            events: 3,
            lines: [
              { msg: 'artifacts uploaded' },
              { msg: 'server updated', resource: 'function atlas--prod' },
              { msg: 'route switched' },
            ],
          });
        }),
      );
    },
  );

  it.live('an id the app has no deployment for says so, with the way to the list and no retry', () =>
    withConsole('/apps/atlas/deployments/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No deployment nope in atlas')).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All deployments' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/deployments/);
        yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toBeAbsent();
        // Its header keeps no place for a line that won't come.
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'nope' })).toExist();
        yield* play
          .expect(Locator.className('skeleton').pipe(Locator.inside(HtmlLocator.role('main'))))
          .toBeAbsent();
      }),
    ),
  );

  it.live("another app's deployment isn't one of this app's", () =>
    withConsole('/apps/inbox/deployments/d01m7spq8r0s6q5t55a8c9jqmph', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No deployment 8c9jqmph in inbox')).toExist();
        yield* play.expect(Locator.text('Guard missing feed URL', { exact: true })).toBeAbsent();
        // The tab says so too, rather than naming a deployment there isn't.
        expect(play.root.head().title).toBe('Not found · inbox · Platform');
      }),
    ),
  );

  it.live('the live deployment offers no rollback to itself', () =>
    withConsole('/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Current', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /Roll prod back/ })).toBeAbsent();
      }),
    ),
  );
});
