import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { confirmButton, currentRoute, failOnce, requested, withConsole } from '../testing/console.ts';

const inside = Locator.inside;
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
/** What a toast says. */
const said = (words: string) => Locator.text(words).pipe(inside(HtmlLocator.role('status')));
/** To another page or stage, as a link does: what was done stays with where it was done. */
const go = (url: string) => Effect.flatMap(Router.Router, (router) => router.navigate(url));

const ISSUE = '/apps/atlas/issues/secret%3ARANKING_KEY';
const RULES = '/apps/atlas/metrics?tab=rules';
const SOURCES = '/apps/atlas/database/sources?stage=pr-41';

const bar = HtmlLocator.role('region', { name: 'Changes to review' });
const cell = (id: string, value: string) =>
  HtmlLocator.role('gridcell', { name: value }).pipe(
    inside(HtmlLocator.role('row').pipe(Locator.and(Locator.attr('data-item', id)))),
  );
const editor = (column: string) => HtmlLocator.role('textbox', { name: column });

type Play = Parameters<Parameters<typeof withConsole>[1]>[0];

/** Types over a cell of the grid, and leaves it. */
const type = (play: Play, id: string, from: string, column: string, to: string) =>
  Effect.gen(function* () {
    yield* play.click(cell(id, from));
    yield* play.click(cell(id, from));
    yield* play.type(editor(column), to);
    yield* play.keydown(editor(column), 'Enter');
    yield* play.expect(cell(id, to)).toExist();
  });

