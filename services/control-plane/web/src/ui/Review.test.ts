import { describe, expect, it, vi } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, failOnce, requested, withConsole } from '../testing/console.ts';

const button = (name: string) => HtmlLocator.role('button', { name });
const dialog = HtmlLocator.role('alertdialog');
const form = Locator.tag('form').pipe(Locator.inside(dialog));

describe('a review', () => {
  it.live("production's has its band, starts on Cancel, and no key confirms it", () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for 8c9jqmph'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Roll back to 8c9jqmph' }));
        yield* play
          .expect(Locator.className('review-band').pipe(Locator.inside(dialog)))
          .toHaveText(/^Production · serves \S+ · live traffic$/);
        // The dialog focuses what's marked so as it opens.
        yield* play.expect(button('Cancel').pipe(Locator.inside(dialog))).toHaveAttribute('autofocus', '');
        yield* play.expect(confirmButton('Roll back to 8c9jqmph on prod')).toExist();
        yield* play.submit(form);
        yield* play.expectIgnored();
        yield* play.keydown(form, 'Enter', { ctrl: true });
        yield* play.expectIgnored();
        expect(requested.some((url) => url.endsWith('/rollback'))).toBe(false);
        yield* play.expect(dialog).toExist();
      }),
    ),
  );

  it.live('on a touch screen too, focus starts on Cancel', () =>
    Effect.gen(function* () {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(hover: none)',
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      yield* withConsole('/apps/atlas/deployments', (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Actions for 8c9jqmph'));
          yield* play.click(HtmlLocator.role('menuitem', { name: 'Roll back to 8c9jqmph' }));
          yield* play.expect(button('Cancel').pipe(Locator.inside(dialog))).toHaveAttribute('autofocus', '');
        }),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals()))),
  );

  it.live("a preview's has no band, starts on what it does, and Ctrl+Enter confirms it", () =>
    withConsole('/apps/atlas/deployments?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for pr-41'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Destroy pr-41…' }));
        yield* play.expect(dialog).toExist();
        yield* play.expect(Locator.className('review-band')).toBeAbsent();
        yield* play.expect(confirmButton('Destroy pr-41')).toHaveAttribute('autofocus', '');
        failOnce(/\/stages\/pr-41$/);
        yield* play.keydown(form, 'Enter', { ctrl: true });
        // It stays open with what failed and why, where the press was.
        yield* play.expect(Locator.text('Couldn’t destroy pr-41').pipe(Locator.inside(dialog))).toExist();
        yield* play
          .expect(Locator.text('The platform ran into a problem').pipe(Locator.inside(dialog)))
          .toExist();
      }),
    ),
  );
});
