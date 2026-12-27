/** Every list the API filters: what it says while the next filters' own answer is still to come. */
import { describe, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { answerHeld, holdAnswers, withConsole } from '../../testing/console.ts';

describe('a list that filters left empty', () => {
  for (const { at, reads } of [
    { at: 'atlas/activity?q=nothing-like-it', reads: /\/activity/ },
    { at: 'atlas/logs?q=nothing-like-it', reads: /\/logs/ },
    { at: 'atlas/logs?view=traces&q=nothing-like-it', reads: /\/traces/ },
    { at: 'atlas/jobs/queue/refresh?q=nothing-like-it', reads: /\/traces/ },
    { at: 'inbox/email?q=nothing-like-it', reads: /\/email\/messages/ },
    { at: 'atlas/sessions?f=%7B%22page%22%3A%22/nothing-like-it%22%7D', reads: /\/sessions/ },
  ])
    it.live(`says nothing of the rest until it has read it: ${at}`, () =>
      withConsole(`/apps/${at}`, (play) =>
        Effect.gen(function* () {
          const none = Locator.className('empty-title');
          yield* play.expect(none).toHaveText(/^No /);
          holdAnswers(reads);
          yield* play.click(HtmlLocator.role('button', { name: 'Clear filters' }));
          yield* play.expect(none).toBeAbsent();
          answerHeld();
          yield* play.expect(none).toBeAbsent();
        }),
      ),
    );
});
