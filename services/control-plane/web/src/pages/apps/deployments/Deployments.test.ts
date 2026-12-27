import { resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import type { AppSummary } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  failOnce,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const LIVE = 'd01m7tsqw40dpjx3tdhtasgq7dp';
const BEFORE = 'd01m7spq8r0s6q5t55a8c9jqmph';
const FAILED = 'd01m7ras0r0wrn4mh56zspn24ag';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const menuitem = (name: string | RegExp) => HtmlLocator.role('menuitem', { name });
const listOf = (stage: string) => HtmlLocator.role('list', { name: `Deployments to ${stage}` });
const list = listOf('prod');
/** The list's deployments, in order, by their words. */
const listed = (root: Parameters<typeof Locator.all>[0], of = list) =>
  Locator.all(root, HtmlLocator.role('listitem').pipe(Locator.inside(of))).map((row) => Locator.textOf(row));
const said = (text: string) => Locator.text(text).pipe(Locator.inside(HtmlLocator.role('status')));
const go = (url: string) => Effect.flatMap(Router.Router, (router) => router.navigate(url));

/** The demo's deployments, which a test may add to (a busier stage than the demo has). */
const demoData = (await import(
  /* @vite-ignore */ resolve(import.meta.dirname, '../../../../../src/demo/data.ts')
)) as {
  STAGE_DEPLOYMENTS: Record<string, ReadonlyArray<{ at: number; commit: string; message: string }>>;
};

/** Atlas's prod with three deployments older than its own, while `effect` runs. */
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

describe('deployments', () => {
  it.live('every control has a name, and every link goes somewhere', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        for (const name of ['Actions for 8c9jqmph', 'Actions for tasgq7dp', 'Actions for prod'])
          yield* play.expect(button(name)).toExist();
      }),
    ),
  );

  it.live('a lane for each stage, its deployments on it, and the one it serves named so', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const lanes = HtmlLocator.role('region', { name: /^Deployments by stage, last \d+ days$/ });
        const lane = (name: string) => link(name).pipe(Locator.inside(lanes));
        yield* play.expect(lane('Deployments to prod')).toHaveAttribute('aria-current', 'true');
        yield* play
          .expect(lane('tasgq7dp, current'))
          .toHaveAttribute('href', `/apps/atlas/deployments/${LIVE}`);
        yield* play.expect(lane('zspn24ag, failed')).toExist();
        yield* play
          .expect(lane('Deployments to pr-41'))
          .toHaveAttribute('href', '/apps/atlas/deployments?stage=pr-41');
      }),
    ),
  );

  it.live('the search and the author narrow the list, in the address, and clear together', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter deployments' }), 'feed url');
        expect(listed(play.root.container)).toEqual([expect.stringContaining('8c9jqmph')]);
        expect((yield* currentRoute).search).toMatchObject({ q: 'feed url' });
        yield* play.click(button('Clear filters'));
        yield* play.click(button('Author: all'));
        yield* play.click(menuitem(/^jo-marsh/));
        expect(listed(play.root.container)).toEqual([expect.stringContaining('Bump SDK')]);
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter deployments' }), 'feed url');
        yield* play.expect(Locator.text('No deployments to prod by jo-marsh match “feed url”')).toExist();
        yield* play.click(button('Clear filters'));
        expect((yield* currentRoute).search).not.toHaveProperty('q');
        yield* play.expect(list).toExist();
      }),
    ),
  );

  it.live('a row says what the deployment changed and what it did to the stage', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        const row = listed(play.root.container).find((words) => words.includes('ajs2a4me'));
        expect(row).toContain('New TypeError');
        expect(row).toContain('Changed queue refresh');
        expect(row).toContain('Removed flag digest-preview');
      }),
    ),
  );

  it.live('the live deployment is marked, and only the others offer a rollback', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        const all = listed(play.root.container);
        expect(all[0]).toContain('Current');
        expect(all.filter((row) => row.includes('Current'))).toHaveLength(1);
        const live = button('Actions for tasgq7dp');
        yield* play.click(live);
        yield* play.expect(menuitem('Logs')).toExist();
        yield* play.expect(menuitem(/^Roll back/)).toBeAbsent();
        yield* play.click(live);
        yield* play.click(button('Actions for 8c9jqmph'));
        yield* play.expect(menuitem('Compare with current')).toExist();
        yield* play.expect(menuitem('Roll back to 8c9jqmph')).toExist();
      }),
    ),
  );

  it.live('rolling back shows what reverts, asks first, and says why it failed', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for 8c9jqmph'));
        yield* play.click(menuitem('Roll back to 8c9jqmph'));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Roll back prod to 8c9jqmph' });
        yield* play.expect(dialog).toExist();
        yield* play.expect(Locator.text('What reverts').pipe(Locator.inside(dialog))).toExist();
        yield* play.expect(Locator.text('Reverts web.timeoutSeconds').pipe(Locator.inside(dialog))).toExist();
        yield* play.expect(button('Cancel').pipe(Locator.inside(dialog))).toExist();
        // An agent finds the confirm marked, so it stops for a person.
        failOnce(/\/rollback$/);
        yield* play.click(confirmButton('Roll back to 8c9jqmph on prod'));
        yield* play
          .expect(Locator.text('The platform ran into a problem').pipe(Locator.inside(dialog)))
          .toExist();
      }),
    ),
  );

  it.live('prod rolled back goes forward again, from the list and from either one’s page', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const facts = HtmlLocator.role('complementary', { name: 'Facts' });
        yield* play.click(button('Actions for 8c9jqmph'));
        yield* play.click(menuitem('Roll back to 8c9jqmph'));
        yield* play.click(confirmButton('Roll back to 8c9jqmph on prod'));
        yield* play.expect(said('prod now runs 8c9jqmph')).toExist();
        const row = (id: string) => listed(play.root.container).find((words) => words.includes(id));
        expect(row('tasgq7dp')).toContain('Rolled back');
        expect(row('8c9jqmph')).toContain('Current');
        yield* play.click(button('Actions for tasgq7dp'));
        yield* play.click(menuitem('Roll forward to tasgq7dp'));
        const review = HtmlLocator.role('alertdialog', { name: 'Roll prod forward to tasgq7dp' });
        yield* play.expect(Locator.text('What comes back').pipe(Locator.inside(review))).toExist();
        yield* play.click(button('Cancel').pipe(Locator.inside(review)));

        yield* go(`/apps/atlas/deployments/${LIVE}`);
        yield* play.expect(facts).toHaveText(/Rolled back.* by demoto 8c9jqmph/);
        yield* play.expect(facts).toHaveText(/Rolling forward serves tasgq7dp again/);
        yield* play.expect(button('Roll forward to tasgq7dp')).toExist();
        // The one it went back to doesn't offer the one before it, which may be what broke it.
        yield* go(`/apps/atlas/deployments/${BEFORE}`);
        yield* play.expect(facts).toHaveText(/Rolled back.* by demofrom tasgq7dp/);
        yield* play.expect(button('Roll back')).toBeAbsent();
        yield* play.click(button('Roll forward to tasgq7dp'));
        yield* play.click(confirmButton('Roll forward to tasgq7dp on prod'));
        yield* play.expect(said('prod now runs tasgq7dp')).toExist();
        yield* play.expect(button('Roll back to 8c9jqmph')).toExist();
        yield* go(`/apps/atlas/deployments/${LIVE}`);
        yield* play.expect(facts).toHaveText(/Rolled forward.* by demofrom 8c9jqmph/);
        yield* play.expect(button('Roll back')).toExist();
      }),
    ),
  );

  it.live('a preview rolled back is put back by Undo', () =>
    withConsole('/apps/atlas/deployments?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for ywqafpq9'));
        yield* play.click(menuitem('Roll back to ywqafpq9'));
        yield* play.click(confirmButton('Roll back to ywqafpq9'));
        yield* play.expect(said('pr-41 now runs ywqafpq9')).toExist();
        yield* play.click(button('Undo'));
        yield* play.expect(said('pr-41 runs zmfxwtes again')).toExist();
        const row = listed(play.root.container, listOf('pr-41')).find((words) => words.includes('zmfxwtes'));
        expect(row).toContain('Current');
      }),
    ),
  );

  it.live("destroying a preview waits in its stage's menu, and asks first, naming the preview", () =>
    Effect.gen(function* () {
      // Prod is never destroyed here.
      yield* withConsole('/apps/atlas/deployments', (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Actions for prod'));
          yield* play.expect(menuitem('Logs')).toExist();
          yield* play.expect(menuitem(/^Destroy/)).toBeAbsent();
        }),
      );
      yield* withConsole('/apps/atlas/deployments?stage=pr-41', (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Actions for pr-41'));
          yield* play.click(menuitem('Destroy pr-41…'));
          const dialog = HtmlLocator.role('alertdialog', { name: 'Destroy pr-41' });
          yield* play.expect(dialog).toExist();
          yield* play
            .expect(
              Locator.text('Removes the preview at atlas--pr-41.example.com').pipe(Locator.inside(dialog)),
            )
            .toExist();
          yield* play.expect(confirmButton('Destroy pr-41')).toExist();
          yield* play.click(button('Cancel').pipe(Locator.inside(dialog)));
          yield* play.expect(dialog).toBeAbsent();
          expect(requested.some((url) => url.endsWith('/stages/pr-41'))).toBe(false);
        }),
      );
    }),
  );

  it.live("a deployment's row is a link to its page", () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(link(/^8c9jqmph/).pipe(Locator.inside(list)))
          .toHaveAttribute('href', `/apps/atlas/deployments/${BEFORE}`);
        // The one opened is marked, for the way back.
        yield* play.click(link(/^8c9jqmph/).pipe(Locator.inside(list)));
        yield* play
          .expect(link(/^8c9jqmph/).pipe(Locator.inside(list)))
          .toHaveAttribute('aria-current', 'true');
      }),
    ),
  );

  it.live('a busy stage shows its newest and how many more, which Show more puts below them', () =>
    busyProd(
      withConsole('/apps/atlas/deployments', (play) =>
        Effect.gen(function* () {
          yield* play.expect(list).toExist();
          const total = demoData.STAGE_DEPLOYMENTS['atlas/prod']!.length;
          const folded = listed(play.root.container);
          expect(folded).toHaveLength(5);
          yield* play.click(button(new RegExp(`^Show ${total - 5} more`)));
          const all = listed(play.root.container);
          expect(all).toHaveLength(total);
          expect(all.slice(0, 5)).toEqual(folded);
          expect(all.at(-1)).toContain('Older change 3');
          // Focus is on the first that was hidden.
          yield* play
            .expect(
              Locator.make('the sixth deployment’s link', (root) =>
                Locator.all(root, HtmlLocator.role('link').pipe(Locator.inside(list))).slice(5, 6),
              ),
            )
            .toBeFocused();
          yield* play.click(button(/^Show fewer/));
          expect(listed(play.root.container)).toEqual(folded);
        }),
      ),
    ),
  );

  it.live('a preview that couldn’t be destroyed says why, and is destroyed again from there', () =>
    withConsole(
      '/apps/atlas/deployments',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('pr-41 couldn’t be destroyed')).toExist();
          yield* play.expect(Locator.text('the table is being backed up')).toExist();
          yield* play.click(button('Try again'));
          const dialog = HtmlLocator.role('alertdialog', { name: /pr-41/ });
          yield* play.expect(dialog).toExist();
          expect(requested.some((url) => url.includes('/stages/pr-41'))).toBe(false);
        }),
      {
        amended: {
          of: /^\/v1\/apps\/atlas$/,
          as: (answer) => {
            const summary = answer as AppSummary;
            return {
              ...summary,
              stages: summary.stages.map((stage) =>
                stage.stage === 'pr-41'
                  ? { ...stage, status: 'failed', destroyError: 'the table is being backed up' }
                  : stage,
              ),
            };
          },
        },
      },
    ),
  );

  it.live('an app that never deployed says what makes its prod', () =>
    withConsole('/apps/moodboard/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No deployments yet')).toExist();
        yield* play.expect(Locator.text('plat deploy', { exact: true })).toExist();
      }),
    ),
  );

  it.live('a list that can’t be read says so once, with a way to try again', () =>
    withConsole(
      '/apps/atlas/deployments',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the deployments')).toExist();
          yield* play.expect(button('Retry')).toExist();
          yield* play.expect(list).toBeAbsent();
        }),
      { failing: /\/deployments/ },
    ),
  );
});

