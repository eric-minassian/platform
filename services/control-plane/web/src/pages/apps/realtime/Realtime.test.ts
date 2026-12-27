import { describe, expect, it } from '@effect/vitest';
import { Effect, Schedule } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';
import { HoldInspector } from '../../../ui/Inspector.ts';

const CHANNEL = '/apps/notes/realtime/notes%2F*';
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const channels = HtmlLocator.role('table', { name: 'Channels' });
const tap = HtmlLocator.role('region', { name: 'Live messages' });
const messages = HtmlLocator.role('table', { name: 'Messages' }).pipe(Locator.inside(tap));
const dialog = HtmlLocator.role('alertdialog');
/** What's published comes when it does; the host draws it when it's asked to settle. */
const untilHeard = (root: Locator.Node, says: RegExp) =>
  Effect.andThen(TestHost.settle, () =>
    Effect.sync(() => Locator.all(root, messages).some((table) => says.test(Locator.textOf(table)))),
  ).pipe(
    Effect.repeat({ until: (heard) => heard, schedule: Schedule.spaced('100 millis') }),
    Effect.timeout('4 seconds'),
  );

describe('the channels', () => {
  it.live('are each a link to its own page, with what publishes to it, over every channel’s figures', () =>
    withConsole('/apps/notes/realtime', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(HtmlLocator.role('link', { name: 'notes/*' }).pipe(Locator.inside(channels)))
          .toHaveAttribute('href', CHANNEL);
        yield* play.expect(channels).toHaveText(/PUT \/api\/notes\/:id/);
        for (const name of ['Published', 'Subscriptions', 'Errors'])
          yield* play.expect(HtmlLocator.role('heading', { name })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('say since when publishing is counted, and don’t call a range before that quiet', () =>
    Effect.gen(function* () {
      const day = 86_400_000;
      const from = Date.now() - 5 * day;
      const past = `from=${from}&to=${from + 3_600_000}`;
      const since = 'Publishing is counted since ';
      yield* withConsole(`/apps/notes/realtime?${past}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text(since)).toExist();
          yield* play.expect(Locator.text('Nothing in this range')).toBeAbsent();
        }),
      );
      yield* withConsole(`/apps/notes/realtime/${encodeURIComponent('notes/*')}?${past}`, (play) =>
        play.expect(Locator.text(since)).toExist(),
      );
      yield* withConsole('/apps/notes/realtime?range=24h', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Users signed in to the app can subscribe.')).toExist();
          yield* play.expect(Locator.text(since)).toBeAbsent();
        }),
      );
    }),
  );

  it.live('are filtered by name, and by what publishes to them', () =>
    withConsole('/apps/notes/realtime?q=api', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'notes/*' })).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'announcements' })).toBeAbsent();
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter channels' }), 'zzz');
        yield* play.expect(Locator.text('No channels match “zzz”')).toExist();
        yield* play.click(button('Clear filters'));
        yield* play.expect(HtmlLocator.role('link', { name: 'announcements' })).toExist();
      }),
    ),
  );
});

describe('a channel', () => {
  it.live('draws what’s published as it’s heard; one opens beside it, and Pause holds it still', () =>
    withConsole(CHANNEL, (play) =>
      Effect.gen(function* () {
        yield* untilHeard(play.root.container, /cursor|edit|presence/);
        yield* play.expect(tap).toHaveText(/Live.*since you opened this/);
        // The kinds its schema declares, whether or not one has been heard.
        for (const type of ['All', 'cursor', 'edit', 'presence'])
          yield* play.expect(button(type).pipe(Locator.inside(tap))).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        const [heard] = Locator.all(
          play.root.container,
          Locator.attr('data-item').pipe(Locator.inside(messages)),
        );
        yield* play.keydown(Locator.attr('data-item', heard?.attrs?.['data-item'] ?? ''), 'Enter');
        const panel = HtmlLocator.role('complementary', { name: 'Message' });
        yield* play.expect(panel).toHaveText(/"user"/);
        yield* play.mounted(HoldInspector, 'escape-key');
        yield* play.expect(panel).toBeAbsent();
        yield* play.click(button('Pause'));
        yield* play.expect(tap).toHaveText(/Paused · \d+ new/);
        yield* play.click(button('Resume'));
        yield* play.expect(tap).toHaveText(/Live/);
      }),
    ),
  );

  it.live('says how much was published and by what, and how a page subscribes', () =>
    withConsole(CHANNEL, (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(
            HtmlLocator.role('link', { name: /PUT \/api\/notes\/:id/ }).pipe(
              Locator.inside(HtmlLocator.role('list', { name: 'Published by' })),
            ),
          )
          .toExist();
        yield* play
          .expect(HtmlLocator.role('region', { name: 'Subscribe' }))
          .toHaveText(/subscribe\('notes\/\*'.*Users signed in to the app can subscribe/s);
      }),
    ),
  );

  it.live('takes a test message in a form of its schema, once it’s reviewed, and hears it', () =>
    withConsole('/apps/notes/realtime/announcements', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No messages yet')).toExist();
        yield* play.expect(tap).toHaveText(/Live/);
        yield* play.expect(button('Publish')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.role('textbox', { name: /^message/ }), 'Back at noon');
        yield* play.click(button('Publish'));
        yield* play.expect(dialog).toHaveText(/Production.*Publish to announcements.*Back at noon/);
        expect(requested.some((url) => url.includes('/realtime/publish'))).toBe(false);
        yield* play.click(confirmButton('Publish message on prod'));
        yield* play.expect(Locator.text('Published to announcements')).toExist();
        yield* untilHeard(play.root.container, /Back at noon/);
      }),
    ),
  );

  it.live('of a pattern is named to publish to it, or to listen to it alone', () =>
    withConsole(CHANNEL, (play) =>
      Effect.gen(function* () {
        const one = HtmlLocator.role('textbox', { name: 'One channel under notes/' });
        yield* play.type(one, 'Not A Channel');
        yield* play.expect(one).toHaveAttribute('aria-invalid', 'true');
        yield* play.type(one, 'n-8f2k');
        yield* play.expect(one).toHaveAttribute('aria-invalid', false);
        yield* play.submit(one);
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'notes/n-8f2k' })).toExist();
        expect(yield* currentRoute).toMatchObject({ _tag: 'Channel', params: { channel: 'notes/n-8f2k' } });
      }),
    ),
  );

  it.live('no pattern covers isn’t there', () =>
    withConsole('/apps/notes/realtime/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^No channel nope/ })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All channels' }))
          .toHaveAttribute('href', '/apps/notes/realtime');
      }),
    ),
  );
});
