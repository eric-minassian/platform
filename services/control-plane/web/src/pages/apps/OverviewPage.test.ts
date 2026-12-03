import { describe, expect, it } from '@effect/vitest';
import { Effect, Option } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { AppRoute } from '../../routes.ts';
import { currentRoute, unnamedControls, withConsole } from '../../testing/console.ts';

const AppRouteOf = (href: string | undefined) => Option.getOrThrow(AppRoute.parse(href ?? ''));
const main = HtmlLocator.role('main');
const inMain = (role: Parameters<typeof HtmlLocator.role>[0], name: string | RegExp) =>
  HtmlLocator.role(role, { name }).pipe(Locator.inside(main));

describe('overview', () => {
  it.live('the live deployment leads, then health, one chart, and the stage around them', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const live = HtmlLocator.role('region', { name: 'Production deployment' });
        yield* play.expect(live).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: /^atlas\.example\.com/ }).pipe(Locator.inside(live)))
          .toExist();
        for (const name of [
          'Needs attention',
          'Routes',
          'Previews',
          'Speed',
          'Resources',
          'Recent deployments',
        ]) {
          // A card with a count says it after its title: "Previews (1)".
          yield* play
            .expect(HtmlLocator.role('heading', { name: new RegExp(`^${name}( \\(\\d+\\))?$`) }))
            .toExist();
        }
        // Prod has uptime and a cost; atlas measures browsers, so visitors too.
        for (const label of ['Requests', '5xx rate', 'p95 latency', 'Uptime']) {
          yield* play.expect(Locator.text(label, { exact: true }).pipe(Locator.inside(main))).toExist();
        }
        yield* play.expect(inMain('link', 'Cost')).toHaveAttribute('href', /^\/apps\/atlas\/cost/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['button', 'Roll back'],
          ['button', 'More for the live deployment'],
          ['group', 'Chart'],
          ['button', 'More for Requests'],
          ['link', 'Latency by route'],
        ] as const) {
          yield* play.expect(inMain(role, name)).toExist();
        }
        yield* play.expect(inMain('link', 'Visit')).toHaveAttribute('href', 'https://atlas.example.com');
        yield* play
          .expect(inMain('link', 'example/atlas'))
          .toHaveAttribute('href', 'https://github.com/example/atlas');
      }),
    ),
  );

  it.live('the chart switches what it draws, and its menu opens it in Metrics or starts an alert', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const chart = HtmlLocator.role('group', { name: 'Chart' });
        // atlas has jobs, so its runs are one of the choices.
        for (const name of ['Requests', 'Latency', '5xx rate', 'Page views', 'Job runs']) {
          yield* play.expect(HtmlLocator.role('button', { name }).pipe(Locator.inside(chart))).toExist();
        }
        const errors = HtmlLocator.role('button', { name: '5xx rate' }).pipe(Locator.inside(chart));
        yield* play.click(errors);
        yield* play.expect(errors).toHaveAttribute('aria-pressed', 'true');
        yield* play.expect(HtmlLocator.role('heading', { name: '5xx rate' })).toExist();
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

  it.live('a stage without jobs offers no chart of their runs', () =>
    withConsole('/apps/shortlinks', (play) =>
      Effect.gen(function* () {
        const chart = HtmlLocator.role('group', { name: 'Chart' });
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Requests' }).pipe(Locator.inside(chart)))
          .toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: /^Resources/ })).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Job runs' }).pipe(Locator.inside(chart)))
          .toBeAbsent();
      }),
    ),
  );

  it.live('the rollback asks first, naming the deployment it goes back to', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Roll back' }));
        yield* play.expect(HtmlLocator.role('alertdialog', { name: /^Roll prod back to / })).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: /^Roll back to / }))
          .toHaveAttribute('data-agent-confirm');
        expect((yield* currentRoute)._tag).toBe('Overview');
      }),
    ),
  );

  it.live('what needs attention links to its page: the firing alert to its rule', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const alert = HtmlLocator.role('link', { name: /^Refresh jobs failing/ });
        yield* play.expect(alert).toExist();
        const href = Locator.get(play.root.container, alert).attrs?.['href'];
        expect(AppRouteOf(href)).toMatchObject({ _tag: 'Alerts', search: { rule: 'a_jobs' } });
      }),
    ),
  );

  it.live('resources link to their pages, and the parts not declared say how to add them', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Not declared' })).toExist();
        const database = HtmlLocator.role('link', { name: /^Database/ });
        yield* play.expect(database).toHaveAttribute('href', /^\/apps\/atlas\/database/);
        yield* play
          .expect(HtmlLocator.role('link', { name: /^feeds/ }))
          .toHaveAttribute('href', /^\/apps\/atlas\/storage/);
        // atlas sends no email: its row says how to start.
        yield* play.expect(Locator.text('Set email in plat.config.ts and deploy.')).toExist();
      }),
    ),
  );

  it.live("prod lists its previews, and a preview's own overview lists the rest without prod's figures", () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const preview = HtmlLocator.role('link', { name: 'pr-41' });
        yield* play.expect(preview).toHaveAttribute('href', '/apps/atlas?stage=pr-41');
      }),
    ).pipe(
      Effect.andThen(
        withConsole('/apps/atlas?stage=pr-41', (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('region', { name: 'Live on pr-41' })).toExist();
            yield* play.expect(HtmlLocator.role('heading', { name: /^Other stages/ })).toExist();
            yield* play
              .expect(HtmlLocator.role('link', { name: 'prod' }))
              .toHaveAttribute('href', '/apps/atlas');
            yield* play.expect(Locator.text('p95 latency', { exact: true })).toExist();
            yield* play.expect(Locator.text('Uptime', { exact: true })).toBeAbsent();
            yield* play.expect(inMain('link', 'Cost')).toBeAbsent();
          }),
        ),
      ),
    ),
  );

  it.live('an app with a host of its own is visited there', () =>
    withConsole('/apps/shortlinks', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inMain('link', 'Visit')).toHaveAttribute('href', 'https://go.example.com');
        yield* play
          .expect(Locator.text('go.example.com').pipe(Locator.inside(HtmlLocator.role('definition'))))
          .toExist();
      }),
    ),
  );

  it.live('a stage that measures no browsers has no visitors or speed', () =>
    withConsole('/apps/inbox', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: /^Resources/ })).toExist();
        yield* play.expect(Locator.text('Uptime', { exact: true })).toExist();
        yield* play.expect(inMain('link', 'Visitors')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Speed' })).toBeAbsent();
      }),
    ),
  );
});
