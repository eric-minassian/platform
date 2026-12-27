import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  answerHeld,
  confirmButton,
  currentRoute,
  holdAnswers,
  linksToNowhere,
  nothingLive,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const threshold = HtmlLocator.role('textbox', { name: /^Threshold/ });
const ruleName = HtmlLocator.role('textbox', { name: 'Rule name' });
const facts = Locator.className('item-facts');
const review = HtmlLocator.role('alertdialog', { name: /alert rule/ });
const history = HtmlLocator.role('region', { name: 'History' });

const rulesOf = '/apps/atlas/metrics?tab=rules';

describe('alert rules', () => {
  it.live('are listed firing first, each a link to its page, with what happened under them', () =>
    withConsole(rulesOf, (play) =>
      Effect.gen(function* () {
        yield* play.expect(link('Refresh jobs failing')).toExist();
        const names = Locator.all(play.root.container, link(/^(Refresh jobs|Requests failing|Search is)/));
        expect(names.map(Locator.textOf).slice(0, 3)).toEqual([
          'Refresh jobs failing',
          'Requests failing',
          'Search is slow',
        ]);
        yield* play
          .expect(link('Requests failing').pipe(Locator.inside(HtmlLocator.role('table'))))
          .toHaveAttribute('href', `${rulesOf}&rule=a_5xx`);
        yield* play
          .expect(HtmlLocator.role('row', { name: /Refresh jobs failing/ }))
          .toHaveText(/Firing.*Failed job runs of refresh above 3 in 15 min.*Email/);
        // The firing one's issue is a way on from the moment it fired.
        yield* play
          .expect(link('Open issue').pipe(Locator.inside(history)))
          .toHaveAttribute('href', '/apps/atlas/issues/alert%3Aa_jobs');
        // By the clock: a rule that fires on and off would say "14h ago" down the list.
        const times = Locator.all(
          play.root.container,
          Locator.className('moment').pipe(Locator.inside(history)),
        );
        expect(times.length).toBeGreaterThan(3);
        for (const time of times) expect(Locator.textOf(time)).toMatch(/^(\w+ \d+, )?\d\d:\d\d$/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('the filter finds a rule by its name or what it watches, and Clear filters brings all back', () =>
    withConsole(rulesOf, (play) =>
      Effect.gen(function* () {
        const filter = HtmlLocator.role('searchbox', { name: 'Filter rules' });
        yield* play.type(filter, '/api/search');
        yield* play.expect(link('Search is slow').pipe(Locator.inside(HtmlLocator.role('table')))).toExist();
        yield* play
          .expect(link('Requests failing').pipe(Locator.inside(HtmlLocator.role('table'))))
          .toBeAbsent();
        yield* play.type(filter, 'nothing like it');
        yield* play.expect(Locator.text('No rules match “nothing like it”')).toExist();
        yield* play.click(button('Clear filters'));
        yield* play
          .expect(link('Requests failing').pipe(Locator.inside(HtmlLocator.role('table'))))
          .toExist();
      }),
    ),
  );

  it.live('its preview says each time it would have fired, as its history does', () =>
    withConsole(rulesOf, (play) =>
      Effect.gen(function* () {
        yield* play.expect(link('Refresh jobs failing').pipe(Locator.inside(history))).toExist();
        const fired = Locator.all(
          play.root.container,
          HtmlLocator.role('listitem').pipe(Locator.inside(history)),
        )
          .map(Locator.textOf)
          .filter((text) => /Fired.*Refresh jobs failing/.test(text));
        yield* Effect.flatMap(Router.Router, (router) => router.navigate(`${rulesOf}&rule=a_jobs`));
        const firings = HtmlLocator.role('listitem').pipe(
          Locator.inside(HtmlLocator.role('list', { name: 'When it would have fired' })),
        );
        yield* play.expect(firings).toExist();
        expect(Locator.all(play.root.container, firings).length).toBe(fired.length);
        const often = fired.length === 2 ? 'twice' : `${fired.length} times`;
        yield* play.expect(Locator.text(`would have fired ${often}`)).toExist();
      }),
    ),
  );

  it.live('a change to one on prod is reviewed, with what it would have done, then saved', () =>
    withConsole(`${rulesOf}&rule=a_p95`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(facts).toHaveText(/^OK.*p95 latency of GET \/api\/search$/);
        yield* play.expect(button('Save rule')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(threshold, '300');
        yield* play.expect(HtmlLocator.role('img', { name: /Fires above 300ms\. Saved 600ms/ })).toExist();
        yield* play.click(button('Save rule'));
        yield* play.expect(review).toHaveText(/600ms.*300ms/);
        yield* play.expect(review).toHaveText(/Over the last 24 hours it would have fired \d+ times/);
        yield* play.click(confirmButton('Save rule on prod'));
        yield* play.expect(review).toBeAbsent();
        // It starts over: nothing has judged it by the new threshold yet.
        yield* play.expect(facts).toHaveText(/^Not checked yet/);
        yield* play.expect(button('Save rule')).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('when it would fire is only said once the windows it is over now are read', () =>
    withConsole(`${rulesOf}&rule=a_p95`, (play) =>
      Effect.gen(function* () {
        const preview = HtmlLocator.role('region', { name: 'Preview' });
        const said = HtmlLocator.role('status').pipe(Locator.inside(preview));
        const over = (minutes: number) =>
          HtmlLocator.role('button', { name: `${minutes} min` }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Over the last' })),
          );
        yield* play.expect(facts).toHaveText(/^OK/);
        yield* play.expect(said).toHaveText(/would (never )?have fired/);
        holdAnswers(/\/series\?/);
        yield* play.click(over(15));
        yield* play.expect(said).toBeAbsent();
        answerHeld();
        yield* play.expect(said).toHaveText(/would (never )?have fired/);
      }),
    ),
  );

  it.live("a threshold its unit can't take says so under the field, and isn't saved", () =>
    withConsole(`${rulesOf}&rule=a_5xx`, (play) =>
      Effect.gen(function* () {
        yield* play.type(threshold, '800');
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/between 0 and 100/);
        yield* play.expect(threshold).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(button('Save rule')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(threshold, 'ten');
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('A threshold is a number, like 2.5.');
      }),
    ),
  );

  it.live('a new one starts from a series, needs a name and a threshold, and opens once it is made', () =>
    withConsole(`${rulesOf}&stage=pr-41`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No alert rules on pr-41')).toExist();
        // Another stage's are a way there.
        yield* play.expect(link('prod has 3')).toHaveAttribute('href', rulesOf);
        yield* play
          .expect(link('New rule'))
          .toHaveAttribute('href', '/apps/atlas/metrics?stage=pr-41&tab=rules&new=true');
      }),
    ).pipe(
      Effect.andThen(
        withConsole(`${rulesOf}&stage=pr-41&new=true`, (play) =>
          Effect.gen(function* () {
            yield* play.expect(threshold).toHaveAttribute('disabled');
            yield* play.click(button('Choose a series'));
            yield* play.click(HtmlLocator.role('menuitem', { name: '5xx rate' }));
            // Enter on one that isn't finished goes to the first thing it needs.
            yield* play.type(threshold, '5');
            yield* play.keydown(threshold, 'Enter');
            yield* play.expect(ruleName).toBeFocused();
            yield* play.type(ruleName, 'Previews failing');
            expect(unnamedControls(play.root.container)).toEqual([]);
            // A preview's rule is made at once, without a review.
            yield* play.click(button('Create rule'));
            yield* play.expect(button('Pause')).toExist();
            const { search } = yield* currentRoute;
            expect(search).toMatchObject({ tab: 'rules' });
            expect(search).toHaveProperty('rule');
            expect(search).not.toHaveProperty('new');
            yield* play.expect(facts).toHaveText(/^Not checked yet/);
          }),
        ),
      ),
    ),
  );

  it.live('a stage with nothing live still has series to start one from', () =>
    withConsole(
      `${rulesOf}&stage=pr-41&new=true`,
      (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Choose a series'));
          yield* play.expect(HtmlLocator.role('menuitem', { name: '5xx rate' })).toExist();
        }),
      { amended: nothingLive('pr-41') },
    ),
  );

  it.live('a chart starts one on its own series, or opens the one that watches it', () => {
    const draft = {
      metric: 'rate_limit',
      stat: 'count',
      filter: { names: ['search-per-user'], outcome: 'denied' },
    };
    return withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('More for Rate limit search-per-user'));
        const starts = HtmlLocator.role('menuitem', { name: 'Alert on this…' });
        yield* play.expect(starts).toHaveAttribute('href', /[?&]draft=/);
        const href = Locator.all(play.root.container, starts).map((item) => item.attrs?.href)[0];
        expect(JSON.parse(new URL(String(href), 'http://console.test').searchParams.get('draft')!)).toEqual(
          draft,
        );
        yield* play.click(button('More for Runs of refresh'));
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: 'Edit alert rule' }))
          .toHaveAttribute('href', `${rulesOf}&rule=a_jobs`);
      }),
    ).pipe(
      Effect.andThen(
        withConsole(`${rulesOf}&draft=${encodeURIComponent(JSON.stringify(draft))}`, (play) =>
          Effect.gen(function* () {
            yield* play.expect(ruleName).toExist();
            yield* play.expect(facts).toHaveText(/^Not saved.*search-per-user/);
          }),
        ),
      ),
    );
  });

  it.live('pausing, resuming and deleting a rule on prod each ask first', () =>
    withConsole(`${rulesOf}&rule=a_jobs`, (play) =>
      Effect.gen(function* () {
        const asked = HtmlLocator.role('alertdialog');
        yield* play.expect(facts).toHaveText(/^Firing/);
        yield* play.click(button('Pause'));
        yield* play.expect(asked).toHaveText(/Refresh jobs failing.*its open issue closes/);
        yield* play.click(button('Cancel').pipe(Locator.inside(asked)));
        yield* play.expect(asked).toBeAbsent();
        yield* play.expect(facts).toHaveText(/^Firing/);
        yield* play.click(button('Pause'));
        yield* play.click(confirmButton('Pause rule on prod'));
        yield* play.expect(facts).toHaveText(/^Paused/);
        // What was reviewed isn't undone in one press.
        yield* play.expect(button('Undo')).toBeAbsent();
        yield* play.click(button('Resume'));
        yield* play.click(confirmButton('Resume rule on prod'));
        yield* play.expect(button('Pause')).toExist();

        yield* play.click(button('Delete'));
        yield* play.expect(asked).toHaveText(/Refresh jobs failing.*its open issue goes with it/);
        yield* play.click(button('Cancel').pipe(Locator.inside(asked)));
        yield* play.expect(asked).toBeAbsent();
        yield* play.click(button('Delete'));
        yield* play.click(confirmButton('Delete rule on prod'));
        yield* play.expect(HtmlLocator.role('table')).toExist();
        expect((yield* currentRoute).search).not.toHaveProperty('rule');
        yield* play
          .expect(link('Refresh jobs failing').pipe(Locator.inside(HtmlLocator.role('table'))))
          .toBeAbsent();
      }),
    ),
  );

  it.live("a link to a rule that's gone says so; one to another stage's leads there", () =>
    Effect.gen(function* () {
      yield* withConsole(`${rulesOf}&rule=a_gone`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { name: /No alert rule a_gone on prod/ })).toExist();
          yield* play.expect(link('All alert rules')).toHaveAttribute('href', rulesOf);
        }),
      );
      yield* withConsole(`${rulesOf}&rule=a_5xx&stage=pr-41`, (play) =>
        Effect.gen(function* () {
          yield* play
            .expect(Locator.text('Requests failing is a rule on prod. Each stage has its own.'))
            .toExist();
          yield* play.expect(link('Open it on prod')).toHaveAttribute('href', `${rulesOf}&rule=a_5xx`);
        }),
      );
    }),
  );

  it.live('the rules or their history failing says so where they would be, with Retry', () =>
    Effect.gen(function* () {
      yield* withConsole(
        rulesOf,
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(Locator.text('Couldn’t load the alert rules')).toExist();
            yield* play.expect(button('Retry')).toExist();
          }),
        { failing: /\/alerts\?|\/alerts$/ },
      );
      yield* withConsole(
        `${rulesOf}&rule=a_5xx`,
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(Locator.text('Couldn’t load the rule')).toExist();
            // A read that failed doesn't say the rule isn't there.
            yield* play.expect(Locator.text('Not found')).toBeAbsent();
          }),
        { failing: /\/alerts\?|\/alerts$/ },
      );
      yield* withConsole(
        rulesOf,
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(Locator.text('Couldn’t load the history')).toExist();
            yield* play.expect(HtmlLocator.role('row', { name: /Search is slow/ })).toExist();
          }),
        { failing: /\/alerts\/history/ },
      );
    }),
  );
});
