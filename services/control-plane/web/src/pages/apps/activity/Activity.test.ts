import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  emptyFirstPage,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const changes = HtmlLocator.role('list', { name: 'Changes' });
const rows = Locator.className('activity-row').pipe(Locator.inside(changes));

describe('activity', () => {
  it.live('the changes on the stage under their days, narrowed by kind and by who made them', () =>
    withConsole('/apps/atlas/activity', (play) =>
      Effect.gen(function* () {
        yield* play.expect(changes).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        const all = Locator.all(play.root.container, rows).length;
        yield* play.click(button('Changes: all'));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^Flags/ }));
        const { search } = yield* currentRoute;
        expect(search).toHaveProperty('group');
        yield* play.expect(button('Clear filters')).toExist();
        const some = Locator.all(play.root.container, rows).length;
        expect(some).toBeLessThan(all);
        yield* play.click(button('Clear filters'));
        expect((yield* currentRoute).search).toEqual({});
        yield* play.expect(button('Clear filters')).toBeAbsent();
      }),
    ),
  );

  it.live('a change opens in place, and the open one is the address', () =>
    withConsole('/apps/atlas/activity', (play) =>
      Effect.gen(function* () {
        const first = Locator.make('the first change', (root) =>
          Locator.all(root, Locator.className('activity-main').pipe(Locator.inside(changes))).slice(0, 1),
        );
        yield* play.expect(first).toHaveAttribute('aria-expanded', 'false');
        yield* play.click(first);
        yield* play.expect(first).toHaveAttribute('aria-expanded', 'true');
        expect((yield* currentRoute).search).toHaveProperty('item');
        yield* play.click(first);
        expect((yield* currentRoute).search).not.toHaveProperty('item');
      }),
    ),
  );

  it.live('every stage at once, or one of them, by the address', () =>
    withConsole('/apps/atlas/activity', (play) =>
      Effect.gen(function* () {
        yield* play.expect(changes).toExist();
        yield* play.click(button('Stage: prod'));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^pr-41/ }));
        expect((yield* currentRoute).search).toEqual({ stage: 'pr-41' });
        yield* play.click(button('Stage: pr-41'));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^All stages/ }));
        yield* play.expect(button('Stage: all')).toExist();
        // The app's own changes, on no stage, are among them.
        yield* play.expect(Locator.text('SENTRY_DSN')).toExist();
      }),
    ),
  );

  it.live('a kind of change nobody has made says so, and clears', () =>
    withConsole('/apps/atlas/activity?group=secrets&stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No secret changes on pr-41')).toExist();
        // Beside the filters, and where they led to.
        yield* play.click(button('Clear filters').pipe(Locator.inside(Locator.className('empty'))));
        yield* play.expect(changes).toExist();
      }),
    ),
  );

  it.live('a kind of change that none of the newest are says so, and looks further back', () =>
    withConsole(
      '/apps/atlas/activity?group=deploys',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('No recent deploys on prod')).toExist();
          yield* play.click(button('Look further back'));
          yield* play.expect(changes).toExist();
          yield* play.expect(Locator.text('No recent deploys on prod')).toBeAbsent();
        }),
      { amended: emptyFirstPage('deploys') },
    ),
  );

  it.live('a deployment opens on what it did, and the way to it', () =>
    withConsole('/apps/atlas/activity?group=deploys', (play) =>
      Effect.gen(function* () {
        yield* play.click(
          Locator.make('the last deployment', (root) =>
            Locator.all(root, Locator.className('activity-main').pipe(Locator.inside(changes))).slice(0, 1),
          ),
        );
        yield* play.expect(HtmlLocator.role('link', { name: /Open deployment/ })).toExist();
        yield* play.expect(Locator.className('activity-deploy')).toExist();
      }),
    ),
  );

  it.live('a revert shows the change backwards and what it checks, and says so in the list', () =>
    withConsole('/apps/atlas/activity?group=data', (play) =>
      Effect.gen(function* () {
        const edit = HtmlLocator.role('button', { name: /edited sources\/src_31/ });
        yield* play.click(edit);
        yield* play.click(button('Revert'));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Revert sources/src_31' });
        yield* play.expect(dialog).toExist();
        yield* play.expect(Locator.text('Only if status is still "paused"')).toExist();
        yield* play.click(confirmButton('Revert src_31 on prod'));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(HtmlLocator.role('button', { name: /reverted sources\/src_31/ })).toExist();
        yield* play.expect(Locator.text('Reverted')).toExist();
      }),
    ),
  );

  it.live('a revert goes ahead though the change has left the list since its review opened', () =>
    withConsole('/apps/atlas/activity?group=data', (play) =>
      Effect.gen(function* () {
        const edit = HtmlLocator.role('button', { name: /edited sources\/src_31/ });
        yield* play.click(edit);
        yield* play.click(button('Revert'));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Revert sources/src_31' });
        yield* play.expect(dialog).toExist();
        yield* (yield* Router.Router).navigate('/apps/atlas/activity?group=secrets');
        yield* play.expect(edit).toBeAbsent();
        yield* play.click(confirmButton('Revert src_31 on prod'));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(Locator.text('Reverted')).toExist();
        expect(requested.filter((url) => url.endsWith('/revert'))).toHaveLength(1);
      }),
    ),
  );

  it.live("changes that couldn't be read say so once, and never that there are none", () =>
    withConsole(
      '/apps/atlas/activity',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the activity')).toExist();
          yield* play.expect(button('Retry')).toExist();
          yield* play.expect(Locator.text('No changes on prod yet')).toBeAbsent();
        }),
      { failing: /\/activity(\?|$)/ },
    ),
  );
});
