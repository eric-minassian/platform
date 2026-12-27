import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  answerHeld,
  confirmButton,
  currentRoute,
  holdAnswers,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';
import { HoldInspector } from '../../../ui/Inspector.ts';

const EMAIL = '/apps/inbox/email';
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const dialog = HtmlLocator.role('alertdialog');
const messages = HtmlLocator.role('table', { name: 'Messages' });
const panel = HtmlLocator.role('complementary', { name: 'Message' });
const frame = Locator.tag('iframe').pipe(Locator.inside(panel));
/** The first message whose row says it, by the item it opens. */
const firstOf = (root: Locator.Node, says: RegExp) =>
  Effect.sync(() => {
    const [first] = Locator.all(root, HtmlLocator.role('row', { name: says }).pipe(Locator.inside(messages)));
    return Locator.attr('data-item', first?.attrs?.['data-item'] ?? '');
  });

describe('messages', () => {
  it.live('one never shows the body of the one open before it', () =>
    withConsole(EMAIL, (play) =>
      Effect.gen(function* () {
        const [first = '', second = ''] = Locator.all(
          play.root.container,
          HtmlLocator.role('row', { name: /Delivered/ }).pipe(Locator.inside(messages)),
        ).map((row) => String(row.attrs?.['data-item']));
        yield* play.keydown(Locator.attr('data-item', first), 'Enter');
        yield* play.expect(frame).toExist();
        holdAnswers(/\/body/);
        yield* play.keydown(Locator.attr('data-item', second), 'Enter');
        expect((yield* currentRoute).search).toMatchObject({ item: second });
        yield* play.expect(frame).toBeAbsent();
        answerHeld();
        yield* play.expect(frame).toExist();
      }),
    ),
  );

  it.live('one opens with what became of it, and its body in a frame that can do nothing', () =>
    withConsole(EMAIL, (play) =>
      Effect.gen(function* () {
        yield* play.expect(messages).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.keydown(yield* firstOf(play.root.container, /Delivered/), 'Enter');
        yield* play.expect(panel).toExist();
        yield* play
          .expect(HtmlLocator.role('list', { name: 'Delivery' }).pipe(Locator.inside(panel)))
          .toHaveText(/Sent.*Delivered/);
        // No permission at all: no scripts, no origin, no forms, no popups.
        yield* play.expect(frame).toHaveAttribute('sandbox', '');
        yield* play.expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
        yield* play.expect(frame).toHaveAttribute('srcdoc', /default-src 'none'/);
        yield* play.mounted(HoldInspector, 'escape-key');
        yield* play.expect(panel).toBeAbsent();
        expect((yield* currentRoute).search).not.toHaveProperty('item');
      }),
    ),
  );

  it.live('a filter that met none of the newest ones says so, and looks further back', () =>
    withConsole(
      `${EMAIL}?status=bounced`,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('No recent messages with this status')).toExist();
          yield* play.expect(messages).toBeAbsent();
          yield* play.click(button('Look further back'));
          yield* play.expect(messages).toHaveText(/bounced@example\.net/);
          yield* play.expect(Locator.text('No recent messages with this status')).toBeAbsent();
        }),
      {
        amended: {
          of: /\/email\/messages\?(?!.*cursor=)/,
          as: () => ({ messages: [], cursor: `${new Date().toISOString()}#x` }),
        },
      },
    ),
  );

  it.live('one that bounced says why, and that the address is suppressed', () =>
    withConsole(`${EMAIL}?status=bounced`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(messages).toExist();
        yield* play.keydown(yield* firstOf(play.root.container, /bounced@example\.net/), 'Enter');
        yield* play.expect(panel).toHaveText(/550 5\.1\.1/);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Suppression list' }).pipe(Locator.inside(panel)))
          .toHaveAttribute('href', `${EMAIL}?tab=suppressed`);
      }),
    ),
  );

  it.live('a list that can’t be read says so once, under its filters', () =>
    withConsole(
      EMAIL,
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the messages')).toExist();
          expect(Locator.all(play.root.container, button('Retry'))).toHaveLength(1);
        }),
      { failing: /\/email\/messages/ },
    ),
  );

  it.live('a stage without email says how to add it', () =>
    withConsole('/apps/atlas/email', (play) =>
      play.expect(Locator.text('atlas has no email on prod')).toExist(),
    ),
  );
});

describe('suppressed addresses', () => {
  const SUPPRESSED = `${EMAIL}?tab=suppressed`;

  it.live('removing one is reviewed, takes it off the list, and focus goes to the next', () =>
    withConsole(SUPPRESSED, (play) =>
      Effect.gen(function* () {
        const remove = button('Remove bounced@example.net');
        yield* play.expect(remove).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(remove);
        yield* play.expect(dialog).toHaveText(/bounced@example\.net can be mailed again from prod/);
        yield* play.click(button('Cancel').pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(remove).toExist();

        yield* play.click(remove);
        yield* play.click(confirmButton('Remove from the list on prod'));
        yield* play.expect(remove).toBeAbsent();
        yield* play.expect(Locator.text('Removed bounced@example.net')).toExist();
        const last = button('Remove k.wright@example.com');
        yield* play.expect(last).toBeFocused();
        yield* play.click(last);
        // A person who complained agrees to more mail first.
        yield* play.expect(dialog).toHaveText(/spam/);
        yield* play.click(confirmButton('Remove from the list on prod'));
        yield* play.expect(Locator.text('No suppressed addresses')).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Suppressed addresses' })).toBeFocused();
      }),
    ),
  );

  it.live('one is added by hand', () =>
    withConsole(SUPPRESSED, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Add address'));
        const confirm = confirmButton('Add address on prod');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.role('textbox', { name: 'Address' }), 'lee@example.org');
        yield* play.click(confirm);
        yield* play.expect(Locator.text('Added lee@example.org')).toExist();
        yield* play.expect(button('Remove lee@example.org')).toExist();
      }),
    ),
  );
});

describe('the domain', () => {
  const DOMAIN = `${EMAIL}?tab=domain`;

  it.live('has its records, and sending is paused and resumed', () =>
    withConsole(DOMAIN, (play) =>
      Effect.gen(function* () {
        const records = HtmlLocator.role('table', { name: 'DNS records' });
        yield* play
          .expect(HtmlLocator.role('row', { name: /_dmarc.*Policy none/ }).pipe(Locator.inside(records)))
          .toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Pause sending'));
        expect(requested.some((url) => url.includes('/email/pause'))).toBe(false);
        yield* play.click(confirmButton('Pause sending on prod'));
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Sending paused by hand/);
        yield* play.click(button('Resume sending'));
        yield* play.click(confirmButton('Resume sending on prod'));
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();
        yield* play.expect(button('Pause sending')).toExist();
      }),
    ),
  );

  it.live('says each thing it couldn’t read in its own place', () =>
    withConsole(
      DOMAIN,
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t check the DNS records')).toExist();
          yield* play.expect(Locator.text('Couldn’t load the email activity')).toExist();
        }),
      { failing: /\/email(\/domain)?(\?|$)/ },
    ),
  );
});