describe('deployment', () => {
  it.live('says where it came from, what it changed, what it did, and how it was built', () =>
    withConsole(`/apps/atlas/deployments/${LIVE}`, (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('heading', { level: 1, name: 'Rank exact title matches first' }))
          .toExist();
        for (const name of ['What changed on the map', 'Config', 'Impact', 'Build'])
          yield* play.expect(HtmlLocator.role('heading', { level: 2, name })).toExist();
        yield* play
          .expect(link('4f2c1a9'))
          .toHaveAttribute('href', 'https://github.com/example/atlas/commit/4f2c1a90e1');
        yield* play.expect(HtmlLocator.role('log', { name: 'Steps' })).toHaveText(/Server.*Route switched/);
        yield* play
          .expect(link('Compare'))
          .toHaveAttribute('href', `/apps/atlas/deployments/compare?base=${BEFORE}&head=${LIVE}`);
        // What it deployed, whole, once asked for.
        yield* play.expect(Locator.text('"timeoutSeconds"')).toBeAbsent();
        yield* play.click(button(/^Manifest/));
        yield* play.expect(Locator.text('"timeoutSeconds"')).toExist();
      }),
    ),
  );

  it.live('the live one rolls back to the one before it, an older one to itself', () =>
    Effect.gen(function* () {
      yield* withConsole(`/apps/atlas/deployments/${LIVE}`, (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Roll back'));
          yield* play
            .expect(HtmlLocator.role('alertdialog', { name: 'Roll back prod to 8c9jqmph' }))
            .toExist();
        }),
      );
      yield* withConsole('/apps/atlas/deployments/d01m7sj8ee04cbkfdwmajs2a4me', (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Roll back to ajs2a4me'));
          const dialog = HtmlLocator.role('alertdialog', { name: 'Roll back prod to ajs2a4me' });
          yield* play
            .expect(Locator.text('2 deployments', { exact: true }).pipe(Locator.inside(dialog)))
            .toExist();
        }),
      );
    }),
  );

  it.live('a failed one says why, ends its steps there, and offers no rollback', () =>
    withConsole(`/apps/atlas/deployments/${FAILED}?stage=pr-41`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('The deployment failed')).toExist();
        yield* play.expect(Locator.text('exceeds the 10 MB bundle limit')).toExist();
        yield* play
          .expect(HtmlLocator.role('log', { name: 'Steps' }))
          .toHaveText(/Artifacts uploaded.*Failed/);
        yield* play.expect(Locator.text('Route switched')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Impact' })).toBeAbsent();
        yield* play.expect(button(/^Roll back/)).toBeAbsent();
      }),
    ),
  );

  it.live('an impact that can’t be read says so in its place, and the rest stays', () =>
    withConsole(
      `/apps/atlas/deployments/${LIVE}`,
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load its impact')).toExist();
          yield* play.expect(HtmlLocator.role('log', { name: 'Steps' })).toExist();
        }),
      { failing: /\/impact/ },
    ),
  );

  it.live('an id the app has no deployment for says so, with the way to the list and no retry', () =>
    withConsole('/apps/atlas/deployments/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No deployment nope in atlas')).toExist();
        yield* play.expect(link('All deployments')).toHaveAttribute('href', /^\/apps\/atlas\/deployments/);
        yield* play.expect(button('Retry')).toBeAbsent();
        // Nothing keeps a place for what won't come.
        yield* play
          .expect(Locator.className('skeleton').pipe(Locator.inside(HtmlLocator.role('main'))))
          .toBeAbsent();
      }),
    ),
  );

  it.live("another app's deployment isn't one of this app's", () =>
    withConsole(`/apps/inbox/deployments/${BEFORE}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text(`No deployment ${BEFORE} in inbox`)).toExist();
        yield* play.expect(Locator.text('Guard missing feed URL', { exact: true })).toBeAbsent();
        // The tab says so too, rather than naming a deployment there isn't.
        expect(play.root.head().title).toBe('Not found · inbox · Platform');
      }),
    ),
  );
});
