import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, requested, unnamedControls, withConsole } from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const addForm = HtmlLocator.role('form', { name: 'Add secret' });
const inAdd = (locator: ReturnType<typeof HtmlLocator.role>) => locator.pipe(Locator.inside(addForm));
const nameField = inAdd(HtmlLocator.role('textbox', { name: 'Name' }));
const valueField = HtmlLocator.label('Value').pipe(Locator.inside(addForm));
const save = inAdd(button('Save'));

describe('secrets', () => {
  it.live("the add form, the missing secret, and each row's actions", () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.expect(button('Set RANKING_KEY')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['textbox', 'Name'],
          ['radiogroup', 'Applies to'],
          ['radio', 'All stages'],
          ['radio', 'Only prod'],
          ['button', 'Show value'],
          ['button', 'Actions for FEED_TOKEN'],
          ['button', 'Set RANKING_KEY'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        // A value is typed masked, and Save waits for a name and a value.
        yield* play.expect(valueField).toHaveAttribute('type', 'password');
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        // The declared secret nobody set says so in its own row: missing, and where it's declared.
        yield* play
          .expect(HtmlLocator.role('row', { name: /RANKING_KEY/ }))
          .toHaveText(/RANKING_KEY\s*Declared in plat\.config\.ts.*Missing/);
        yield* play.expect(Locator.text('declares a secret')).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('row', { name: /SENTRY_DSN/ }))
          .toHaveText(/Not declared.*All stages/);
      }),
    ),
  );

  it.live('a secret added in the form is named in capitals, saved for all stages, and the form clears', () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.type(nameField, 'stripe_key');
        yield* play.expect(nameField).toHaveValue('STRIPE_KEY');
        yield* play.type(valueField, 'sk_live_1');
        yield* play.click(inAdd(button('Show value')));
        yield* play.expect(valueField).toHaveAttribute('type', 'text');
        yield* play.expect(inAdd(button('Hide value'))).toHaveAttribute('aria-pressed', 'true');
        yield* play.click(save);
        yield* play.expect(Locator.text('Saved STRIPE_KEY for all stages')).toExist();
        expect(requested).toContainEqual(
          expect.stringMatching(/\/v1\/apps\/atlas\/secrets\/STRIPE_KEY\?.*scope=shared/),
        );
        // The form stops holding the value once it's saved.
        yield* play.expect(nameField).toHaveValue('');
        yield* play.expect(valueField).toHaveValue('');
      }),
    ),
  );

  it.live('a name that breaks the rules says why, and Save stays off', () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.type(nameField, '1st-key');
        yield* play.type(valueField, 'x');
        yield* play
          .expect(Locator.text('Capital letters, digits and underscores, starting with a letter; up to 64.'))
          .toExist();
        yield* play.expect(nameField).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('a declared secret is set from its row, for the stage alone if asked', () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Set RANKING_KEY'));
        const dialog = HtmlLocator.role('dialog', { name: 'Set RANKING_KEY' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(button('Save').pipe(Locator.inside(dialog)))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.label('Value').pipe(Locator.inside(dialog)), 'rank-1');
        yield* play.click(HtmlLocator.role('radio', { name: 'Only prod' }).pipe(Locator.inside(dialog)));
        yield* play.click(button('Save').pipe(Locator.inside(dialog)));
        yield* play.expect(Locator.text('Saved RANKING_KEY for prod')).toExist();
        yield* play.expect(dialog).toBeAbsent();
        // Without a scope, the API sets the stage's own value.
        const put = requested.find((url) => url.includes('/secrets/RANKING_KEY'));
        expect(put).toMatch(/stage=prod/);
        expect(put).not.toMatch(/scope=/);
      }),
    ),
  );

  it.live('deleting one asks a person first, saying what the stage reads instead', () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for FEED_TOKEN'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Delete' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Delete FEED_TOKEN?' });
        yield* play.expect(dialog).toHaveText(/prod reads the shared FEED_TOKEN instead, if there is one\./);
        yield* play.click(confirmButton('Delete secret'));
        yield* play.expect(Locator.text('Deleted FEED_TOKEN')).toExist();
        yield* play.expect(dialog).toBeAbsent();
      }),
    ),
  );

  it.live('replacing a value keeps its scope, and says where it applies', () =>
    withConsole('/apps/atlas/secrets', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Actions for SENTRY_DSN'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Replace value' }));
        const dialog = HtmlLocator.role('dialog', { name: 'Replace SENTRY_DSN' });
        yield* play
          .expect(dialog)
          .toHaveText(/Applies to all stages\. The value can't be read back once it's saved\./);
        yield* play
          .expect(HtmlLocator.role('radiogroup', { name: 'Applies to' }).pipe(Locator.inside(dialog)))
          .toBeAbsent();
      }),
    ),
  );
});
