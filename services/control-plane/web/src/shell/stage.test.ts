import { describe, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { answerHeld, holdAnswers, withConsole } from '../testing/console.ts';

const main = HtmlLocator.role('main');
const text = (value: string) => Locator.text(value).pipe(Locator.inside(main));

describe('another stage', () => {
  for (const [path, onProd] of [
    ['/storage', '1.8 GB'],
    ['/jobs/queue/refresh', 'last run'],
    ['/database', '48,255'],
    ['/events?event=search.run', '11-50'],
    ['/cost', 'GET /api/search'],
    ['/map', 'Not declared 2'],
  ] as const)
    it.live(`has nothing of the last one’s under its name: ${path}`, () =>
      withConsole(`/apps/atlas${path}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(text(onProd)).toExist();
          holdAnswers(/./);
          yield* (yield* Router.Router).navigate(
            `/apps/atlas${path}${path.includes('?') ? '&' : '?'}stage=pr-41`,
          );
          yield* play.expect(main).toExist();
          yield* play.expect(text(onProd)).toBeAbsent();
          answerHeld();
        }),
      ),
    );
});

const nav = HtmlLocator.role('navigation', { name: 'Navigation' });
const crumbs = HtmlLocator.role('navigation', { name: 'Breadcrumb' });
const button = (name: string) => HtmlLocator.role('button', { name });

describe('the shell, until what it says of the next page is read', () => {
  it.live('lists no parts of the last app in the navigation, nor its stages in the switcher', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const jobs = HtmlLocator.role('link', { name: 'Jobs' }).pipe(Locator.inside(nav));
        yield* play.click(button('Resources').pipe(Locator.inside(nav)));
        yield* play.expect(jobs).toExist();
        holdAnswers(/\/apps\/shortlinks$/);
        yield* (yield* Router.Router).navigate('/apps/shortlinks/settings');
        yield* play.expect(button('Switch app and stage: shortlinks, prod')).toExist();
        yield* play.expect(jobs).toBeAbsent();
        yield* play.click(button('Switch app and stage: shortlinks, prod'));
        yield* play.expect(HtmlLocator.role('menuitem', { name: /^pr-41/ })).toBeAbsent();
        answerHeld();
        yield* play.expect(HtmlLocator.role('menuitem', { name: /^prod/ })).toExist();
      }),
    ),
  );

  it.live('names no item by the last one’s title in the breadcrumb', () =>
    withConsole('/apps/atlas/issues/alert%3Aa_jobs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(crumbs).toHaveText(/^atlasIssuesRefresh jobs failing/);
        holdAnswers(/\/issues\/|\/issues\?.*id=/);
        yield* (yield* Router.Router).navigate('/apps/atlas/issues/err%3Afp_health');
        yield* play.expect(crumbs).toHaveText(/^atlasIssuesTypeError: Cannot read/);
        answerHeld();
      }),
    ),
  );
});
