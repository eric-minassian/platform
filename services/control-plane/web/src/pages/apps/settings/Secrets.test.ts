import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, requested, unnamedControls, withConsole } from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const row = (name: string) => HtmlLocator.role('row', { name: new RegExp(`^${name}`) });
/** A secret's cell, which names its stage where the table is a list of cards. */
const cell = (name: string, stage: string) =>
  HtmlLocator.role('cell', { name: new RegExp(`^${stage}`) }).pipe(Locator.inside(row(name)));
const inForm = (name: string) => (locator: Locator.Locator) =>
  locator.pipe(Locator.inside(HtmlLocator.role('form', { name })));
const adding = inForm('Add a secret');
const nameField = adding(HtmlLocator.role('textbox', { name: 'Name' }));
const dialog = (name: string) => HtmlLocator.role('alertdialog', { name });

const SECRETS = '/apps/atlas/settings?tab=secrets';
const wrote = (name: string) => requested.filter((url) => url.includes(`/secrets/${name}`));

describe('secrets', () => {
  it.live('every secret with how it stands on each stage: set, by whom, shared, or missing', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        yield* play.expect(row('FEED_TOKEN')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.expect(cell('FEED_TOKEN', 'prod')).toHaveText(/Set\s*Shared · .+ by jo-marsh/);
        // On a narrow screen the name isn't broken at its hyphen.
        yield* play
          .expect(Locator.className('set-nowrap').pipe(Locator.inside(cell('FEED_TOKEN', 'prod'))))
          .toHaveText('by jo-marsh');
        // One of the stage's own doesn't say it's shared.
        yield* play.expect(cell('RANKING_KEY', 'prod')).toHaveText(/Set(?!Shared).+ by jo-marsh/);
        yield* play.expect(cell('RANKING_KEY', 'pr-41')).toHaveText(/Missing\s*Declared in plat\.config\.ts/);
        yield* play.expect(row('SENTRY_DSN')).toHaveText(/Not declared by any stage/);
        yield* play.expect(Locator.text('2 declared · 1 missing on a stage')).toExist();
      }),
    ),
  );

  it.live('a missing one is set where it’s missing, reviewed first, and its value goes with the form', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        const inSet = inForm('Set RANKING_KEY');
        yield* play.click(button('Set RANKING_KEY on pr-41'));
        const value = HtmlLocator.label('Value of RANKING_KEY');
        yield* play.expect(value).toBeFocused();
        yield* play.expect(value).toHaveAttribute('type', 'password');
        yield* play.expect(inSet(button('Review'))).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(value, 'rank-secret-1');
        yield* play.click(inSet(button('Review')));
        const review = dialog('Set RANKING_KEY on pr-41');
        yield* play.expect(review).toHaveText(/pr-41 only/);
        yield* play.expect(review).toHaveText(/Resolves the issue RANKING_KEY isn’t set on pr-41/);
        yield* play.expect(Locator.text('rank-secret-1')).toBeAbsent();
        yield* play.click(confirmButton('Set secret'));
        yield* play.expect(Locator.text('Set RANKING_KEY on pr-41')).toExist();
        yield* play.expect(review).toBeAbsent();
        yield* play.expect(value).toBeAbsent();
        yield* play.expect(cell('RANKING_KEY', 'pr-41')).toHaveText(/Set/);
        yield* play.expect(button('Replace RANKING_KEY on pr-41')).toBeFocused();
        expect(wrote('RANKING_KEY')).toEqual([expect.stringMatching(/stage=pr-41/)]);
        // The value goes in the body: never in an address.
        expect(requested.some((url) => url.includes('rank-secret-1'))).toBe(false);
      }),
    ),
  );

  it.live('replacing a value on prod has production’s band, and Cancel writes nothing', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Replace RANKING_KEY on prod'));
        yield* play.type(HtmlLocator.label('Value of RANKING_KEY'), 'v2');
        yield* play.click(inForm('Replace RANKING_KEY')(button('Review')));
        const review = dialog('Replace RANKING_KEY on prod');
        yield* play.expect(review).toHaveText(/^Production · serves atlas\.example\.com · live traffic/);
        yield* play.click(button('Cancel').pipe(Locator.inside(review)));
        yield* play.expect(review).toBeAbsent();
        expect(wrote('RANKING_KEY')).toEqual([]);
      }),
    ),
  );

  it.live('a shared value stays shared when it’s replaced', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Replace SENTRY_DSN on pr-41'));
        const inReplace = inForm('Replace SENTRY_DSN');
        yield* play
          .expect(inReplace(HtmlLocator.role('button', { name: 'Every stage' })))
          .toHaveAttribute('aria-pressed', 'true');
        yield* play.type(HtmlLocator.label('Value of SENTRY_DSN'), 'dsn-2');
        yield* play.click(inReplace(button('Review')));
        yield* play.click(confirmButton(/^Replace secret/));
        yield* play.expect(Locator.text('Replaced SENTRY_DSN for every stage')).toExist();
        expect(wrote('SENTRY_DSN')).toEqual([expect.stringMatching(/scope=shared/)]);
      }),
    ),
  );

  it.live('a new secret is named in capitals, and a bad name says why', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Add secret'));
        yield* play.expect(nameField).toBeFocused();
        yield* play.type(nameField, '1st-key');
        yield* play.type(adding(HtmlLocator.label('Value')), 'x');
        yield* play
          .expect(Locator.text('Capital letters, digits and underscores, starting with a letter; up to 64.'))
          .toExist();
        yield* play.expect(nameField).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(adding(button('Review'))).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(nameField, 'stripe_key');
        yield* play.expect(nameField).toHaveValue('STRIPE_KEY');
        yield* play.click(adding(button('pr-41')));
        yield* play.click(adding(button('Review')));
        yield* play.click(confirmButton('Set secret'));
        yield* play.expect(row('STRIPE_KEY')).toExist();
        yield* play.expect(nameField).toBeAbsent();
        yield* play.expect(button('Replace STRIPE_KEY on pr-41')).toBeFocused();
        expect(wrote('STRIPE_KEY')).toEqual([expect.stringMatching(/stage=pr-41/)]);
      }),
    ),
  );

  it.live('deleting a value takes its name typed, and says what the stage reads after', () =>
    withConsole(SECRETS, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Replace RANKING_KEY on prod'));
        yield* play.click(button('Delete this value'));
        const review = dialog('Delete RANKING_KEY on prod');
        yield* play.expect(review).toHaveText(/prod declares it: the code there finds nothing/);
        const confirm = confirmButton(/^Delete/).pipe(Locator.inside(review));
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.role('textbox').pipe(Locator.inside(review)), 'RANKING_KEY');
        yield* play.click(confirm);
        yield* play.expect(Locator.text('Deleted RANKING_KEY on prod')).toExist();
        yield* play.expect(cell('RANKING_KEY', 'prod')).toHaveText(/Missing/);
        yield* play.expect(button('Set RANKING_KEY on prod')).toBeFocused();
      }),
    ),
  );

  it.live('a stage whose secrets fail to load says so in its column; the others stay', () =>
    withConsole(
      SECRETS,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(cell('RANKING_KEY', 'prod')).toHaveText(/Set/);
          yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Couldn’t load the secrets of pr-41/);
          yield* play.expect(button('Retry')).toExist();
        }),
      { failing: /\/secrets\?stage=pr-41/ },
    ),
  );
});
