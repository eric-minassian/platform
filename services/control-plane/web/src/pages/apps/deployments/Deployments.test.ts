import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, unnamedControls, withConsole } from '../../../testing/console.ts';

const list = HtmlLocator.role('list', { name: 'Deployments to prod' });
const rows = HtmlLocator.role('listitem').pipe(Locator.inside(list));

describe('deployments', () => {
  it.live('every control on the deployments page has a name', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const name of ['Actions for 8c9jqmph', 'Actions for tasgq7dp', 'Destroy']) {
          yield* play.expect(HtmlLocator.role('button', { name })).toExist();
        }
      }),
    ),
  );

  it.live('each stage heads its deployments, and the search and stage filter narrow them', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.expect(list).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Deployments to pr-41' })).toExist();
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter deployments' }), 'feed url');
        const shown = Locator.all(play.root.container, rows);
        expect(shown.map((row) => Locator.textOf(row))).toEqual([expect.stringContaining('8c9jqmph')]);
        yield* play.expect(Locator.text('1 deployment', { exact: true })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Stage filter' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^pr-41/ }));
        yield* play.expect(list).toBeAbsent();
        yield* play.expect(HtmlLocator.role('link', { name: 'prod' })).toBeAbsent();
        yield* play.expect(Locator.text('No deployment matches.')).toExist();
      }),
    ),
  );

  it.live('the live deployment is marked, and only older ones offer a rollback', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const all = Locator.all(play.root.container, rows);
        expect(Locator.textOf(all[0]!)).toContain('Current');
        expect(all.filter((row) => Locator.textOf(row).includes('Current'))).toHaveLength(1);
        const liveMenu = HtmlLocator.role('button', { name: 'Actions for tasgq7dp' });
        yield* play.click(liveMenu);
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Inspect deployment' })).toExist();
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Roll back to this' })).toBeAbsent();
        yield* play.click(liveMenu);
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for 8c9jqmph' }));
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Roll back to this' })).toExist();
      }),
    ),
  );

  it.live('rolling back asks first, sends the rollback only once confirmed, and says why it failed', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for 8c9jqmph' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Roll back to this' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Roll prod back to 8c9jqmph?' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)))
          .toExist();
        yield* play.expect(Locator.text("The demo API doesn't roll back stages.")).toBeAbsent();
        // An agent finds the confirm marked, so it stops for a person.
        yield* play.click(confirmButton('Roll back to 8c9jqmph'));
        // The demo API refuses changes: the dialog stays, saying why.
        yield* play
          .expect(Locator.text("The demo API doesn't roll back stages.").pipe(Locator.inside(dialog)))
          .toExist();
      }),
    ),
  );

  it.live('destroying a preview asks first, naming the preview', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Destroy' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Destroy pr-41?' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(
            Locator.text('Removes the preview at atlas--pr-41.example.com').pipe(Locator.inside(dialog)),
          )
          .toExist();
        yield* play.expect(confirmButton('Destroy pr-41')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(Locator.text("The demo API doesn't destroy stages.")).toBeAbsent();
      }),
    ),
  );

  it.live('a deployment opens in the split panel with its events and manifest, and Escape closes it', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Open 8c9jqmph' }));
        const panel = HtmlLocator.role('region', { name: 'Deployment' });
        yield* play
          .expect(HtmlLocator.role('heading', { name: 'Event log' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open page' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );
});

describe('deployment', () => {
  it.live("a deployment's page shows where it came from, its events and manifest", () =>
    withConsole('/apps/atlas/deployments/d01m7spq8r0s6q5t55a8c9jqmph', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: '8c9jqmph' })).toExist();
        yield* play.expect(Locator.text('Guard missing feed URL', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Event log' })).toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Manifest' })).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'c27d4b8' }))
          .toHaveAttribute('href', 'https://github.com/example/atlas/commit/c27d4b8a31');
        // Not live, so it can be rolled back to; the live one can't.
        yield* play.expect(HtmlLocator.role('button', { name: 'Roll prod back to this' })).toExist();
      }),
    ),
  );

  it.live('the live deployment offers no rollback to itself', () =>
    withConsole('/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Current', { exact: true })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /Roll prod back/ })).toBeAbsent();
      }),
    ),
  );
});
