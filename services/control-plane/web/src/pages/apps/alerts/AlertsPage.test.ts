import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { stageMemory } from '../../../queries/remembered.ts';
import { confirmButton, currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

/** The rule editor (a toast is a dialog too). */
const dialog = HtmlLocator.role('dialog', { name: 'New alert rule' });

/** What the page remembers of each stage's rules, read back as its next load does. */
const remembered = stageMemory(
  'alerts',
  Schema.Struct({
    count: Schema.Finite,
    rows: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, summary: Schema.String })),
    empty: Schema.String,
  }),
);

/** What the History card remembers of each stage, read back as its next load does. */
const history = stageMemory('alert-history', Schema.Struct({ events: Schema.Finite, days: Schema.Finite }));

/** A browser's storage, for the page to remember stages in. */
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

describe('alerts', () => {
  it.live("a rule's actions, the editor in a dialog, and deleting asks first", () =>
    withConsole('/apps/atlas/alerts?rule=a_jobs', (play) =>
      Effect.gen(function* () {
        // Pause and Edit are named at every width; Delete waits in the ··· menu, named there.
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Actions for Refresh jobs failing' }))
          .toExist();
        for (const name of ['New rule', 'Pause', 'Edit']) {
          yield* play.expect(HtmlLocator.role('button', { name })).toExist();
        }
        yield* play.expect(HtmlLocator.role('link', { name: 'Requests failing' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);

        yield* play.click(HtmlLocator.role('button', { name: 'New rule' }));
        yield* play
          .expect(HtmlLocator.role('spinbutton', { name: 'Threshold' }).pipe(Locator.inside(dialog)))
          .toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();

        const menu = HtmlLocator.role('button', { name: 'Actions for Refresh jobs failing' });
        yield* play.click(menu);
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete rule…' }));
        const asked = HtmlLocator.role('alertdialog');
        yield* play.expect(asked).toHaveText(/Refresh jobs failing/);
        // Agreeing is a person's: the confirm button says so to an agent.
        yield* play.expect(confirmButton('Delete rule')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(asked)));
        yield* play.expect(asked).toBeAbsent();
      }),
    ),
  );

  it.live('deleting a rule selects the one listed beside it', () =>
    withConsole('/apps/atlas/alerts?rule=a_jobs', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for Refresh jobs failing' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete rule…' }));
        yield* play.click(confirmButton('Delete rule'));
        yield* play.expect(Locator.text('Deleted Refresh jobs failing')).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'Refresh jobs failing' })).toBeAbsent();
        const route = yield* currentRoute;
        expect(route._tag === 'Alerts' ? route.search.rule : undefined).toMatch(/^a_(5xx|p95)$/);
        yield* play
          .expect(HtmlLocator.role('row').pipe(Locator.and(Locator.attr('aria-selected', 'true'))))
          .toExist();
      }),
    ),
  );

  it.live('Enter on an unfinished rule goes to the first thing it needs', () =>
    withConsole('/apps/atlas/alerts', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'New rule' }));
        const form = Locator.tag('form').pipe(Locator.inside(dialog));
        const name = HtmlLocator.role('textbox', { name: 'Name' }).pipe(Locator.inside(dialog));
        const threshold = HtmlLocator.role('spinbutton', { name: 'Threshold' }).pipe(Locator.inside(dialog));
        yield* play.focus(threshold);
        yield* play.submit(form);
        yield* play.expect(name).toBeFocused();
        yield* play.type(name, 'Slow everywhere');
        yield* play.submit(form);
        yield* play.expect(threshold).toBeFocused();
        yield* play.expect(dialog).toExist();
      }),
    ),
  );

  it.live('Create alert on a chart opens a new rule on its query, and saving opens the rule', () =>
    withConsole(
      `/apps/atlas/alerts?draft=${encodeURIComponent(JSON.stringify({ metric: 'latency', stat: 'p95' }))}`,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(dialog).toExist();
          yield* play
            .expect(HtmlLocator.role('combobox', { name: 'Metric of a' }).pipe(Locator.inside(dialog)))
            .toHaveText(/Latency/);
          yield* play
            .expect(HtmlLocator.role('combobox', { name: 'Statistic of a' }).pipe(Locator.inside(dialog)))
            .toHaveText(/p95/);
          yield* play.expect(HtmlLocator.role('region', { name: 'Preview' })).toExist();
          yield* play.type(HtmlLocator.role('textbox', { name: 'Name' }), 'Slow everywhere');
          yield* play.type(HtmlLocator.role('spinbutton', { name: 'Threshold' }), '800');
          yield* play
            .expect(
              HtmlLocator.role('status').pipe(
                Locator.inside(HtmlLocator.role('region', { name: 'Preview' })),
              ),
            )
            .toHaveText(/^It would (not have fired|have fired)/);
          yield* play.submit(Locator.tag('form').pipe(Locator.inside(dialog)));
          yield* play.expect(dialog).toBeAbsent();
          const route = yield* currentRoute;
          expect(route.search).not.toHaveProperty('draft');
          expect(route.search).toHaveProperty('rule');
          yield* play.expect(HtmlLocator.role('link', { name: 'Slow everywhere' })).toExist();
          // Its row takes focus, selected, where a keyboard picks up from.
          yield* play.expect(HtmlLocator.role('row', { name: /Slow everywhere/ })).toBeFocused();
          yield* play
            .expect(HtmlLocator.role('row', { name: /Slow everywhere/ }))
            .toHaveAttribute('aria-selected', 'true');
        }),
    ),
  );

  it.live('a rule row opens on a click anywhere in it, or Enter or Space on it', () =>
    withConsole('/apps/atlas/alerts?rule=a_jobs', (play) =>
      Effect.gen(function* () {
        // A row's name starts with its state, then the rule's.
        const row = (name: RegExp) => HtmlLocator.role('row', { name });
        yield* play.expect(row(/Requests failing/)).toHaveAttribute('tabindex', '0');
        yield* play.keydown(row(/Requests failing/), 'Enter');
        yield* play.expect(row(/Requests failing/)).toHaveAttribute('aria-selected', 'true');
        yield* play.keydown(row(/Search is slow/), ' ');
        yield* play.expect(row(/Search is slow/)).toHaveAttribute('aria-selected', 'true');
        // Its state's cell, away from the name's link.
        yield* play.click(
          Locator.text('Firing', { exact: true }).pipe(Locator.inside(row(/Refresh jobs failing/))),
        );
        yield* play.expect(row(/Refresh jobs failing/)).toHaveAttribute('aria-selected', 'true');
        const route = yield* currentRoute;
        expect(route._tag === 'Alerts' ? route.search.rule : undefined).toBe('a_jobs');
      }),
    ),
  );

  it.live("a link to a rule that's gone says so in the rule's place, and leaves the URL", () =>
    withConsole('/apps/atlas/alerts?rule=ar_gone000000', (play) =>
      Effect.gen(function* () {
        const rule = HtmlLocator.role('region', { name: 'Alert rule' });
        yield* play.expect(Locator.text('No rule to show').pipe(Locator.inside(rule))).toExist();
        yield* play.expect(Locator.text('That rule no longer exists.').pipe(Locator.inside(rule))).toExist();
        const route = yield* currentRoute;
        expect(route.search).not.toHaveProperty('rule');
        // Another rule picked takes the place.
        const row = HtmlLocator.role('row', { name: /Search is slow/ });
        yield* play.keydown(row, 'Enter');
        yield* play.expect(row).toHaveAttribute('aria-selected', 'true');
        yield* play.expect(Locator.text('That rule no longer exists.')).toBeAbsent();
      }),
    ),
  );

  it.live("a link to another stage's rule names its stage, with a link to it there", () =>
    withConsole('/apps/atlas/alerts?stage=pr-41&rule=a_jobs', (play) =>
      Effect.gen(function* () {
        const rule = HtmlLocator.role('region', { name: 'Alert rule' });
        yield* play.expect(Locator.text('No rule to show').pipe(Locator.inside(rule))).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'prod' }).pipe(Locator.inside(rule)))
          .toHaveAttribute('href', /^\/apps\/atlas\/alerts\?(.*&)?rule=a_jobs/);
        const route = yield* currentRoute;
        expect(route.search).not.toHaveProperty('rule');
      }),
    ),
  );

  it.live("the rules failing: the message where they'd be, the open rule's room kept quietly", () =>
    withConsole(
      '/apps/atlas/alerts',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('1000 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the alert rules")).toExist();
          // Under the table's header, where the first row would be.
          const rules = HtmlLocator.role('region', { name: 'Alert rules' });
          yield* play
            .expect(Locator.text("Couldn't load the alert rules").pipe(Locator.inside(rules)))
            .toExist();
          yield* play
            .expect(HtmlLocator.role('columnheader', { name: 'Rule' }).pipe(Locator.inside(rules)))
            .toExist();
          // The layout its loading drew: the rule's frame, with one quiet line (the rules' card says
          // it once), and History beside it rather than across the page.
          const rule = HtmlLocator.role('region', { name: 'Alert rule' });
          yield* play.expect(rule).toHaveAttribute('aria-busy', false);
          yield* play.expect(rule).toHaveText(/Rule details show once the rules load/);
          yield* play.expect(Locator.text('No rule to show')).toBeAbsent();
          yield* play.expect(Locator.text('Retry').pipe(Locator.inside(rule))).toBeAbsent();
          yield* play.expect(Locator.className('alerts-detail-alone')).toBeAbsent();
          expect(Locator.all(play.root.container, Locator.text('Retry'))).toHaveLength(1);
          // Without their rules, the changes still read in their units, never as raw numbers.
          const changes = HtmlLocator.role('list', { name: 'State changes' });
          yield* play.expect(changes).toHaveText(/ms \(threshold 600ms\)/);
          yield* play.expect(changes).toHaveText(/% \(threshold 2\.5%\)/);
        }),
      { failing: /\/apps\/atlas\/alerts$/ },
    ),
  );

  it.live("a threshold outside its unit's range says so under the field and isn't saved", () =>
    withConsole('/apps/atlas/alerts', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'New rule' }));
        const threshold = HtmlLocator.role('spinbutton', { name: 'Threshold' }).pipe(Locator.inside(dialog));
        yield* play.type(
          HtmlLocator.role('textbox', { name: 'Name' }).pipe(Locator.inside(dialog)),
          'Errors',
        );
        // The default series is the 5xx rate: a percentage.
        yield* play.type(threshold, '500');
        yield* play.expect(threshold).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(Locator.text('Between 0 and 100').pipe(Locator.inside(dialog))).toExist();
        yield* play.expect(Locator.text('Percent, 0 to 100').pipe(Locator.inside(dialog))).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Create rule' }))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(Locator.text('Needs a threshold between 0 and 100.')).toExist();
        // The preview says what it waits for, not that no threshold is set.
        yield* play
          .expect(
            Locator.text('A threshold between 0 and 100 shows where it fires.').pipe(Locator.inside(dialog)),
          )
          .toExist();
        // Enter goes back to it, as to a missing field, and saves nothing.
        yield* play.focus(HtmlLocator.role('textbox', { name: 'Name' }).pipe(Locator.inside(dialog)));
        yield* play.submit(Locator.tag('form').pipe(Locator.inside(dialog)));
        yield* play.expect(threshold).toBeFocused();
        yield* play.expect(dialog).toExist();
        yield* play.type(threshold, '5');
        yield* play.expect(threshold).toHaveAttribute('aria-invalid', false);
        yield* play.expect(Locator.text('Percent, 0 to 100').pipe(Locator.inside(dialog))).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Create rule' }))
          .toHaveAttribute('aria-disabled', false);
      }),
    ),
  );

  it.live('what the rules table listed is remembered, so the next load holds its rows', () => {
    storage();
    return withConsole('/apps/atlas/alerts', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'Search is slow' })).toExist();
        const listed = remembered.read('atlas/prod');
        expect(listed?.count).toBe(3);
        // Firing first, as the table lists them, with the words that set each row's height.
        expect(listed?.rows[0]).toMatchObject({ id: 'a_jobs', name: 'Refresh jobs failing' });
        expect(listed?.rows.map((r) => r.name)).toEqual(
          expect.arrayContaining(['Requests failing', 'Search is slow']),
        );
        expect(listed?.rows[0]?.summary).toMatch(/above 3 over 15 minutes$/);
      }),
    );
  });

  it.live('History remembers how many changes it listed, and their days, so its next load holds them', () => {
    storage();
    return withConsole('/apps/atlas/alerts', (play) =>
      Effect.gen(function* () {
        const changes = HtmlLocator.role('list', { name: 'State changes' });
        yield* play.expect(changes).toExist();
        const listed = Locator.all(
          play.root.container,
          HtmlLocator.role('listitem').pipe(Locator.inside(changes)),
        );
        const kept = history.read('atlas/prod');
        expect(kept?.events).toBeGreaterThan(0);
        // The days' rows are hidden from the list's items: the changes are what it lists.
        expect(kept?.events).toBe(Math.min(12, listed.length));
      }),
    );
  });

  it.live('a stage without rules says which stages have them, and is remembered empty', () => {
    storage();
    return withConsole('/apps/atlas/alerts?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No alert rules on pr-41')).toExist();
        // A first visit drew the open rule's column: it keeps its room, one quiet line saying there's
        // none, not a second empty state.
        const rule = HtmlLocator.role('region', { name: 'Alert rule' });
        yield* play.expect(Locator.text('No rule to show').pipe(Locator.inside(rule))).toExist();
        yield* play.expect(Locator.className('empty').pipe(Locator.inside(rule))).toBeAbsent();
        yield* play.expect(Locator.className('alerts-detail-alone')).toBeAbsent();
        const card = HtmlLocator.role('region', { name: 'Alert rules' });
        // The stage with rules is a way there; the line names the header's New rule, not a second one.
        yield* play.expect(card).toHaveText(/Each stage has its own rules; prod has 3\. .+, or New rule\./);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'prod has 3' }).pipe(Locator.inside(card)))
          .toHaveAttribute('href', '/apps/atlas/alerts');
        yield* play
          .expect(HtmlLocator.role('button', { name: 'New rule' }).pipe(Locator.inside(card)))
          .toBeAbsent();
        // The header says the same on every stage, so it never changes as the rules come in.
        yield* play.expect(Locator.text('Rules are checked every minute on pr-41.')).toExist();
        // Its line as the next load draws it.
        expect(remembered.read('atlas/pr-41')).toMatchObject({
          count: 0,
          rows: [],
          empty: "Each stage has its own rules; prod has 3. Start one from a chart's ⋯ menu, or New rule.",
        });
      }),
    );
  });

  it.live('a stage remembered without rules is drawn without the open rule, from the start', () => {
    storage();
    Effect.runSync(
      Effect.all([
        remembered.write('atlas/pr-41', { count: 0, rows: [], empty: 'Each stage has its own rules.' }),
        history.write('atlas/pr-41', { events: 0, days: 0 }),
      ]),
    );
    return withConsole('/apps/atlas/alerts?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className('alerts-detail-alone')).toExist();
        yield* play.expect(Locator.text('No alert rules on pr-41')).toExist();
        yield* play.expect(Locator.className('alerts-detail-alone')).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Alert rule' })).toBeAbsent();
        // The page's one card: why, and a way to the stage with rules; the header's New rule is the
        // only one. No history: there were no changes.
        const card = HtmlLocator.role('region', { name: 'Alert rules' });
        yield* play
          .expect(HtmlLocator.role('link', { name: 'prod has 3' }).pipe(Locator.inside(card)))
          .toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'New rule' }).pipe(Locator.inside(card)))
          .toBeAbsent();
        yield* play.expect(HtmlLocator.role('region', { name: 'History' })).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'New rule' }));
        yield* play.expect(dialog).toExist();
      }),
    );
  });
});
