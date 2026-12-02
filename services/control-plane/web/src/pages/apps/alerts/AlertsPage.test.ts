import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

/** The rule editor (a toast is a dialog too). */
const dialog = HtmlLocator.role('dialog', { name: 'New alert rule' });

describe('alerts', () => {
  it.live('a rule’s actions, the editor in a dialog, and deleting asks first', () =>
    withConsole('/apps/atlas/alerts?rule=a_jobs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('button', { name: 'Delete Refresh jobs failing' })).toExist();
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

        yield* play.click(HtmlLocator.role('button', { name: 'Delete Refresh jobs failing' }));
        const asked = HtmlLocator.role('alertdialog');
        yield* play.expect(asked).toHaveText(/Refresh jobs failing/);
        // Agreeing is a person's: the confirm button says so to an agent.
        yield* play.expect(confirmButton('Delete rule')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(asked)));
        yield* play.expect(asked).toBeAbsent();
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
        }),
    ),
  );
});
