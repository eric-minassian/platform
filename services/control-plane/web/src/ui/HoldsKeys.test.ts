// @vitest-environment jsdom
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { until, withDom } from '../testing/dom.ts';

const named = (role: string, name: RegExp) =>
  until(() => {
    const found = [...document.querySelectorAll<HTMLElement>(role)].find((each) =>
      name.test(`${each.getAttribute('aria-label') ?? ''} ${each.textContent}`),
    );
    if (found === undefined) throw new Error(`No ${role} ${name}`);
    return found;
  });
const press = (key: string) =>
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  );

describe('a popover over the page', () => {
  it.live('keeps the page’s J and K from what is pressed in it, until it closes', () =>
    withDom(
      '/apps/atlas/jobs/queue/refresh',
      Effect.gen(function* () {
        const path = () => window.location.pathname;
        const here = path();
        const steps = (key: string) =>
          until(() => {
            press(key);
            expect(path()).not.toBe(here);
          });
        yield* named('button', /^Time range/);
        // Once the list it steps through is read.
        yield* steps('j');
        window.history.back();
        const picker = yield* named('button', /^Time range/);
        yield* until(() => expect(path()).toBe(here));
        picker.click();
        yield* named('[role="dialog"]', /Time range/);
        press('j');
        press('k');
        yield* Effect.sleep('50 millis');
        expect(path()).toBe(here);
        press('Escape');
        yield* until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
        yield* steps('j');
      }),
    ),
  );
});
