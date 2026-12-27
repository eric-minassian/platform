import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { NEW_RUN } from '../../../features/jobs/RunPanel.ts';
import {
  confirmButton,
  currentRoute,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';
import { HoldInspector } from '../../../ui/Inspector.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const jobsTable = HtmlLocator.role('table', { name: 'Jobs' });
const jobsHeader = (name: string) =>
  HtmlLocator.role('columnheader', { name }).pipe(Locator.inside(jobsTable));
const jobNames = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('row').pipe(Locator.inside(jobsTable)))
    .slice(1)
    .map((row) => /^[a-z.]+/.exec(Locator.textOf(row))?.[0] ?? '');
const dialog = HtmlLocator.role('alertdialog');
const letters = HtmlLocator.role('table', { name: 'Dead letters' });
const letterRow = HtmlLocator.role('row', { name: /src_19/ }).pipe(Locator.inside(letters));
const letterPanel = HtmlLocator.role('complementary', { name: 'Dead letter' });
const runs = HtmlLocator.role('table', { name: 'Runs' });
/** The queue with a dead letter, on the tab that lists it. */
const REFRESH = '/apps/atlas/jobs/queue/refresh';
const DEAD = `${REFRESH}?tab=dead`;
const asked = (part: string) => requested.some((url) => url.includes(part));

