// @vitest-environment jsdom
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { until, withDom } from '../testing/dom.ts';

/** The rows of the list it's under: the nearest, as the page may have others, a chart's legend among them. */
const rows = (): ReadonlyArray<Element> => {
  let around = document.querySelector('main .show-more')?.parentElement;
  while (around) {
    const found = around.querySelectorAll('tbody > tr:not([data-group]), li:not([data-group], li li)');
    if (found.length > 0) return [...found];
    around = around.parentElement;
  }
  return [];
};
const button = () => {
  const more = document.querySelector<HTMLElement>('main .show-more button');
  if (more === null)
    throw new Error(`No Show more: ${document.querySelector('main')?.textContent?.slice(0, 300)}`);
  return more;
};

/** Each list the demo has more of than it shows. */
const LISTS = {
  'a collection’s documents': '/apps/atlas/database/items',
  'a job’s runs': '/apps/atlas/jobs/queue/refresh',
  'a schedule’s runs': '/apps/notes/jobs/cron/compact',
  'the messages sent': '/apps/inbox/email',
  'a store’s files': '/apps/atlas/storage/covers?prefix=items/',
  'the requests': '/apps/atlas/logs',
  sessions: '/apps/atlas/sessions',
};

/** Presses it, and waits for focus to be on the first row that wasn't there. */
const press = Effect.gen(function* () {
  const more = yield* until(button);
  const before = new Set(rows());
  more.focus();
  more.click();
  return yield* until(() => {
    const row = rows().find((each) => !before.has(each));
    if (row === undefined) throw new Error('Nothing new');
    if (!row.contains(document.activeElement))
      throw new Error(`On ${document.activeElement?.outerHTML.slice(0, 200)}`);
    return row;
  });
});

describe('Show more', () => {
  for (const [list, url] of Object.entries(LISTS)) {
    it.live(`goes on to the first row it brought: ${list}`, () =>
      withDom(
        url,
        Effect.gen(function* () {
          expect((yield* press).contains(document.activeElement)).toBe(true);
        }),
      ),
    );
  }

  // A browser runs what a listener left waiting before the next one, jsdom after them all. So what's
  // drawn at once is there before anything inside the console hears the press, and here nothing does.
  it.live('counts what was listed before the console hears the press', () =>
    withDom(
      LISTS.sessions,
      Effect.gen(function* () {
        yield* until(button);
        document.body.firstElementChild!.addEventListener('click', (event) => event.stopPropagation(), true);
        expect((yield* press).contains(document.activeElement)).toBe(true);
      }),
    ),
  );
});
