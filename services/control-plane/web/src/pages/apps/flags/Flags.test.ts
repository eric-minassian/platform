import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  answerHeld,
  confirmButton,
  currentRoute,
  emptyFirstPage,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const { role } = HtmlLocator;
const inside = Locator.inside;

const bar = role('region', { name: 'Changes to review' });
const button = (name: string | RegExp) => role('button', { name });
const review = (name: string) => role('alertdialog', { name });
/** What `locator` finds that has `inner` in it. */
const having = (locator: Locator.Locator, inner: Locator.Locator) =>
  Locator.make(`${locator.description} with ${inner.description}`, (root) =>
    Locator.all(root, locator).filter((node) => Locator.all(node, inner).length > 0),
  );
const first = (locator: Locator.Locator) =>
  Locator.make(`the first ${locator.description}`, (root) => Locator.all(root, locator).slice(0, 1));
const rowOf = (name: string) => having(role('row'), role('link', { name }));

describe('flags', () => {
  it.live('each flag is worked from its row, on production and on the preview beside it', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        for (const header of ['Flag', 'prod', 'pr-41', 'Exposures on prod, last 24 hours', 'Changed'])
          yield* play.expect(role('columnheader', { name: header })).toExist();
        const ranking = rowOf('new-ranking');
        yield* play
          .expect(Locator.text('Ranks results with api.example.net instead of by date').pipe(inside(ranking)))
          .toExist();
        yield* play.expect(role('switch', { name: 'new-ranking on prod' })).toBeChecked();
        yield* play.expect(role('combobox', { name: 'Rollout of new-ranking on prod' })).toHaveText(/50%/);
        yield* play
          .expect(role('combobox', { name: 'Rollout of new-ranking on pr-41' }))
          .toHaveText(/Everyone/);
        // One with named variants has one control: which of them everyone gets.
        yield* play.expect(role('combobox', { name: 'search-layout on pr-41' })).toHaveText(/cards/);
        yield* play.expect(role('switch', { name: 'search-layout on pr-41' })).toBeAbsent();
        // Its experiment sets who gets what on production: there's nothing to work there.
        const layout = rowOf('search-layout');
        yield* play.expect(Locator.text('In an experiment').pipe(inside(layout))).toExist();
        yield* play.expect(Locator.text('50/50 list and cards').pipe(inside(layout))).toExist();
        yield* play.expect(role('combobox', { name: 'search-layout on prod' })).toBeAbsent();
        // Nothing reads the one that was dropped from the config.
        const dropped = rowOf('digest-preview');
        yield* play.expect(Locator.text('Not declared').pipe(inside(dropped))).toExist();
        expect(Locator.all(play.root.container, role('switch').pipe(inside(dropped)))).toEqual([]);
        yield* play.expect(bar).toBeAbsent();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('each flag says which routes and jobs evaluate it, the most first', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        yield* play.expect(role('columnheader', { name: 'Evaluated in' })).toExist();
        yield* play.expect(rowOf('new-ranking')).toHaveText(/GET \/api\/search/);
        // More than one is counted, and named under the pointer.
        yield* play.expect(rowOf('source-health')).toHaveText(/GET \/api\/sourcesand 1 more/);
        yield* play
          .expect(Locator.text('and 1 more').pipe(inside(rowOf('source-health'))))
          .toHaveAttribute('title', 'refresh queue');
        // Its page asks the browser's SDK, which no route or job does.
        yield* play.expect(rowOf('search-layout')).toHaveText(/Not on the server/);
      }),
    ),
  );

  it.live('the filter reads names, descriptions and variants, and clears', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        const filter = role('searchbox', { name: 'Filter flags' });
        yield* play.type(filter, 'cards');
        yield* play.expect(rowOf('search-layout')).toExist();
        yield* play.expect(rowOf('new-ranking')).toBeAbsent();
        expect((yield* currentRoute).search).toMatchObject({ q: 'cards' });
        yield* play.type(filter, 'checkout');
        yield* play.expect(Locator.text('No flags match “checkout”')).toExist();
        yield* play.click(button('Clear filters'));
        yield* play.expect(rowOf('new-ranking')).toExist();
      }),
    ),
  );

  it.live("production's changes wait together for one review, which says what each does", () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        yield* play.click(role('combobox', { name: 'Rollout of new-ranking on prod' }));
        yield* play.click(role('option', { name: '25%' }));
        yield* play.click(role('switch', { name: 'source-health on prod' }));
        // Shown as asked, with what's served until it's applied; nothing was sent.
        yield* play.expect(role('combobox', { name: 'Rollout of new-ranking on prod' })).toHaveText(/25%/);
        yield* play.expect(Locator.text('was on for 50%').pipe(inside(rowOf('new-ranking')))).toExist();
        yield* play.expect(role('switch', { name: 'source-health on prod' })).toBeChecked(false);
        yield* play.expect(bar).toHaveText(/2 changes on/);
        yield* play.click(button('Review').pipe(inside(bar)));
        const dialog = review('Change 2 flags');
        yield* play.expect(dialog).toHaveText(/rollout50%.*rollout25%/);
        yield* play.expect(dialog).toHaveText(/rollout100%.*rolloutoff/);
        yield* play.click(confirmButton('Apply 2 changes on prod').pipe(inside(dialog)));
        yield* play.expect(Locator.text('Changed 2 flags on prod')).toExist();
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(role('combobox', { name: 'Rollout of new-ranking on prod' })).toHaveText(/25%/);
        yield* play.expect(role('switch', { name: 'source-health on prod' })).toBeChecked(false);
        yield* play.expect(Locator.text('was on for 50%')).toBeAbsent();
      }),
    ),
  );

  it.live('putting a control back as it is served leaves nothing to review', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        const toggle = role('switch', { name: 'source-health on prod' });
        yield* play.click(toggle);
        yield* play.expect(bar).toHaveText(/1 change on/);
        yield* play.click(toggle);
        yield* play.expect(bar).toBeAbsent();
        // Discard does the same for all of them.
        yield* play.click(toggle);
        yield* play.click(button('Discard').pipe(inside(bar)));
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(toggle).toBeChecked();
      }),
    ),
  );

  it.live("a preview's flag changes at once, with Undo", () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        const toggle = role('switch', { name: 'source-health on pr-41' });
        yield* play.click(toggle);
        yield* play.expect(Locator.text('source-health is off on pr-41')).toExist();
        yield* play.expect(toggle).toBeChecked(false);
        yield* play.expect(bar).toBeAbsent();
        yield* play.click(button('Undo'));
        yield* play.expect(Locator.text('source-health is on for everyone again on pr-41')).toExist();
        yield* play.expect(toggle).toBeChecked();
      }),
    ),
  );

  it.live('what was queued goes along to the flag’s own page', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        yield* play.click(role('switch', { name: 'source-health on prod' }));
        yield* (yield* Router.Router).navigate('/apps/atlas/flags/source-health');
        yield* TestHost.settle;
        yield* play.expect(role('heading', { name: 'source-health' })).toExist();
        yield* play.expect(role('switch', { name: 'source-health on prod' })).toBeChecked(false);
        yield* play.expect(Locator.text('Not applied yet')).toExist();
        yield* play.expect(bar).toHaveText(/1 change on/);
        yield* play.click(button('Discard').pipe(inside(bar)));
        yield* play.expect(Locator.text('Not applied yet')).toBeAbsent();
        yield* play.expect(role('switch', { name: 'source-health on prod' })).toBeChecked();
      }),
    ),
  );

  it.live('flags that could not be read are one row, with Retry', () =>
    withConsole(
      '/apps/atlas/flags',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the flags')).toExist();
          yield* play.expect(button('Retry')).toExist();
          yield* play.expect(Locator.text('No flags declared')).toBeAbsent();
        }),
      { failing: /\/flags\?stage=prod/ },
    ),
  );

  it.live('an app without flags is told where they are declared', () =>
    withConsole('/apps/shortlinks/flags', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('shortlinks has no flags on prod')).toExist();
        yield* play.expect(role('searchbox', { name: 'Filter flags' })).toBeAbsent();
      }),
    ),
  );
});