describe('undo', () => {
  /** Mutes an issue on a preview, which offers Undo. */
  const mute = (play: Play) =>
    Effect.gen(function* () {
      yield* play.click(button('Mute'));
      yield* play.click(HtmlLocator.role('menuitem', { name: 'For a week' }));
      yield* play.expect(button('Unmute')).toExist();
    });
  const wrote = () => requested.findLast((url) => url.includes('/issues/'));

  for (const [by, press] of [
    ['its toast', (play: Play) => play.click(button('Undo'))],
    ['Ctrl+Z', (play: Play) => play.press('z', { ctrl: true })],
  ] as const)
    it.live(`by ${by}, on the stage it was done on, whichever is on screen`, () =>
      withConsole(`${ISSUE}?stage=pr-41`, (play) =>
        Effect.gen(function* () {
          yield* mute(play);
          yield* go('/apps/atlas/issues?stage=pr-38');
          yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Issues' })).toExist();
          requested.length = 0;
          yield* press(play);
          yield* TestHost.settle;
          expect(wrote()).toMatch(/secret%3ARANKING_KEY\?stage=pr-41$/);
          yield* play.expect(said('Unmuted RANKING_KEY')).toExist();
          yield* go(`${ISSUE}?stage=pr-41`);
          yield* play.expect(button('Mute')).toExist();
        }),
      ),
    );

  it.live('that failed is still the next thing Ctrl+Z undoes, not what was done before it', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* type(play, 'src_10', 'Go Blog', 'title', 'The Go Blog');
        yield* play.click(button('Review').pipe(inside(bar)));
        yield* play.click(confirmButton('Save 1 change'));
        yield* go(`${ISSUE}?stage=pr-41`);
        yield* mute(play);
        failOnce(/\/issues\//);
        yield* play.press('z', { ctrl: true });
        const failed = HtmlLocator.role('alert').pipe(Locator.and(Locator.className('toast')));
        yield* play.expect(failed).toHaveText(/Couldn’t undo it/);
        yield* play.expect(button('Undo').pipe(inside(failed))).toExist();
        yield* play.expect(button('Unmute')).toExist();
        yield* play.press('z', { ctrl: true });
        yield* play.expect(said('Unmuted RANKING_KEY')).toExist();
        yield* play.expect(button('Mute')).toExist();
        // Then what came before it.
        yield* play.press('z', { ctrl: true });
        yield* play.expect(said('Put sources back as it was on pr-41')).toExist();
      }),
    ),
  );

  const PREVIEW_RULE = `${RULES}&stage=pr-41&new=true&draft=${encodeURIComponent(
    JSON.stringify({ metric: 'jobs', stat: 'count', filter: { outcome: 'error' } }),
  )}`;
  /** A rule on a preview, whose changes aren't reviewed: production has the demo's own. */
  const makeRule = (play: Play) =>
    Effect.gen(function* () {
      yield* play.type(HtmlLocator.role('textbox', { name: 'Rule name' }), 'Jobs failing');
      yield* play.type(HtmlLocator.role('textbox', { name: /^Threshold/ }), '3');
      yield* play.click(button('Create rule'));
      yield* play.expect(button('Pause')).toExist();
    });

  it.live('of a paused rule, from another page: it goes on again', () =>
    withConsole(PREVIEW_RULE, (play) =>
      Effect.gen(function* () {
        yield* makeRule(play);
        const { search } = yield* currentRoute;
        const made = `${RULES}&stage=pr-41&rule=${'rule' in search ? search.rule : ''}`;
        yield* play.click(button('Pause'));
        yield* play.expect(button('Resume')).toExist();
        yield* go(`${RULES}&rule=a_p95`);
        yield* play.expect(button('Pause')).toExist();
        yield* play.click(button('Undo'));
        yield* play.expect(said('Resumed Jobs failing')).toExist();
        yield* go(made);
        yield* play.expect(button('Pause')).toExist();
      }),
    ),
  );

  it.live('of a paused rule goes once the rule is deleted', () =>
    withConsole(PREVIEW_RULE, (play) =>
      Effect.gen(function* () {
        yield* makeRule(play);
        yield* play.click(button('Pause'));
        yield* play.expect(button('Undo')).toExist();
        yield* play.click(button('Delete'));
        yield* play.click(confirmButton('Delete rule'));
        yield* play.expect(said('Deleted Jobs failing')).toExist();
        yield* play.press('z', { ctrl: true });
        yield* play.expectIgnored();
      }),
    ),
  );

  it.live('of a save, from another page; and it keeps what was edited since', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* type(play, 'src_10', 'Go Blog', 'title', 'The Go Blog');
        yield* play.click(button('Review').pipe(inside(bar)));
        yield* play.click(confirmButton('Save 1 change'));
        yield* play.expect(button('Undo')).toExist();
        // Another document, before the save is undone.
        yield* type(play, 'src_9', 'Rust Blog', 'title', 'The Rust Blog');
        yield* play.expect(bar).toHaveText(/1 update/);
        yield* go('/apps/atlas?stage=pr-41');
        yield* play.expect(bar).toBeAbsent();
        yield* play.click(button('Undo'));
        yield* TestHost.settle;
        yield* go(SOURCES);
        yield* play.expect(cell('src_10', 'Go Blog')).toExist();
        yield* play.expect(cell('src_9', 'The Rust Blog')).toExist();
        yield* play.expect(bar).toHaveText(/1 update/);
      }),
    ),
  );

  it.live('of a discard, once the bar has gone; Ctrl+Z then takes the edits back one at a time', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* type(play, 'src_10', 'Go Blog', 'title', 'One');
        yield* type(play, 'src_10', 'One', 'title', 'Two');
        yield* play.press('z', { ctrl: true });
        yield* play.expect(cell('src_10', 'One')).toExist();
        yield* play.click(button('Discard').pipe(inside(bar)));
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(cell('src_10', 'Go Blog')).toExist();
        yield* play.press('z', { ctrl: true });
        yield* play.expect(cell('src_10', 'One')).toExist();
        yield* play.expect(bar).toHaveText(/1 update/);
      }),
    ),
  );

  it.live('Ctrl+Shift+Z makes an edit taken back again, and never takes another back', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        const undo = play.press('z', { ctrl: true });
        const redo = play.press('Z', { ctrl: true, shift: true });
        yield* type(play, 'src_10', 'Go Blog', 'title', 'One');
        yield* type(play, 'src_9', 'Rust Blog', 'title', 'Two');
        yield* redo;
        yield* play.expectIgnored();
        yield* play.expect(bar).toHaveText(/2 updates/);
        yield* undo;
        yield* undo;
        yield* play.expect(bar).toBeAbsent();
        yield* redo;
        yield* play.expect(cell('src_10', 'One')).toExist();
        yield* play.expect(cell('src_9', 'Rust Blog')).toExist();
        yield* play.press('y', { ctrl: true });
        yield* play.expect(cell('src_9', 'Two')).toExist();
        yield* undo;
        yield* play.expect(cell('src_9', 'Rust Blog')).toExist();
        // Another edit, and what was taken back is gone for good.
        yield* type(play, 'src_10', 'One', 'title', 'Three');
        yield* redo;
        yield* play.expectIgnored();
        yield* play.expect(cell('src_9', 'Rust Blog')).toExist();
        yield* play.expect(cell('src_10', 'Three')).toExist();
      }),
    ),
  );
});

