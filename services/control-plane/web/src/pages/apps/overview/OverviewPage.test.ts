import { describe, expect, it } from '@effect/vitest';
import { Effect, Option } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { AppRoute } from '../../../routes.ts';
import {
  answerHeld,
  confirmButton,
  currentRoute,
  holdAnswers,
  nothingLive,
  stopFailing,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

type Play = { readonly root: { readonly container: Locator.Node } };

const LIVE = 'd01m7tsqw40dpjx3tdhtasgq7dp';
const BEFORE = 'd01m7spq8r0s6q5t55a8c9jqmph';

const main = HtmlLocator.role('main');
const card = (name: string) => HtmlLocator.role('region', { name });
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const tab = (name: string | RegExp) => HtmlLocator.role('tab', { name });
const inCard = (name: string, locator: Locator.Locator) => locator.pipe(Locator.inside(card(name)));

const hrefOf = (play: Play, locator: Locator.Locator) =>
  Locator.get(play.root.container, locator).attrs?.['href'];
const routeOf = (play: Play, locator: Locator.Locator) =>
  Option.getOrThrow(AppRoute.parse(hrefOf(play, locator) ?? ''));

/** What a card lists, a row each, as it reads. */
const rowsOf = (play: Play, name: string) =>
  Locator.all(play.root.container, inCard(name, Locator.className('ov-row'))).map((row) =>
    Locator.textOf(row),
  );
const cards = (play: Play) =>
  Locator.all(play.root.container, HtmlLocator.role('region').pipe(Locator.inside(main))).map((each) =>
    HtmlLocator.nameOf(play.root.container, each),
  );

describe('overview', () => {
  it.live(
    'what is live leads, then the day and the parts; beside them the issues, stages, changes and cost',
    () =>
      withConsole('/apps/atlas', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { name: 'atlas', level: 1 })).toExist();
          yield* play.expect(inCard('Resources', link(/^items/))).toExist();
          expect(cards(play)).toEqual([
            'Production deployment',
            'Last 24 hours',
            'Resources',
            'Open issues',
            'Stages',
            'Activity',
            'Cost',
          ]);
          expect(unnamedControls(play.root.container)).toEqual([]);
          yield* play
            .expect(link(/^Visit/).pipe(Locator.inside(main)))
            .toHaveAttribute('href', 'https://atlas.example.com');
          // Its cards have their own day, so the page offers no window.
          yield* play.expect(button(/^Time range/)).toBeAbsent();
        }),
      ),
  );

  it.live('the live deployment: what it is, where it came from, and what going live did', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const live = 'Production deployment';
        yield* play
          .expect(inCard(live, link('tasgq7dp')))
          .toHaveAttribute('href', `/apps/atlas/deployments/${LIVE}`);
        yield* play
          .expect(inCard(live, link(/^atlas\.example\.com/)))
          .toHaveAttribute('href', 'https://atlas.example.com');
        yield* play
          .expect(inCard(live, link('4f2c1a9')))
          .toHaveAttribute('href', /^https:\/\/github\.com\/example\/atlas\/commit\/4f2c1a9/);
        yield* play.expect(inCard(live, Locator.text('Rank exact title matches first'))).toExist();
        // Each figure opens what it was told from: its 5xx answers, the error it brought.
        yield* play.expect(inCard(live, link(/^5xx/))).toExist();
        expect(routeOf(play, inCard(live, link(/^5xx/)))).toMatchObject({
          _tag: 'Logs',
          search: { f: { status: ['5xx'], revs: [LIVE] } },
        });
        expect(routeOf(play, inCard(live, link(/^TimeoutError/)))._tag).toBe('Issue');
        yield* play.expect(inCard(live, Locator.text('first hour vs the hour before'))).toExist();
      }),
    ),
  );

  it.live('the rollback asks first, naming the deployment it goes back to', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Instant rollback'));
        yield* play.expect(HtmlLocator.role('alertdialog', { name: /^Roll back prod to / })).toExist();
        yield* play.expect(confirmButton(/^Roll back to /)).toExist();
        expect((yield* currentRoute)._tag).toBe('Overview');
      }),
    ),
  );

  it.live('prod rolled back says so, from what and by whom, and offers the way forward', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Instant rollback'));
        yield* play.click(confirmButton(/^Roll back to /));
        yield* play
          .expect(card('Production deployment'))
          .toHaveText(/Rolled backjust now by demo.*from tasgq7dp/);
        // Back again would serve the one it had been fixed from.
        yield* play.expect(button('Instant rollback')).toBeAbsent();
        yield* play.click(button('Roll forward'));
        yield* play
          .expect(HtmlLocator.role('alertdialog', { name: 'Roll prod forward to tasgq7dp' }))
          .toExist();
      }),
    ),
  );

  it.live('a figure of the day is a tab: the chart draws it, and the address keeps it', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
        yield* play.expect(tab(/^Uptime100%288 checks/)).toExist();
        const names = Locator.all(play.root.container, Locator.className('kpi-label')).map((each) =>
          Locator.textOf(each),
        );
        expect(names).toEqual(['Requests', '5xx rate', 'p95 latency', 'Uptime', 'Visitors']);
        yield* play.click(tab(/^5xx rate/));
        yield* play.expect(tab(/^5xx rate/)).toHaveAttribute('aria-selected', 'true');
        expect((yield* currentRoute).search).toEqual({ figure: 'errors' });
        expect(routeOf(play, inCard('Last 24 hours', link('Open Logs')))).toMatchObject({
          _tag: 'Logs',
          search: { f: { status: ['5xx'] } },
        });
        yield* play.click(tab(/^Visitors/));
        yield* play
          .expect(inCard('Last 24 hours', link('Open Traffic')))
          .toHaveAttribute('href', '/apps/atlas/traffic');
        // The first one is what the page shows without being asked.
        yield* play.click(tab(/^Requests/));
        expect((yield* currentRoute).search).toEqual({});
      }),
    ),
  );

  it.live('uptime draws each run of checks over how long answers took', () =>
    withConsole('/apps/atlas?figure=uptime', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('img', { name: 'Up at every one of 288 checks' })).toExist();
        yield* play.expect(Locator.text('every check answered')).toExist();
        expect(routeOf(play, inCard('Last 24 hours', link('Open Metrics')))._tag).toBe('Metrics');
      }),
    ),
  );

  it.live('each part with what it holds and how it was used, opening its page', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const row = (name: string | RegExp) => inCard('Resources', link(name));
        yield* play.expect(row(/^itemscollection~48,210 documents · .*reads · .*writes$/)).toExist();
        yield* play.expect(row(/^items/)).toHaveAttribute('href', '/apps/atlas/database/items');
        // A document that lacks what its collection requires is the way in.
        yield* play.expect(row(/^sources.*src_19 has no feedUrl/)).toExist();
        expect(routeOf(play, row(/^sources/))).toMatchObject({
          _tag: 'Collection',
          search: { item: 'src_19' },
        });
        yield* play.expect(row(/^feedsstore · private/)).toHaveAttribute('href', '/apps/atlas/storage/feeds');
        yield* play.expect(row(/^refreshqueue.*1 dead letter.*Firing$/)).toExist();
        yield* play.expect(row(/^digestcron · 0 7 \* \* \*1 run · next at /)).toExist();
        yield* play.expect(row(/^Flags3 declarednew-ranking 50% · source-health on/)).toExist();
        yield* play.expect(row(/^search-per-userrate limit.* allowed · .* denied$/)).toExist();
        // What it doesn't declare is on the map, with what declaring it adds.
        for (const name of ['Email', 'Realtime'])
          yield* play.expect(row(name)).toHaveAttribute('href', /^\/apps\/atlas\/map\?item=/);
      }),
    ),
  );

  it.live('the open issues: the firing one first, each opening its page; past five, the rest', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inCard('Open issues', link(/^Firing: Refresh jobs failing/))).toExist();
        const rows = rowsOf(play, 'Open issues');
        expect(rows).toHaveLength(5);
        expect(rows[0]).toMatch(/^Firing: Refresh jobs failing/);
        expect(routeOf(play, inCard('Open issues', link(/^Firing: Refresh/)))._tag).toBe('Issue');
        yield* play
          .expect(inCard('Open issues', link('1 more')))
          .toHaveAttribute('href', '/apps/atlas/issues');
      }),
    ),
  );

  it.live('the stages: what each serves and what it lacks; the one shown is marked', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const pr = inCard('Stages', link(/^pr-41/));
        yield* play.expect(pr).toHaveAttribute('href', '/apps/atlas?stage=pr-41');
        yield* play.expect(inCard('Stages', link(/RANKING_KEY isn’t set/))).toExist();
        yield* play.expect(inCard('Stages', link(/^prod/))).toHaveAttribute('aria-current', 'true');
        expect(routeOf(play, inCard('Stages', link('Compare')))._tag).toBe('Compare');
      }),
    ),
  );

  it.live('the last changes and the month’s cost, each with the way to the rest', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(inCard('Activity', link(/^CI deployed tasgq7dp to prod/)))
          .toHaveAttribute('href', `/apps/atlas/deployments/${LIVE}`);
        yield* play
          .expect(inCard('Activity', link('Activity')))
          .toHaveAttribute('href', '/apps/atlas/activity');
        yield* play.expect(inCard('Cost', Locator.text('on pace for'))).toExist();
        yield* play.expect(inCard('Cost', link('Cost'))).toHaveAttribute('href', '/apps/atlas/cost');
      }),
    ),
  );

  it.live("a preview: what it differs in from prod and what it keeps to itself, without prod's figures", () =>
    withConsole('/apps/atlas?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const live = 'Preview deployment';
        yield* play.expect(inCard(live, link('Compare with prod'))).toExist();
        expect(routeOf(play, inCard(live, link('Compare with prod')))).toMatchObject({
          _tag: 'Compare',
          search: { base: LIVE },
        });
        yield* play.expect(button('Instant rollback')).toBeAbsent();
        yield* play.expect(inCard(live, link(/^Protected · members of demo only/))).toExist();
        yield* play.expect(inCard(live, Locator.text('atlas--pr-41', { exact: true }))).toExist();
        yield* play.expect(tab(/^Visitors\d/)).toExist();
        // Only prod is checked, and the bill is the app's.
        yield* play.expect(tab(/^Uptime/)).toBeAbsent();
        yield* play.expect(inCard('Cost', Locator.text('For every stage of atlas'))).toExist();
        yield* play.expect(inCard('Open issues', link(/^RANKING_KEY isn’t set on pr-41/))).toExist();
        expect(rowsOf(play, 'Open issues')).toHaveLength(1);
      }),
    ),
  );

  it.live(
    'an app with hosts of its own lists them and is visited at the first; one deployment, no way back',
    () =>
      withConsole('/apps/shortlinks', (play) =>
        Effect.gen(function* () {
          const live = 'Production deployment';
          for (const host of ['go.example.com', 'go.example.org'])
            yield* play
              .expect(inCard(live, link(new RegExp(`^${host.replaceAll('.', '\\.')}`))))
              .toHaveAttribute('href', `https://${host}`);
          yield* play
            .expect(link(/^Visit/).pipe(Locator.inside(main)))
            .toHaveAttribute('href', 'https://go.example.com');
          yield* play.expect(inCard('Stages', link(/^prod/))).toExist();
          yield* play.expect(button('Instant rollback')).toBeAbsent();
          // Its SDK is from before calls were counted, which isn't the same as none.
          yield* play.expect(inCard('Resources', link(/^linkscollection.*Not counted$/))).toExist();
          yield* play.expect(inCard('Open issues', Locator.text('No open issues'))).toExist();
        }),
      ),
  );

  it.live('an app that measures no browsers has no visitors', () =>
    withConsole('/apps/inbox', (play) =>
      Effect.gen(function* () {
        yield* play.expect(tab(/^Uptime100%/)).toExist();
        yield* play.expect(tab(/^Visitors/)).toBeAbsent();
        yield* play.expect(inCard('Resources', link(/^Emailup to 200 a day/))).toExist();
      }),
    ),
  );

  it.live('once another deployment is live, what the last one did isn’t told of it', () => {
    let live = LIVE;
    return withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          // Its figures' place, while they're read.
          const reading = inCard(
            'Production deployment',
            Locator.className('ov-since').pipe(Locator.inside(Locator.attr('aria-busy', 'true'))),
          );
          const id = inCard('Production deployment', Locator.className('ov-id'));
          yield* TestHost.settle;
          yield* play.expect(id).toHaveText(LIVE.slice(-8));
          yield* play.expect(reading).toBeAbsent();
          live = BEFORE;
          holdAnswers(/\/deployments\/[^/]+(\/impact)?$/);
          // Its Retry reads the page again.
          stopFailing();
          yield* play.click(inCard('Open issues', button('Retry')));
          yield* play.expect(id).toHaveText(BEFORE.slice(-8));
          yield* play.expect(reading).toExist();
          answerHeld();
          yield* play.expect(reading).toBeAbsent();
        }),
      {
        failing: /\/issues/,
        amended: {
          of: /\/v1\/apps\/atlas$/,
          as: (answer) => {
            const { stages, ...rest } = answer as { stages: ReadonlyArray<{ stage: string }> };
            return {
              ...rest,
              stages: stages.map((each) =>
                each.stage === 'prod' ? { ...each, currentDeployment: live } : each,
              ),
            };
          },
        },
      },
    );
  });

  it.live('a stage whose first deployment isn’t live says so, and waits for nothing', () =>
    withConsole(
      '/apps/atlas?stage=pr-41',
      (play) =>
        Effect.gen(function* () {
          yield* play
            .expect(inCard('Preview deployment', Locator.text('Nothing is live on pr-41 yet.')))
            .toExist();
          yield* play
            .expect(inCard('Resources', Locator.text('Listed once a deployment is live.')))
            .toExist();
          yield* play.expect(inCard('Resources', Locator.attr('aria-busy', 'true'))).toBeAbsent();
        }),
      { amended: nothingLive('pr-41') },
    ),
  );

  it.live('an app never deployed: the command that makes its prod, and nothing else', () =>
    withConsole('/apps/moodboard', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'moodboard', level: 1 })).toExist();
        yield* play.expect(Locator.text('No deployments yet').pipe(Locator.inside(main))).toExist();
        yield* play.expect(Locator.text('plat deploy', { exact: true })).toExist();
        expect(cards(play)).toEqual([]);
        // It's the page shown, whatever else waits for the first deploy.
        yield* play.expect(link('Overview')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(link('Logs').pipe(Locator.inside(main))).toBeAbsent();
      }),
    ),
  );

  it.live("a stage that isn't there: the command that makes it, and the way to the others", () =>
    withConsole('/apps/atlas?stage=pr-99', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('atlas has no pr-99 stage')).toExist();
        yield* play.expect(Locator.text('plat deploy --stage pr-99', { exact: true })).toExist();
        yield* play.expect(link('pick another stage')).toHaveAttribute('href', '/apps/atlas/deployments');
      }),
    ),
  );
});

