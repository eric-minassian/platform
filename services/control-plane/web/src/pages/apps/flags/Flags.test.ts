import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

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
          ['button', 'Delete digest-preview'],
        ] as const)
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Delete digest-preview' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Delete digest-preview’s rules on prod?' });
        yield* play.expect(dialog).toExist();
        yield* play.expect(confirmButton('Delete rules').pipe(Locator.inside(dialog))).toExist();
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
        const dialog = HtmlLocator.role('alertdialog', { name: 'Change new-ranking’s rules on prod?' });
        yield* play.expect(Locator.text('1 user pinned').pipe(Locator.inside(dialog))).toExist();
        yield* play.click(confirmButton('Save rules').pipe(Locator.inside(dialog)));
        yield* play.expect(Locator.text('Saved new-ranking’s rules')).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Unpin ada@example.com' })).toExist();
      }),
    ),
  );

  it.live(
    'a running experiment shows each variant against the control, and stopping it asks what ships',
    () =>
      withConsole('/apps/atlas/flags/search-layout', (play) =>
        Effect.gen(function* () {
          // The experiment sets who gets what: one line in place of the rollout's controls.
          const rules = HtmlLocator.role('region', { name: 'Rules' });
          yield* play
            .expect(Locator.text('Split by').pipe(Locator.inside(rules)))
            .toHaveText('Split by x_layout: list 50 · cards 50');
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
          const dialog = HtmlLocator.role('alertdialog', { name: 'Stop x_layout?' });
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
    'one the live deployment dropped shows its kept rules without editing them, and can be deleted',
    () =>
      withConsole('/apps/atlas/flags/digest-preview', (play) =>
        Effect.gen(function* () {
          const rules = HtmlLocator.role('region', { name: 'Rules' });
          yield* play.expect(Locator.text('10% get true').pipe(Locator.inside(rules))).toExist();
          yield* play.expect(Locator.text('ada@example.com').pipe(Locator.inside(rules))).toExist();
          for (const role of ['spinbutton', 'textbox', 'button', 'combobox'] as const)
            yield* play.expect(HtmlLocator.role(role).pipe(Locator.inside(rules))).toBeAbsent();
          yield* play.expect(HtmlLocator.role('button', { name: 'Delete digest-preview' })).toExist();
          // Nothing can run on it: one line in the Experiments panel says so.
          yield* play.expect(HtmlLocator.role('heading', { name: 'Experiments' })).toExist();
          yield* play.expect(Locator.text('Only a declared flag can run one.')).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Start experiment' })).toBeAbsent();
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
        yield* play.click(HtmlLocator.role('combobox', { name: 'Goal' }));
        yield* play.click(HtmlLocator.role('option', { name: 'item.saved' }));
        const start = HtmlLocator.role('button', { name: 'Start experiment' }).pipe(Locator.inside(dialog));
        yield* play.expect(start).toHaveAttribute('data-agent-confirm', 'Start experiment');
        yield* play.click(start);
        yield* play.expect(Locator.text('on source-health')).toHaveText(/^Started \S+ on source-health$/);
        expect((yield* currentRoute).search).toHaveProperty('experiment');
        yield* play.expect(HtmlLocator.role('button', { name: 'Stop experiment' })).toExist();
      }),
    ),
  );
});
