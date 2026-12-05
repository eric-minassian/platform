import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../../../queries/remembered.ts';
import {
  confirmButton,
  currentRoute,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

/** What a flag's page remembers of it, read back as its next load does. */
const seen = stageMemory(
  'flag',
  Schema.Struct({
    flag: Schema.Struct({ name: Schema.String, variants: Schema.optional(Schema.Array(Schema.String)) }),
    running: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    past: Schema.Finite,
  }),
);

/** The stage's flags as a flag's page or the Flags list last read them, by name. */
const listed = stageMemory('flags', Schema.Array(Schema.Struct({ name: Schema.String })));

/** A browser's storage, for the page to remember flags in. */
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

const row = (name: string) => HtmlLocator.role('row', { name });
const inRow = (name: string, locator: Locator.Locator) => locator.pipe(Locator.inside(row(name)));

describe('flags', () => {
  it.live('every flag with its switch, rules, exposures and experiment; a dropped one can be deleted', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        for (const name of ['new-ranking', 'source-health', 'search-layout', 'digest-preview'])
          yield* play.expect(HtmlLocator.role('link', { name })).toExist();
        yield* play.expect(inRow('digest-preview', Locator.text('Not declared'))).toExist();
        // A switch that can't be used says why, beside it.
        const held = inRow('digest-preview', HtmlLocator.role('switch', { name: 'digest-preview on' }));
        yield* play.expect(held).toHaveAttribute('data-disabled');
        yield* play.expect(held).toHaveAttribute('aria-describedby');
        yield* play.expect(inRow('digest-preview', Locator.text('Not served'))).toExist();
        yield* play.expect(inRow('search-layout', Locator.text('Held on by its experiment'))).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'Experiment running' })).toExist();
        for (const [role, name] of [
          ['switch', 'new-ranking on'],
          ['switch', 'search-layout on'],
          ['button', 'Actions for digest-preview'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // Delete waits in the dropped flag's menu, not as a button at rest in its row.
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Delete rules for digest-preview' }))
          .toBeAbsent();
        const menu = HtmlLocator.role('button', { name: 'Actions for digest-preview' });
        yield* play.click(menu);
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete rules…' }));
        const dialog = HtmlLocator.role('alertdialog', {
          name: 'Delete the rules for digest-preview on prod?',
        });
        yield* play.expect(dialog).toExist();
        yield* play.expect(confirmButton('Delete rules').pipe(Locator.inside(dialog))).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        // A declared flag has no menu: it would only repeat the row's links.
        yield* play.expect(HtmlLocator.role('button', { name: 'Actions for new-ranking' })).toBeAbsent();
        // Each link carries what shapes its flag's page, so the page is drawn in it from the first frame.
        yield* play
          .expect(HtmlLocator.role('link', { name: 'search-layout' }))
          .toHaveAttribute('href', /[?&]variants=list%2Ccards&held=x_layout(&|$)/);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'digest-preview' }))
          .toHaveAttribute('href', /[?&]declared=false(&|$)/);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'new-ranking' }))
          .toHaveAttribute('href', /flags\/new-ranking(\?stage=prod)?$/);
      }),
    ),
  );

  it.live("a switch's words open its row; the switch keeps its own click", () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        yield* play.click(inRow('new-ranking', HtmlLocator.role('switch', { name: 'new-ranking on' })));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Turn new-ranking off on prod?' });
        yield* play.expect(dialog).toExist();
        expect((yield* currentRoute)._tag).toBe('Flags');
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.click(inRow('search-layout', Locator.text('Held on by its experiment')));
        const route = yield* currentRoute;
        expect(route._tag).toBe('Flag');
        expect(route.params).toMatchObject({ flag: 'search-layout' });
      }),
    ),
  );

  it.live("deleting a dropped flag's rules takes its row, and the menu column with the last one", () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for digest-preview' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete rules…' }));
        yield* play.click(confirmButton('Delete rules'));
        yield* play.expect(Locator.text('Deleted the rules for digest-preview')).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'digest-preview' })).toBeAbsent();
        yield* play.expect(HtmlLocator.role('columnheader', { name: 'Actions' })).toBeAbsent();
      }),
    ),
  );

  it.live('turning a flag off asks first, saying what it does, and an agent finds the confirm marked', () =>
    withConsole('/apps/atlas/flags', (play) =>
      Effect.gen(function* () {
        const toggle = HtmlLocator.role('switch', { name: 'new-ranking on' });
        yield* play.expect(toggle).toBeChecked();
        yield* play.click(toggle);
        const dialog = HtmlLocator.role('alertdialog', { name: 'Turn new-ranking off on prod?' });
        yield* play
          .expect(Locator.text('Its rollout and overrides are kept').pipe(Locator.inside(dialog)))
          .toExist();
        // Asking changes nothing yet.
        yield* play.expect(toggle).toBeChecked();
        yield* play.click(confirmButton('Turn new-ranking off').pipe(Locator.inside(dialog)));
        yield* play.expect(Locator.text('new-ranking is off on prod')).toExist();
        yield* play.expect(toggle).toBeChecked(false);
        // The toast's Undo puts it back without asking again.
        yield* play.click(HtmlLocator.role('button', { name: 'Undo' }));
        yield* play.expect(Locator.text('Turned new-ranking back on')).toExist();
        yield* play.expect(toggle).toBeChecked();
      }),
    ),
  );
});

