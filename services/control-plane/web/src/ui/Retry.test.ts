import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { answerHeld, holdAnswers, stopFailing, withConsole } from '../testing/console.ts';

const { role } = HtmlLocator;
const inMain = (name: string) => role('button', { name }).pipe(Locator.inside(role('main')));
const first = (locator: Locator.Locator) =>
  Locator.make('the first', (root) => Locator.all(root, locator).slice(0, 1));
const READS = /\/(analytics|vitals|metrics|routes)/;

describe('Retry', () => {
  it.effect('says it’s working on every row that has it, until the reads have failed again', () =>
    withConsole(
      '/apps/atlas/traffic',
      (play) =>
        Effect.gen(function* () {
          holdAnswers(READS);
          yield* play.click(first(inMain('Retry')));
          expect(Locator.all(play.root.container, inMain('Retrying…')).length).toBeGreaterThan(1);
          yield* play.expect(inMain('Retry')).toBeAbsent();
          yield* play.expect(first(inMain('Retrying…'))).toHaveAttribute('aria-disabled', 'true');
          answerHeld();
          // It says so for long enough to be read, even when the reads fail at once.
          yield* TestHost.settle;
          yield* play.expect(first(inMain('Retrying…'))).toExist();
          yield* TestClock.adjust('1 second');
          yield* play.expect(inMain('Retrying…')).toBeAbsent();
          yield* play.expect(first(inMain('Retry'))).toExist();
        }),
      { failing: READS },
    ),
  );

  it.live('goes with the failure once the read answers', () =>
    withConsole(
      '/platform',
      (play) =>
        Effect.gen(function* () {
          stopFailing();
          yield* play.click(inMain('Retry'));
          yield* play.expect(Locator.text('Couldn’t load the platform’s members and limits')).toBeAbsent();
          yield* play.expect(role('button', { name: /^Retry/ })).toBeAbsent();
        }),
      { failing: /\/admin\/overview/ },
    ),
  );
});