describe('the jobs index', () => {
  it.live('lists what needs someone first, each a link to its page, and a column sorts on a press', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(jobsTable).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // Its alert is firing.
        expect(jobNames(play.root.container)[0]).toBe('refresh');
        yield* play
          .expect(HtmlLocator.role('link', { name: 'refresh' }).pipe(Locator.inside(jobsTable)))
          .toHaveAttribute('href', REFRESH);
        yield* play.click(button('Job').pipe(Locator.inside(jobsTable)));
        yield* play.expect(jobsHeader('Job')).toHaveAttribute('aria-sort', 'ascending');
        const names = jobNames(play.root.container);
        expect(names).toEqual(names.toSorted((a, b) => a.localeCompare(b)));
        // The order is the page's address, so a link keeps it.
        expect((yield* currentRoute).search).toMatchObject({ sort: 'name' });
      }),
    ),
  );

  it.live('says which whole hours an old half hour counts, and draws no trend of one', () =>
    Effect.gen(function* () {
      const hour = Math.floor(Date.now() / 3_600_000 - 5 * 24) * 3_600_000;
      yield* withConsole(`/apps/atlas/jobs?from=${hour + 600_000}&to=${hour + 2_400_000}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(jobsTable).toExist();
          yield* play
            .expect(Locator.text('Minute data is kept for 3 days, so this counts whole hours:'))
            .toExist();
          yield* play
            .expect(HtmlLocator.role('row', { name: /^refresh/ }).pipe(Locator.inside(jobsTable)))
            .toHaveText(/Queue——\d/);
        }),
      );
    }),
  );

  it.live('a filter that leaves none says so, and clears', () =>
    withConsole('/apps/atlas/jobs?q=zzz', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No jobs match “zzz”')).toExist();
        yield* play.click(button('Clear filters'));
        yield* play.expect(jobsTable).toExist();
        expect((yield* currentRoute).search).not.toHaveProperty('q');
      }),
    ),
  );
});

describe('a job', () => {
  it.live('a message is written in a form of its schema, reviewed, and its run is listed at once', () =>
    withConsole(`${REFRESH}?item=${NEW_RUN}`, (play) =>
      Effect.gen(function* () {
        const panel = HtmlLocator.role('complementary', { name: 'New message to refresh' });
        yield* play.expect(panel).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // The schema's `pattern` isn't met by nothing: what's empty isn't marked wrong before it's touched.
        yield* play.expect(button('Review')).toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(Locator.text('Required')).toBeAbsent();
        const source = HtmlLocator.role('textbox', { name: /^source/ }).pipe(Locator.inside(panel));
        yield* play.type(source, 'src_7');
        yield* play.expect(Locator.text('Matches the schema')).toExist();
        yield* play.click(button('Review'));
        yield* play.expect(dialog).toHaveText(/Production.*Send a message to refresh.*src_7/);
        expect(asked('/queues/refresh/messages')).toBe(false);
        yield* play.click(confirmButton('Send 1 message on prod'));
        yield* play.expect(Locator.text('Queued 1 message on refresh')).toExist();
        yield* play.expect(HtmlLocator.role('row', { name: /src_7/ }).pipe(Locator.inside(runs))).toExist();
      }),
    ),
  );

  it.live('a cron is run now once it’s reviewed', () =>
    withConsole('/apps/atlas/jobs/cron/digest', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Run now'));
        yield* play.expect(dialog).toExist();
        expect(asked('/crons/digest/run')).toBe(false);
        yield* play.click(confirmButton('Run now on prod'));
        yield* play.expect(Locator.text('Started digest on prod')).toExist();
        expect(asked('/apps/atlas/crons/digest/run')).toBe(true);
      }),
    ),
  );

  it.live('one nobody declared or ran isn’t there', () =>
    withConsole('/apps/atlas/jobs/queue/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^No queue nope/ })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All jobs' }))
          .toHaveAttribute('href', '/apps/atlas/jobs');
      }),
    ),
  );
});

describe('dead letters', () => {
  it.live('one opens in the inspector with its error and payload, and Escape closes it', () =>
    withConsole(DEAD, (play) =>
      Effect.gen(function* () {
        yield* play.expect(letterRow).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Send message' }))
          .toHaveAttribute('href', new RegExp(`^${REFRESH}\\?.*item=${NEW_RUN}`));
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.keydown(letterRow, 'Enter');
        yield* play.expect(letterPanel).toExist();
        yield* play.expect(letterRow).toHaveAttribute('aria-selected', 'true');
        yield* play
          .expect(
            Locator.text("Cannot read properties of undefined (reading 'feedUrl')").pipe(
              Locator.inside(letterPanel),
            ),
          )
          .toExist();
        // The payload, indented once it's read as JSON.
        yield* play.expect(Locator.text('"source": "src_19"').pipe(Locator.inside(letterPanel))).toExist();
        yield* play.mounted(HoldInspector, 'escape-key');
        yield* play.expect(letterPanel).toBeAbsent();
      }),
    ),
  );

  it.live('says where it threw, its deployment and its first failure, with its issue a press away', () =>
    withConsole(DEAD, (play) =>
      Effect.gen(function* () {
        yield* play.keydown(letterRow, 'Enter');
        yield* play.expect(letterPanel).toHaveText(/TypeError: .*feedUrl.*src\/jobs\/refresh\.ts:\d+/);
        yield* play.expect(letterPanel).toHaveText(/First failed.*Last failed.*Deployment.*Last run/);
        const link = (name: string | RegExp) =>
          HtmlLocator.role('link', { name }).pipe(Locator.inside(letterPanel));
        yield* play
          .expect(link('Open the issue'))
          .toHaveAttribute('href', '/apps/atlas/issues/dead%3Aqueue%3Arefresh');
        yield* play.expect(link(/^[a-z0-9]{8}$/)).toExist();
      }),
    ),
  );

  it.live('Redrive over the list is for all of them while none is ticked', () =>
    withConsole(DEAD, (play) =>
      Effect.gen(function* () {
        yield* play.expect(letterRow).toExist();
        yield* play.click(button('Redrive'));
        yield* play.expect(dialog).toHaveText(/Redrive 1 dead letter/);
        yield* play.click(confirmButton('Redrive 1 dead letter on prod'));
        yield* play.expect(Locator.text('No dead letters')).toExist();
      }),
    ),
  );

  it.live('one redriven from the inspector goes back once reviewed, and the inspector closes', () =>
    withConsole(DEAD, (play) =>
      Effect.gen(function* () {
        yield* play.keydown(letterRow, 'Enter');
        yield* play.click(button('Redrive').pipe(Locator.inside(letterPanel)));
        yield* play.expect(dialog).toHaveText(/Redrive 1 dead letter/);
        yield* play.click(confirmButton('Redrive 1 dead letter on prod'));
        yield* play.expect(Locator.text('Moved 1 dead letter back to refresh')).toExist();
        yield* play.expect(letterPanel).toBeAbsent();
        expect(asked('/apps/atlas/dead-letters/redrive')).toBe(true);
      }),
    ),
  );

  it.live('discarding asks a person, who types the job’s name on prod, and focus outlives the letter', () =>
    withConsole(DEAD, (play) =>
      Effect.gen(function* () {
        yield* play.keydown(letterRow, 'Enter');
        yield* play.click(button('Discard').pipe(Locator.inside(letterPanel)));
        yield* play.expect(dialog).toHaveText(/Production.*atlas\.example\.com.*live traffic/);
        const confirm = confirmButton('Discard 1 dead letter on prod').pipe(Locator.inside(dialog));
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        expect(asked('/dead-letters/discard')).toBe(false);
        yield* play.type(HtmlLocator.role('textbox').pipe(Locator.inside(dialog)), 'refresh');
        yield* play.click(confirm);
        yield* play.expect(Locator.text('Discarded 1 dead letter')).toExist();
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(Locator.text('No dead letters')).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Dead letters' })).toBeFocused();
      }),
    ),
  );
});
