import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { unnamedControls, withConsole } from '../testing/console.ts';

describe('platform', () => {
  it.live('the platform page shows the account, the edge floor, members and limits', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        for (const name of ['Account cost per day', 'Edge floor', 'Members', 'Limits']) {
          yield* play.expect(HtmlLocator.role('heading', { name })).toExist();
        }
        yield* play.expect(HtmlLocator.role('link', { name: 'demo' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live(
    'the overview failing: one message, in the cost chart; figures, limits and members keep quiet frames',
    () =>
      withConsole(
        '/platform',
        (play) =>
          Effect.gen(function* () {
            // Past the read's one retry, half a second on.
            yield* Effect.sleep('700 millis');
            yield* TestHost.settle;
            // The chart says it, with the one Retry; each figure and each limit keeps its place, a
            // "—" that names the read for a screen reader; the members' card stays an empty frame.
            const title = Locator.text("Couldn't load the platform overview", { exact: true });
            expect(
              Locator.all(play.root.container, title.pipe(Locator.inside(HtmlLocator.role('alert')))),
            ).toHaveLength(1);
            expect(
              Locator.all(play.root.container, title.pipe(Locator.and(Locator.className('sr-only')))),
            ).toHaveLength(5 + 3);
            expect(
              Locator.all(play.root.container, HtmlLocator.role('button', { name: 'Retry' })),
            ).toHaveLength(1);
            yield* play.expect(Locator.text("Couldn't load the members")).toBeAbsent();
            yield* play.expect(Locator.text("Couldn't load the cost")).toBeAbsent();
            // The cost card's description in its plain words: no first day is coming to name.
            yield* play.expect(Locator.text('Per day, UTC', { exact: true })).toExist();
            // The edge floor reads on its own, and still shows.
            yield* play.expect(HtmlLocator.role('heading', { name: 'Edge floor' })).toExist();
            yield* play.expect(Locator.text("Couldn't load the edge floor")).toBeAbsent();
          }),
        { failing: /\/admin\/overview/ },
      ),
  );
});
