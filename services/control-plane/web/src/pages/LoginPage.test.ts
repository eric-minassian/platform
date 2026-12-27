import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { linksToNowhere, withConsole } from '../testing/console.ts';

describe('sign-in', () => {
  it.live('signing in goes through GitHub and comes back to the page asked for', () =>
    withConsole('/login?redirect=%2Fapps%2Fatlas%2Flogs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Sign in to Platform' })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Sign in with GitHub' }))
          .toHaveAttribute('href', '/auth/github/login?redirect=%2Fapps%2Fatlas%2Flogs');
        // The sign-in and the guide are the server's: followed in the page, they'd come back here.
        expect(linksToNowhere(play.root.container)).toEqual([]);
        expect(play.root.head().title).toBe('Sign in · Platform');
      }),
    ),
  );

  it.live('someone the server turned away is told why', () =>
    withConsole('/login?denied=octocat', (play) =>
      play
        .expect(HtmlLocator.role('alert').pipe(Locator.inside(HtmlLocator.role('main'))))
        .toHaveText(/@octocat isn’t a member/),
    ),
  );
});

describe('not found', () => {
  it.live('a path no page answers says so, inside the console', () =>
    withConsole('/nowhere', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Page not found' })).toExist();
        expect(play.root.head().title).toBe('Not found · Platform');
      }),
    ),
  );

  it.live('a path under an app that no page answers keeps the app', () =>
    withConsole('/apps/atlas/nowhere', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Page not found' })).toExist();
        yield* play
          .expect(
            HtmlLocator.role('button', { name: 'Switch app and stage: atlas, prod' }).pipe(
              Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
            ),
          )
          .toExist();
      }),
    ),
  );
});
