// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { Effect } from 'effect';
import { requested } from '../testing/console.ts';
import { until, withDom } from '../testing/dom.ts';

afterEach(() => vi.restoreAllMocks());

/** Everything the tab's history has been given to keep, for Back to draw a page from at once. */
const kept = () => {
  const states: string[] = [];
  for (const write of ['pushState', 'replaceState'] as const) {
    const of = window.history[write].bind(window.history);
    vi.spyOn(window.history, write).mockImplementation((state: unknown, ...rest) => {
      states.push(JSON.stringify(state) ?? '');
      of(state, ...rest);
    });
  }
  return () => states.join('\n');
};

const find = <E extends Element>(selector: string, text = '') =>
  until(() => {
    const found = [...document.querySelectorAll<E>(selector)].find((each) =>
      each.textContent?.includes(text),
    );
    if (found === undefined) throw new Error(`No ${selector} “${text}”`);
    return found;
  });

describe('what Back draws a page from', () => {
  it.live('has the list of messages, and never the body of one', () =>
    withDom(
      '/apps/inbox/email',
      Effect.gen(function* () {
        const written = kept();
        const row = yield* find<HTMLElement>('main tbody > tr[data-item]', 'Delivered');
        row.click();
        const frame = yield* find<HTMLIFrameElement>('main iframe[srcdoc]');
        // Its last paragraph: a message can open with its own subject, which the list has.
        const body = new DOMParser().parseFromString(frame.srcdoc, 'text/html').body;
        const last = [...body.querySelectorAll('p')].at(-1)?.textContent.trim() ?? '';
        expect(last.length).toBeGreaterThan(10);
        (yield* find<HTMLElement>('nav a', 'Issues')).click();
        yield* find('h1', 'Issues');
        expect(written()).toContain(row.dataset['item']);
        expect(written()).not.toContain(JSON.stringify(last).slice(1, -1));
      }),
    ),
  );

  it.live('has a session, and not its recording’s links, which will have expired', () =>
    withDom(
      '/apps/atlas/sessions',
      Effect.gen(function* () {
        const written = kept();
        (yield* find<HTMLElement>('main a.ses-row[href*="replay=true"]')).click();
        const sid = yield* until(() => {
          const read = requested.map((url) => /\/sessions\/([^/]+)\/replay\?/.exec(url)?.[1]).find(Boolean);
          const replay = document.querySelector('main [aria-label="Replay"]');
          if (read === undefined || replay === null || replay.querySelector('[aria-busy]') !== null)
            throw new Error('No recording read');
          return read;
        });
        (yield* find<HTMLElement>('nav a', 'Issues')).click();
        yield* find('h1', 'Issues');
        expect(written()).toContain(sid);
        expect(written()).not.toMatch(new RegExp(`/replay/[^"]*${sid}`));
      }),
    ),
  );
});
