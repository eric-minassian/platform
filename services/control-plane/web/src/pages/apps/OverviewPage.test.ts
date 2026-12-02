import { describe, expect, it } from '@effect/vitest';
import { Effect, Option } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { AppRoute } from '../../routes.ts';
import { currentRoute, unnamedControls, withConsole } from '../../testing/console.ts';

const AppRouteOf = (href: string | undefined) => Option.getOrThrow(AppRoute.parse(href ?? ''));

describe('overview', () => {
  it.live('the live deployment leads, then the figures, charts, routes and activity', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Production deployment' })).toExist();
        yield* play.expect(Locator.text('Current', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: /^atlas\.example\.com/ })).toExist();
        for (const name of [
          'Page views',
          'Requests',
          'Latency',
          '5xx rate',
          'Job runs',
          'Busiest routes',
          'Activity',
        ]) {
          yield* play.expect(HtmlLocator.role('heading', { name })).toExist();
        }
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['link', 'View logs'],
          ['button', 'Instant rollback'],
          ['link', 'Deployments'],
          ['link', 'Open atlas'],
          // Every chart has the same menu, even one an alert can't watch.
          ['button', 'More for Requests'],
          ['button', 'More for 5xx rate'],
        ] as const) {
          yield* play
            .expect(HtmlLocator.role(role, { name }).pipe(Locator.inside(HtmlLocator.role('main'))))
            .toExist();
        }
        // The latency heatmap moved to Metrics.
        yield* play.expect(HtmlLocator.role('heading', { name: 'Latency distribution' })).toBeAbsent();
      }),
    ),
  );

  it.live("a chart's menu opens it in Metrics or starts an alert, and nothing else", () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'More for 5xx rate' }));
        const items = Locator.all(play.root.container, HtmlLocator.role('menuitem')).map((i) =>
          HtmlLocator.nameOf(play.root.container, i),
        );
        expect(items).toEqual(['Open in Metrics', 'Create alert']);
        const open = Locator.get(
          play.root.container,
          HtmlLocator.role('menuitem', { name: 'Open in Metrics' }),
        );
        const route = AppRouteOf(open.attrs?.['href']);
        expect(route).toMatchObject({ _tag: 'Metrics' });
        expect(route.search).toHaveProperty('view');
      }),
    ),
  );

  it.live('the rollback asks first, naming the deployment it goes back to', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Instant rollback' }));
        yield* play.expect(HtmlLocator.role('alertdialog', { name: /^Roll prod back to / })).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: /^Roll back to / }))
          .toHaveAttribute('data-agent-confirm');
        expect((yield* currentRoute)._tag).toBe('Overview');
      }),
    ),
  );
});
