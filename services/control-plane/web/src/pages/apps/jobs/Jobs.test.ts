import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, requested, unnamedControls, withConsole } from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const crons = HtmlLocator.role('table', { name: 'Crons' });
const jobsTable = HtmlLocator.role('table', { name: 'Jobs' });
const jobsHeader = (name: string) =>
  HtmlLocator.role('columnheader', { name }).pipe(Locator.inside(jobsTable));
const jobRows = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('row').pipe(Locator.inside(jobsTable)))
    .slice(1)
    .map((row) => Locator.textOf(row));
const letterRow = HtmlLocator.role('row', { name: 'refresh: TypeError' });
const letterPanel = HtmlLocator.role('region', { name: 'Dead letter' });

describe('jobs', () => {
  it.live(
    'every control has a name; dead letters can be redriven and discarded, and discarding all asks a person',
    () =>
      withConsole('/apps/atlas/jobs', (play) =>
        Effect.gen(function* () {
          yield* play.expect(button('Discard all')).toExist();
          expect(unnamedControls(play.root.container)).toEqual([]);
          // Split by job, the failures name their job even when only one failed: a legend of it alone.
          const failedByJob = Locator.make('the failed runs legend', (root) =>
            Locator.all(root, HtmlLocator.role('list', { name: 'Legend' })).filter(
              (n) => Locator.textOf(n).trim() === 'refresh',
            ),
          );
          yield* play.expect(failedByJob).toExist();
          for (const name of [
            'Run digest now',
            'Redrive all',
            'Discard all',
            'Redrive refresh',
            'Discard refresh',
          ]) {
            yield* play.expect(button(name)).toExist();
          }
          yield* play.click(button('Discard all'));
          const dialog = HtmlLocator.role('alertdialog', { name: 'Discard 1 dead letter?' });
          yield* play.expect(dialog).toExist();
          yield* play.expect(button('Cancel').pipe(Locator.inside(dialog))).toExist();
          // The agreeing button is marked, so an agent stops there for a person.
          yield* play.expect(confirmButton('Discard 1 dead letter').pipe(Locator.inside(dialog))).toExist();
          yield* play.click(button('Cancel').pipe(Locator.inside(dialog)));
          yield* play.expect(dialog).toBeAbsent();
          expect(requested.some((url) => url.includes('/dead-letters/discard'))).toBe(false);
        }),
      ),
  );

  it.live('the busiest jobs come first, with their runs and failures, and a column sorts on a press', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(jobsTable).toExist();
        // Each row reads its kind, then its name, then its figures.
        expect(jobRows(play.root.container)).toEqual([
          expect.stringMatching(/^queuerefresh\d/),
          expect.stringMatching(/^eventsource\.updated\d/),
          expect.stringMatching(/^crondigest\d/),
        ]);
        yield* play.expect(jobsHeader('Runs')).toHaveAttribute('aria-sort', 'descending');
        yield* play.click(button('Job').pipe(Locator.inside(jobsTable)));
        yield* play.expect(jobsHeader('Job')).toHaveAttribute('aria-sort', 'ascending');
        yield* play.expect(jobsHeader('Runs')).toHaveAttribute('aria-sort', false);
        expect(jobRows(play.root.container).map((row) => row.match(/^(queue|event|cron)/)?.[1])).toEqual([
          'cron',
          'event',
          'queue',
        ]);
      }),
    ),
  );

  it.live('a cron run started here shows as running until a read has it', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        const run = button('Run digest now');
        yield* play.expect(run).toHaveAttribute('aria-disabled', false);
        yield* play.expect(Locator.text('Running…').pipe(Locator.inside(crons))).toBeAbsent();
        yield* play.click(run);
        yield* play.expect(Locator.text('Started digest on prod')).toExist();
        expect(requested.some((url) => url.includes('/apps/atlas/crons/digest/run'))).toBe(true);
        // The demo reports the run a few seconds on: until a read has it, the row says so and the button is off.
        yield* play.expect(Locator.text('Running…').pipe(Locator.inside(crons))).toExist();
        yield* play.expect(run).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('a dead letter opens in the split panel with its error and payload, and Escape closes it', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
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
        yield* play
          .expect(Locator.text('the SDK, after its last retry').pipe(Locator.inside(letterPanel)))
          .toExist();
        // The payload, indented once it's read as JSON.
        yield* play.expect(Locator.text('"source": "src_19"').pipe(Locator.inside(letterPanel))).toExist();
        yield* play.press('Escape');
        yield* play.expect(letterPanel).toBeAbsent();
      }),
    ),
  );

  it.live('a letter redriven from its panel runs again, and the panel closes', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        yield* play.keydown(letterRow, 'Enter');
        yield* play.click(button('Redrive this refresh').pipe(Locator.inside(letterPanel)));
        yield* play.expect(Locator.text('Running 1 job again')).toExist();
        yield* play.expect(letterPanel).toBeAbsent();
        expect(requested.some((url) => url.includes('/apps/atlas/dead-letters/redrive'))).toBe(true);
      }),
    ),
  );

  it.live('redriving all of one dead letter speaks of it, not of each', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Redrive all'));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Redrive 1 dead letter?' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(Locator.text('It runs again from its first attempt').pipe(Locator.inside(dialog)))
          .toExist();
        yield* play.expect(Locator.text('Each runs again')).toBeAbsent();
      }),
    ),
  );

  it.live('discarding one asks first, naming its job', () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Discard refresh'));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Discard this refresh dead letter?' });
        yield* play.expect(dialog).toExist();
        expect(requested.some((url) => url.includes('/dead-letters/discard'))).toBe(false);
        yield* play.click(confirmButton('Discard dead letter'));
        yield* play.expect(Locator.text('Discarded 1 dead letter')).toExist();
        yield* play.expect(dialog).toBeAbsent();
      }),
    ),
  );

  it.live("a row's buttons keep their keys, and focus outlives the letters they act on", () =>
    withConsole('/apps/atlas/jobs', (play) =>
      Effect.gen(function* () {
        const discard = button('Discard refresh');
        // Enter on a row's button is the button's: it doesn't open the row's letter.
        yield* play.keydown(discard, 'Enter');
        yield* play.expectIgnored();
        yield* play.expect(letterPanel).toBeAbsent();
        yield* play.click(discard);
        yield* play.click(confirmButton('Discard dead letter'));
        yield* play.expect(Locator.text('Discarded 1 dead letter')).toExist();
        // Agreed, the letter leaves the queue with the button pressed: with none beside it, the panel has focus.
        yield* play.expect(HtmlLocator.role('region', { name: 'Dead letters' })).toBeFocused();
      }),
    ),
  );
});
