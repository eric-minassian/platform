import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { unnamedControls, withConsole } from '../testing/console.ts';

describe('platform', () => {
  it.live('the platform page shows the account, the edge floor, members and limits', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        for (const name of ['Account cost per day', 'Edge floor', 'Members', 'Limits']) {
          yield* play.expect(HtmlLocator.role('heading', { name })).toExist();
        }
        yield* play.expect(HtmlLocator.role('link', { name: '@demo' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );
});
