import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { confirmButton, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('email', () => {
  it.live('removing a suppressed address asks first, naming it', () =>
    withConsole('/apps/inbox/email', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('button', { name: 'Remove bounced@example.net' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const name of ['Delivery', 'Suppression list']) {
          yield* play.expect(HtmlLocator.role('heading', { name })).toExist();
        }
        yield* play.click(HtmlLocator.role('button', { name: 'Remove bounced@example.net' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Remove bounced@example.net?' });
        yield* play.expect(dialog).toExist();
        yield* play.expect(confirmButton('Remove address')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
      }),
    ),
  );

  it.live('a confirmed Remove takes the address off the list and says so', () =>
    withConsole('/apps/inbox/email', (play) =>
      Effect.gen(function* () {
        const remove = HtmlLocator.role('button', { name: 'Remove bounced@example.net' });
        yield* play.click(remove);
        yield* play.click(confirmButton('Remove address'));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play.expect(remove).toBeAbsent();
        yield* play.expect(Locator.text('bounced@example.net can receive mail from prod again')).toExist();
        // Read again, the list agrees; focus, its row gone with its Remove, is on the emptied card.
        yield* play.expect(Locator.text('No suppressed addresses')).toExist();
        yield* play.expect(Locator.and(Locator.tag('section'), Locator.attr('tabindex', '-1'))).toBeFocused();
      }),
    ),
  );

  it.live("the activity unread says so once, under the header's line", () =>
    withConsole(
      '/apps/inbox/email',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the email activity")).toExist();
          expect(
            Locator.all(play.root.container, Locator.text("Couldn't load the email activity")),
          ).toHaveLength(1);
          yield* play.expect(Locator.text("SES activity of prod's mail.")).toExist();
          for (const name of ['Delivery', 'Suppression list'])
            yield* play.expect(HtmlLocator.role('heading', { name })).toBeAbsent();
        }),
      { failing: /\/email(\?|$)/ },
    ),
  );

  it.live('a stage without email says how to add it', () =>
    withConsole('/apps/atlas/email', (play) =>
      play.expect(Locator.text('atlas has no email on prod')).toExist(),
    ),
  );
});

describe('realtime', () => {
  it.live("the channel's publishes, subscribes and errors", () =>
    withConsole('/apps/notes/realtime', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('notes/*', { exact: true })).toExist();
        for (const name of ['Published', 'Subscribes', 'Errors']) {
          yield* play.expect(HtmlLocator.role('heading', { name, level: 2 })).toExist();
        }
        yield* play.expect(HtmlLocator.role('button', { name: 'More for Errors' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );
});

describe('cost', () => {
  it.live("the cost per day, and each stage's compute priced in both modes", () =>
    withConsole('/apps/atlas/cost', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Cost per day' })).toExist();
        yield* play.expect(Locator.text('Month to date', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('table', { name: 'Server compute' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );
});