describe('overview, when a read fails', () => {
  /** What the page says failed, a line each: once, with its Retry, is the rule. */
  const said = (play: Play) =>
    Locator.all(play.root.container, Locator.className('error-row-text').pipe(Locator.inside(main))).map(
      (each) => Locator.textOf(each),
    );

  it.live('the traffic: its figures are "—", the chart says why, once; the rest is as it was', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          for (const name of ['Requests', '5xx rate', 'p95 latency'])
            yield* play.expect(tab(new RegExp(`^${name} ?Couldn’t load the traffic`))).toExist();
          yield* play.expect(tab(/^Uptime100%/)).toExist();
          expect(said(play)).toEqual(['Couldn’t load the traffic']);
        }),
      { failing: /\/series\?/ },
    ),
  );

  it.live('the uptime checks: a line under the figures, and in the chart’s place once picked', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(tab(/^Uptime ?Couldn’t load the uptime checks/)).toExist();
          yield* play
            .expect(Locator.className('error-row').pipe(Locator.inside(Locator.className('ov-failed'))))
            .toExist();
          yield* play.click(tab(/^Uptime/));
          yield* play.expect(Locator.className('ov-failed')).toBeAbsent();
          expect(said(play)).toEqual(['Couldn’t load the uptime checks']);
        }),
      { failing: /\/uptime\?/ },
    ),
  );

  it.live('the deployments: the live one is still told, and the rollback is off, saying why', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(inCard('Production deployment', link('tasgq7dp'))).toExist();
          const off = button('Instant rollback');
          yield* play.expect(off).toHaveAttribute('aria-disabled', 'true');
          const described = Locator.get(play.root.container, off).attrs?.['aria-describedby'];
          expect(
            Locator.all(play.root.container, Locator.attr('id', String(described))).map(Locator.textOf),
          ).toEqual(['Couldn’t load the deployments to roll back to']);
          expect(said(play)).toEqual([]);
        }),
      { failing: /\/apps\/atlas\/deployments\?/ },
    ),
  );

  it.live("the live deployment's config: the parts can't be told, and the card says so", () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          // The list of deployments has the live one too.
          yield* play.expect(inCard('Production deployment', link('tasgq7dp'))).toExist();
          expect(said(play)).toEqual(['Couldn’t load what it declares']);
        }),
      { failing: /\/deployments\/[^/?]+$/ },
    ),
  );

  it.live('the jobs: their rows stay, their figures "—", with one line that says so', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(inCard('Resources', link(/^refreshqueue ?Couldn’t load it/))).toExist();
          expect(said(play)).toEqual(['Couldn’t load the jobs']);
        }),
      { failing: /\/apps\/atlas\/jobs\?/ },
    ),
  );
});