describe('flag', () => {
  it.live('on production, its rules are changed by one review of what is different', () =>
    withConsole('/apps/atlas/flags/new-ranking', (play) =>
      Effect.gen(function* () {
        const who = role('textbox', { name: 'Pin a user' });
        // Neither an address nor a hash.
        yield* play.type(who, 'jo marsh');
        yield* play.submit(who);
        yield* play.expect(role('alert')).toExist();
        yield* play.type(who, 'Sam-Ferris@Example.com');
        yield* play.submit(who);
        yield* play.expect(button('Unpin sam-ferris@example.com')).toExist();
        yield* play.change(role('slider', { name: 'Rollout on prod' }), '75');
        yield* play.expect(bar).toHaveText(/1 change on/);
        yield* play.expect(Locator.text('Not applied yet')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Review').pipe(inside(bar)));
        const dialog = review('Roll new-ranking out to 75%');
        yield* play.expect(dialog).toHaveText(/sam-ferris@example\.com/);
        yield* play.click(confirmButton('Apply on prod').pipe(inside(dialog)));
        yield* play.expect(Locator.text('new-ranking is on for 75% on prod')).toExist();
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(button('Unpin sam-ferris@example.com')).toExist();
        // Unpinning takes the button pressed with it: focus goes to the field.
        yield* play.click(button('Unpin sam-ferris@example.com'));
        yield* play.expect(who).toBeFocused();
      }),
    ),
  );

  it.live('on a preview they change at once', () =>
    withConsole('/apps/atlas/flags/new-ranking?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Unpin demo@example.com'));
        yield* play.expect(Locator.text('Changed who is pinned to new-ranking on pr-41')).toExist();
        yield* play.expect(button('Unpin demo@example.com')).toBeAbsent();
        yield* play.click(button('Undo'));
        yield* play.expect(button('Unpin demo@example.com')).toExist();
        yield* play.expect(bar).toBeAbsent();
      }),
    ),
  );

  it.live('its stages are a press apart', () =>
    withConsole('/apps/atlas/flags/new-ranking', (play) =>
      Effect.gen(function* () {
        const stages = role('group', { name: 'Stage' });
        yield* play.click(button('pr-41').pipe(inside(stages)));
        expect((yield* currentRoute).search).toMatchObject({ stage: 'pr-41' });
        yield* play.expect(role('heading', { name: 'Who gets it on pr-41' })).toExist();
      }),
    ),
  );

  it.live('another stage’s rules are waited for, not set from this one’s', () =>
    withConsole(
      '/apps/atlas/flags/new-ranking',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(role('slider', { name: 'Rollout on prod' })).toExist();
          yield* play.click(button('pr-41').pipe(inside(role('group', { name: 'Stage' }))));
          yield* play.expect(role('slider')).toBeAbsent();
          yield* play.expect(button(/^Unpin /)).toBeAbsent();
          answerHeld();
          yield* play.expect(button('Unpin demo@example.com')).toExist();
        }),
      { held: /\/flags\?stage=pr-41/ },
    ),
  );

  it.live('its header names what evaluates it, each a way there', () =>
    withConsole('/apps/atlas/flags/source-health', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(role('link', { name: 'GET /api/sources' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/logs\?.*%2Fapi%2Fsources/);
        yield* play
          .expect(role('link', { name: 'refresh' }))
          .toHaveAttribute('href', '/apps/atlas/jobs/queue/refresh');
      }),
    ),
  );

  it.live('a running experiment sets who gets what, and shows how sure its difference is', () =>
    withConsole('/apps/atlas/flags/search-layout', (play) =>
      Effect.gen(function* () {
        const rules = role('region', { name: 'Who gets it on prod' });
        yield* play.expect(Locator.text('On for its experiment').pipe(inside(rules))).toExist();
        yield* play.expect(Locator.text('split 50/50 list and cards').pipe(inside(rules))).toExist();
        yield* play.expect(role('slider')).toBeAbsent();
        yield* play.expect(role('switch', { name: 'search-layout on prod' })).toBeAbsent();
        const table = role('table').pipe(inside(role('region', { name: 'Experiment' })));
        for (const header of ['Variant', 'Exposed', 'Conversion', 'Difference, 95% interval'])
          yield* play.expect(role('columnheader', { name: header }).pipe(inside(table))).toExist();
        yield* play
          .expect(having(role('row').pipe(inside(table)), Locator.text('cards')))
          .toHaveText(/\+\d\.\d pts.*\+\d\.\d to \+\d\.\d/);
        // Its results came with the list.
        expect(requested.filter((url) => url.includes('/experiments/x_layout'))).toEqual([]);
        yield* play.expect(button('Start experiment')).toBeAbsent();
      }),
    ),
  );

  it.live('stopping an experiment asks what the flag serves after, choosing nothing itself', () =>
    withConsole('/apps/atlas/flags/search-layout', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Stop experiment'));
        const dialog = review('Stop the experiment on search-layout');
        const stop = confirmButton('Stop experiment on prod').pipe(inside(dialog));
        yield* play.expect(role('radio').pipe(inside(dialog))).toHaveCount(3);
        yield* play.expect(role('radio', { name: /^Everyone gets cards/ })).toBeChecked(false);
        yield* play.expect(stop).toHaveAttribute('aria-disabled', 'true');
        // Seen, not only read out with the button.
        const why = Locator.text('Choose what the flag serves after.').pipe(inside(dialog));
        yield* play.expect(why).toExist();
        yield* play.click(role('radio', { name: /^Everyone gets cards/ }));
        yield* play.click(stop);
        yield* play.expect(Locator.text('Stopped the experiment: everyone on prod gets cards')).toExist();
        yield* play.expect(button('Start experiment')).toExist();
        yield* play.expect(role('combobox', { name: 'Variant on prod' })).toHaveText(/cards/);
        yield* play.expect(role('heading', { name: 'Past experiments' })).toExist();
      }),
    ),
  );

  it.live('starting one takes a goal, and says so until it has one', () =>
    withConsole('/apps/atlas/flags/source-health', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Start experiment'));
        const dialog = review('Start an experiment on source-health');
        for (const [kind, name] of [
          ['combobox', 'Goal'],
          ['spinbutton', 'Weight of off'],
          ['spinbutton', 'Weight of on'],
          ['spinbutton', 'Users and sessions in it, in percent'],
        ] as const)
          yield* play.expect(role(kind, { name }).pipe(inside(dialog))).toExist();
        const start = confirmButton('Start experiment on prod').pipe(inside(dialog));
        yield* play.expect(start).toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(role('status').pipe(inside(dialog))).toHaveText(/goal/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(role('combobox', { name: 'Goal' }));
        yield* play.click(role('option', { name: 'item.saved' }));
        yield* play.click(start);
        yield* play.expect(Locator.text('Started an experiment on source-health on prod')).toExist();
        yield* play.expect(button('Stop experiment')).toExist();
      }),
    ),
  );

  it.live('a past experiment opens in place, at an address of its own', () =>
    withConsole('/apps/atlas/flags/source-health', (play) =>
      Effect.gen(function* () {
        const row = role('button', { name: /Goal a view of \/sources\/:id/ });
        yield* play.expect(row).toHaveAttribute('aria-expanded', 'false');
        yield* play.click(row);
        yield* play.expect(row).toHaveAttribute('aria-expanded', 'true');
        expect((yield* currentRoute).search).toMatchObject({ experiment: 'x_health' });
        yield* play.expect(role('table').pipe(inside(role('region', { name: 'Experiment' })))).toExist();
        yield* play.click(row);
        expect((yield* currentRoute).search).not.toHaveProperty('experiment', 'x_health');
      }),
    ),
  );

  it.live("one that's no longer declared shows the rules kept of it, which can only be deleted", () =>
    withConsole('/apps/atlas/flags/digest-preview', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Not declared')).toExist();
        yield* play.expect(role('switch')).toBeAbsent();
        yield* play.expect(role('textbox', { name: 'Pin a user' })).toBeAbsent();
        yield* play.expect(button('Start experiment')).toBeAbsent();
        yield* play.click(button('Delete rules…'));
        const dialog = review('Delete the rules of digest-preview');
        yield* play.expect(dialog).toHaveText(/pinned/);
        yield* play.click(confirmButton('Delete rules on prod').pipe(inside(dialog)));
        yield* play.expect(Locator.text('Deleted the rules of digest-preview on prod')).toExist();
        expect((yield* currentRoute)._tag).toBe('Flags');
        yield* play.expect(rowOf('new-ranking')).toExist();
        yield* play.expect(rowOf('digest-preview')).toBeAbsent();
      }),
    ),
  );

  it.live('a history none of the newest changes are in says so, and looks further back', () =>
    withConsole(
      '/apps/atlas/flags/new-ranking',
      (play) =>
        Effect.gen(function* () {
          const history = role('region', { name: 'History' });
          yield* play.expect(Locator.text('No recent changes.').pipe(inside(history))).toExist();
          yield* play.click(button('Look further back'));
          yield* play.expect(role('listitem').pipe(inside(history), first)).toExist();
          yield* play.expect(Locator.text('No recent changes.')).toBeAbsent();
        }),
      { amended: emptyFirstPage('flags') },
    ),
  );

  it.live("its history puts production's change back after a review, and a preview's at once", () =>
    withConsole('/apps/atlas/flags/new-ranking', (play) =>
      Effect.gen(function* () {
        const history = role('region', { name: 'History' });
        const changes = role('listitem').pipe(inside(history));
        const revert = button(/^Revert the change/);
        yield* play.expect(first(changes)).toHaveText(/prod.*25% → 50%/);
        yield* play.click(revert.pipe(inside(first(changes))));
        const dialog = review('Revert new-ranking');
        yield* play.click(confirmButton('Revert on prod').pipe(inside(dialog)));
        yield* play.expect(Locator.text('Reverted new-ranking on prod')).toExist();
        yield* play
          .expect(role('slider', { name: 'Rollout on prod' }))
          .toHaveAttribute('aria-valuetext', '25%');
        yield* play.expect(first(changes)).toHaveText(/50% → 25%/);
        // The preview's own.
        const preview = first(having(changes, Locator.text('pr-41')));
        yield* play.click(revert.pipe(inside(preview)));
        yield* play.expect(Locator.text('Reverted new-ranking on pr-41')).toExist();
        yield* play.expect(button('Undo')).toExist();
      }),
    ),
  );

  it.live("a flag the stage doesn't have says so, in the tab's title too", () =>
    withConsole('/apps/atlas/flags/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(role('heading', { name: 'No flag nope on prod' })).toExist();
        yield* play.expect(role('link', { name: 'All flags' })).toExist();
        expect(play.root.head().title).toMatch(/^Not found/);
      }),
    ),
  );

  it.live('one that could not be read keeps its name, and offers Retry', () =>
    withConsole(
      '/apps/atlas/flags/new-ranking',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(role('heading', { name: 'new-ranking' })).toExist();
          yield* play.expect(Locator.text('Couldn’t load new-ranking')).toExist();
          yield* play.expect(button('Retry')).toExist();
        }),
      { failing: /\/flags\?stage=prod/ },
    ),
  );
});