describe('what’s queued', () => {
  const signOut = (play: Play) =>
    Effect.gen(function* () {
      yield* play.click(button('Account: demo'));
      yield* play.click(HtmlLocator.role('menuitem', { name: 'Sign out' }));
    });
  const review = HtmlLocator.role('alertdialog', { name: 'Sign out and discard queued changes' });
  const loggedOut = () => requested.filter((url) => url.endsWith('/auth/logout')).length;

  it.live('is named before signing out drops it, and stays if you don’t', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* type(play, 'src_10', 'Go Blog', 'title', 'Queued');
        yield* signOut(play);
        yield* play.expect(review).toHaveText(/atlas · pr-41\s*1 change to sources/);
        yield* play.click(button('Cancel').pipe(inside(review)));
        yield* play.expect(cell('src_10', 'Queued')).toExist();
        yield* play.expect(bar).toHaveText(/1 update/);
        expect(loggedOut()).toBe(0);
      }),
    ),
  );

  it.live('is kept when signing out fails, which says why', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* type(play, 'src_10', 'Go Blog', 'title', 'Queued');
        failOnce(/\/auth\/logout$/);
        yield* signOut(play);
        yield* play.click(confirmButton('Discard and sign out'));
        yield* play.expect(review).toHaveText(/The platform ran into a problem/);
        yield* play.expect(cell('src_10', 'Queued')).toExist();
        yield* play.click(confirmButton('Discard and sign out'));
        yield* TestHost.settle;
        expect(loggedOut()).toBe(2);
      }),
    ),
  );

  it.live('isn’t asked about when there’s nothing', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        failOnce(/\/auth\/logout$/);
        yield* signOut(play);
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Couldn’t sign out/);
        yield* play.expect(review).toBeAbsent();
        yield* signOut(play);
        yield* TestHost.settle;
        expect(loggedOut()).toBe(2);
      }),
    ),
  );

  it.live('stays with its stage, and outlives a reload', () =>
    Effect.gen(function* () {
      yield* withConsole(SOURCES, (play) =>
        Effect.gen(function* () {
          yield* type(play, 'src_10', 'Go Blog', 'title', 'Queued');
          yield* go('/apps/atlas/database/sources');
          yield* play.expect(cell('src_10', 'Go Blog')).toExist();
          yield* play.expect(bar).toBeAbsent();
          // Every collection's page has the stage's own as well, one stage after another.
          yield* go('/apps/atlas/database?stage=pr-41');
          yield* play.expect(bar).toHaveText(/1 update/);
          yield* go('/apps/atlas/database');
          yield* play.expect(HtmlLocator.role('link', { name: 'sources' })).toExist();
          yield* play.expect(bar).toBeAbsent();
        }),
      );
      yield* withConsole(
        SOURCES,
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(cell('src_10', 'Queued')).toExist();
            yield* play.expect(bar).toHaveText(/1 update/);
          }),
        { again: true },
      );
    }),
  );

  for (const [when, next] of [
    [
      'its own person signs out',
      withConsole(
        '/apps/atlas',
        (play) =>
          Effect.gen(function* () {
            yield* signOut(play);
            yield* play.click(confirmButton('Discard and sign out'));
            yield* TestHost.settle;
          }),
        { again: true },
      ),
    ],
    [
      'someone else signs in',
      withConsole('/', (play) => play.expect(HtmlLocator.role('link', { name: /^moodboard/ })).toExist(), {
        again: true,
        as: 'jo-marsh',
      }),
    ],
  ] as const)
    it.live(`is gone once ${when}`, () =>
      Effect.gen(function* () {
        yield* withConsole(SOURCES, (play) => type(play, 'src_10', 'Go Blog', 'title', 'Queued'));
        yield* next;
        yield* withConsole(
          SOURCES,
          (play) =>
            Effect.gen(function* () {
              yield* play.expect(cell('src_10', 'Go Blog')).toExist();
              yield* play.expect(bar).toBeAbsent();
            }),
          { again: true, as: 'demo' },
        );
      }),
    );
});