describe('flag', () => {
  it.live('rules change after a confirmation that says what changes', () =>
    withConsole('/apps/atlas/flags/new-ranking', (play) =>
      Effect.gen(function* () {
        const who = HtmlLocator.role('textbox', { name: 'Email or user hash' });
        yield* play.type(who, 'Ada@Example.com');
        yield* play.submit(who);
        yield* play.expect(Locator.text('ada@example.com')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Save rules' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Change the rules for new-ranking on prod?' });
        yield* play.expect(Locator.text('1 user pinned').pipe(Locator.inside(dialog))).toExist();
        yield* play.click(confirmButton('Save rules').pipe(Locator.inside(dialog)));
        yield* play.expect(Locator.text('Rules saved')).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Unpin ada@example.com' })).toExist();
        // Unpinning takes the button pressed with its row: focus goes back to the field.
        yield* play.click(HtmlLocator.role('button', { name: 'Unpin ada@example.com' }));
        yield* play.expect(who).toBeFocused();
      }),
    ),
  );

  it.live(
    'a running experiment shows each variant against the control, and stopping it asks what ships',
    () =>
      withConsole('/apps/atlas/flags/search-layout', (play) =>
        Effect.gen(function* () {
          // The experiment sets who gets what: its split in place of the rollout's controls, said
          // by its shares and variants (an experiment's id is a ULID when it was started here).
          const rules = HtmlLocator.role('region', { name: 'Rules' });
          yield* play
            .expect(Locator.text('Split 50/50').pipe(Locator.inside(rules)))
            .toHaveText('Split 50/50 between list and cards');
          yield* play.expect(Locator.text('Set by its running experiment')).toExist();
          yield* play.expect(HtmlLocator.role('spinbutton', { name: 'Rollout' })).toBeAbsent();
          const experiments = HtmlLocator.role('region', { name: 'Experiments' });
          const table = HtmlLocator.role('table').pipe(Locator.inside(experiments));
          yield* play.expect(table).toExist();
          for (const header of [
            'Exposed',
            'Converted',
            'Rate',
            'Lift',
            '95% interval, pts',
            'Chance to beat control',
          ])
            yield* play
              .expect(HtmlLocator.role('columnheader', { name: header }).pipe(Locator.inside(table)))
              .toExist();
          yield* play.expect(Locator.text('Control', { exact: true }).pipe(Locator.inside(table))).toExist();
          // Its results came with the list: none of their own.
          expect(requested.filter((u) => u.includes('/experiments/x_layout'))).toEqual([]);
          // One runs at a time: no starting another.
          yield* play.expect(HtmlLocator.role('button', { name: 'Start experiment' })).toBeAbsent();
          yield* play.click(HtmlLocator.role('button', { name: 'Stop experiment' }));
          const dialog = HtmlLocator.role('alertdialog', { name: 'Stop the experiment on search-layout?' });
          yield* play
            .expect(Locator.text('Results stay on this page.').pipe(Locator.inside(dialog)))
            .toHaveText('Results stay on this page. After stopping, search-layout:');
          yield* play.expect(HtmlLocator.role('radio').pipe(Locator.inside(dialog))).toHaveCount(3);
          // Decided: stopping ships the winner unless told otherwise.
          yield* play.expect(HtmlLocator.role('radio', { name: /Ships cards/ })).toBeChecked();
          yield* play.expect(confirmButton('Stop and ship cards').pipe(Locator.inside(dialog))).toExist();
          yield* play.click(HtmlLocator.role('radio', { name: /^Turns off/ }));
          yield* play.expect(confirmButton('Stop and turn off').pipe(Locator.inside(dialog))).toExist();
        }),
      ),
  );

  it.live(
    "one the live deployment dropped shows its kept rules in controls that can't change them, and can be deleted",
    () =>
      withConsole('/apps/atlas/flags/digest-preview', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Not declared')).toExist();
          const rules = HtmlLocator.role('region', { name: 'Rules' });
          yield* play
            .expect(Locator.text('Not served: everyone gets false.').pipe(Locator.inside(rules)))
            .toExist();
          yield* play.expect(Locator.text('ada@example.com').pipe(Locator.inside(rules))).toExist();
          yield* play
            .expect(Locator.text('Kept until you delete them.').pipe(Locator.inside(rules)))
            .toExist();
          // The same controls as a declared flag's, holding its kept rules, off.
          yield* play
            .expect(HtmlLocator.role('spinbutton', { name: 'Rollout' }).pipe(Locator.inside(rules)))
            .toHaveAttribute('disabled', '');
          yield* play
            .expect(HtmlLocator.role('textbox', { name: 'Email or user hash' }).pipe(Locator.inside(rules)))
            .toHaveAttribute('disabled', '');
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Save rules' }).pipe(Locator.inside(rules)))
            .toHaveAttribute('aria-disabled', 'true');
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Delete rules for digest-preview' }))
            .toExist();
          // Nothing can run on it: Start is off, and the empty card says why.
          yield* play.expect(HtmlLocator.role('heading', { name: 'Experiments' })).toExist();
          yield* play.expect(Locator.text('Only a declared flag can run one.')).toExist();
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Start experiment' }))
            .toHaveAttribute('aria-disabled', 'true');
        }),
      ),
  );

  it.live('starting an experiment takes a goal, a split and a rollout, and a person', () =>
    withConsole('/apps/atlas/flags/source-health', (play) =>
      Effect.gen(function* () {
        // Its stopped experiment stays listed.
        yield* play.expect(HtmlLocator.role('heading', { name: 'Past experiments' })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Start experiment' }));
        const dialog = HtmlLocator.role('dialog');
        for (const [role, name] of [
          ['combobox', 'Goal'],
          ['spinbutton', 'Weight of false'],
          ['spinbutton', 'Weight of true'],
          ['spinbutton', 'In the experiment'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name }).pipe(Locator.inside(dialog))).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        const start = HtmlLocator.role('button', { name: 'Start experiment' }).pipe(Locator.inside(dialog));
        // Enter before it's ready says what's missing and goes to it.
        yield* play.expect(start).toHaveAttribute('aria-describedby');
        yield* play.expect(Locator.text('Needs a goal.').pipe(Locator.inside(dialog))).toExist();
        yield* play.submit(Locator.tag('form').pipe(Locator.inside(dialog)));
        yield* play.expect(HtmlLocator.role('combobox', { name: 'Goal' })).toBeFocused();
        yield* play.click(HtmlLocator.role('combobox', { name: 'Goal' }));
        yield* play.click(HtmlLocator.role('option', { name: 'item.saved' }));
        yield* play.expect(Locator.text('Needs a goal.').pipe(Locator.inside(dialog))).toBeAbsent();
        yield* play.expect(start).toHaveAttribute('data-agent-confirm', 'Start experiment');
        yield* play.click(start);
        // Named by its flag, not by its id.
        yield* play.expect(Locator.text('Started an experiment on source-health')).toExist();
        expect((yield* currentRoute).search).toHaveProperty('experiment');
        yield* play.expect(HtmlLocator.role('button', { name: 'Stop experiment' })).toExist();
      }),
    ),
  );

  it.live('a running experiment holds the rollout: its split, and a way to it that marks its arrival', () =>
    withConsole('/apps/atlas/flags/search-layout', (play) =>
      Effect.gen(function* () {
        const rollout = HtmlLocator.role('region', { name: 'Rollout' });
        yield* play.expect(rollout).toHaveText(/Split 50\/50 between list and cards/);
        // Its goal, who started it and its share are the Experiments card's subtitle, said once.
        yield* play.expect(Locator.text('Goal item.saved').pipe(Locator.inside(rollout))).toBeAbsent();
        yield* play.expect(Locator.text('of users and sessions').pipe(Locator.inside(rollout))).toBeAbsent();
        const card = HtmlLocator.role('region', { name: /^Experiments/ });
        yield* play.expect(card).toHaveText(/Goal item\.saved · started .+ ago by demo/);
        yield* play.click(
          HtmlLocator.role('button', { name: 'View experiment' }).pipe(Locator.inside(rollout)),
        );
        yield* play.expect(card).toBeFocused();
        yield* play.expect(card).toHaveAttribute('data-landing');
      }),
    ),
  );

  it.live(
    "a flag's page remembers its variants and experiment, so its next load is drawn in that shape",
    () => {
      storage();
      return withConsole('/apps/atlas/flags/search-layout', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('button', { name: 'Stop experiment' })).toExist();
          const flag = seen.read('atlas/prod/search-layout');
          expect(flag?.flag).toMatchObject({ name: 'search-layout', variants: ['list', 'cards'] });
          expect(flag?.running?.id).toBe('x_layout');
          expect(flag?.past).toBe(0);
          // Another flag is its own.
          expect(seen.read('atlas/prod/new-ranking')).toBeNull();
        }),
      );
    },
  );

  it.live(
    "a flag's page remembers the stage's flags, so a link to one it doesn't have loads as a header only",
    () => {
      storage();
      return withConsole('/apps/atlas/flags/checkout-v2', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('No flag checkout-v2 on prod')).toExist();
          const names = listed.read('atlas/prod')?.map((flag) => flag.name);
          expect(names).toContain('new-ranking');
          expect(names).not.toContain('checkout-v2');
        }),
      );
    },
  );

  it.live("a flag the stage doesn't have says so, in the tab's title too", () =>
    withConsole('/apps/atlas/flags/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No flag nope on prod')).toExist();
        expect(play.root.head().title).toBe('Not found · atlas · Platform');
      }),
    ),
  );
});
