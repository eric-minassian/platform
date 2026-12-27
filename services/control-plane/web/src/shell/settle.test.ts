// @vitest-environment jsdom
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { until, withDom } from '../testing/dom.ts';

const FAILED_RUNS = `/apps/atlas/logs?view=lines&f=${encodeURIComponent(
  JSON.stringify({ streams: ['worker'], levels: ['error'] }),
)}`;

const find = (selector: string, words: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((each) =>
    each.textContent.includes(words),
  );
  if (found === undefined) throw new Error(`No ${selector} says ${words}`);
  return found;
};

/** Opens the newest failed run's line, and follows the link in its inspector that says `words`. */
const follow = (words: string) =>
  Effect.gen(function* () {
    (yield* until(() => find('main [role="option"]', ''))).click();
    const link = yield* until(() => find('.inspector a', words));
    link.focus();
    link.click();
    yield* until(() => {
      if (link.isConnected) throw new Error('Still on the line');
    });
  });

const focused = (name: string) =>
  until(() => {
    const on = document.activeElement;
    expect([on?.tagName, on?.textContent]).toEqual(['H1', name]);
  });

describe('a link in an inspector', () => {
  it.live('to another page leaves focus on that page’s name, not on its own inspector’s', () =>
    withDom(
      FAILED_RUNS,
      Effect.gen(function* () {
        yield* follow('Open trace');
        yield* until(() => find('.inspector h2', 'queue refresh'));
        yield* focused('queue refresh');
      }),
    ),
  );

  it.live('to another of the page’s views leaves it on the page’s name', () =>
    withDom(
      FAILED_RUNS,
      Effect.gen(function* () {
        yield* follow('Open its run');
        yield* focused('Logs');
      }),
    ),
  );
});
