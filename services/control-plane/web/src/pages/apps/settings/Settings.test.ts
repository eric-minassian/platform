import { resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import {
  confirmButton,
  linksToNowhere,
  type mountConsole,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

type Play = Effect.Success<ReturnType<typeof mountConsole>>;

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const dialog = (name: string) => HtmlLocator.role('alertdialog', { name });
const inDialog = (name: string, locator: Locator.Locator) => locator.pipe(Locator.inside(dialog(name)));
const description = HtmlLocator.role('textbox', { name: 'Description' });
const repository = HtmlLocator.role('textbox', { name: 'Repository' });

/** A page of the sidebar's Settings section. */
const page = (name: string) =>
  HtmlLocator.role('link', { name }).pipe(
    Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
  );
/** The same, as the tabs the page has where the sidebar is folded. */
const tab = (name: string | RegExp) =>
  HtmlLocator.role('link', { name }).pipe(
    Locator.inside(HtmlLocator.role('navigation', { name: 'Settings' })),
  );

/** The demo's tables, which a test changes to stand for what the worker ran into. */
const { demoTables } = (await import(
  /* @vite-ignore */ resolve(import.meta.dirname, '../../../../../src/demo/server.ts')
)) as {
  demoTables: {
    items(table: string): ReadonlyArray<Record<string, unknown>>;
    put(table: string, item: Record<string, unknown>): void;
  };
};

const deleteBox = HtmlLocator.role('region', { name: 'Delete atlas' });

/** Types the app's name in the review of its deletion, and agrees. */
const agree = (play: Play) =>
  Effect.gen(function* () {
    yield* play.type(inDialog('Delete atlas', HtmlLocator.role('textbox')), 'atlas');
    yield* play.click(inDialog('Delete atlas', confirmButton('Delete atlas')));
  });
const agreeToDelete = (play: Play) => Effect.andThen(play.click(button('Delete atlas')), agree(play));

describe('settings', () => {
  it.live('its pages are the sidebar’s, each in the address with the stage and window kept', () =>
    withConsole('/apps/atlas/settings?stage=pr-41&range=7d', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'General', level: 1 })).toExist();
        yield* play.expect(description).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        yield* play.expect(page('General')).toHaveAttribute('aria-current', 'page');
        yield* play
          .expect(page('General'))
          .toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41&range=7d');
        yield* play
          .expect(page('Access'))
          .toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41&range=7d&tab=access');
        // Where the sidebar is folded its own tabs take over, and say the same.
        yield* play.expect(tab('General')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(tab(/^Secrets/)).toHaveText(/a secret is missing on a stage/);
      }),
    ),
  );

  it.live('the description is saved through a review of what it was and becomes', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(description)
          .toHaveValue('Reads feeds and keeps a searchable index of their items');
        yield* play.expect(button('Save the description')).toBeAbsent();
        yield* play.type(description, 'Feeds, indexed');
        yield* play.click(button('Save the description'));
        const title = 'Change atlas’s description';
        yield* play.expect(dialog(title)).toHaveText(/^Production · serves atlas\.example\.com/);
        yield* play.expect(dialog(title)).toHaveText(/Reads feeds and keeps.*Feeds, indexed/);
        const writes = () => requested.filter((url) => new URL(url).pathname === '/v1/apps/atlas').length;
        const before = writes();
        yield* play.click(inDialog(title, button('Cancel')));
        expect(writes()).toBe(before);
        yield* play.expect(description).toHaveValue('Feeds, indexed');
        yield* play.click(button('Save the description'));
        yield* play.click(confirmButton(/^Save/));
        yield* play.expect(Locator.text('Saved the description')).toExist();
        // The record was read again: the field holds what's saved, and there's nothing new to save.
        yield* play.expect(description).toHaveValue('Feeds, indexed');
        yield* play.expect(button('Save the description')).toBeAbsent();
      }),
    ),
  );

  it.live('a repository has to be owner/name, and its review says where deploys come from', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Change the repository'));
        yield* play.expect(repository).toHaveValue('example/atlas');
        yield* play.type(repository, 'atlas');
        yield* play.expect(repository).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(button('Save the repository')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(repository, 'example/atlas-two');
        yield* play.click(button('Save the repository'));
        yield* play
          .expect(dialog('Change atlas’s repository'))
          .toHaveText(/pushes to main of example\/atlas-two deploy to prod/);
        yield* play.click(confirmButton(/^Save/));
        yield* play.expect(Locator.text('Saved the repository')).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: /^github\.com\/example\/atlas-two/ })).toExist();
      }),
    ),
  );

  it.live('moving the app to another org names who gains and loses it', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const moveTo = (org: string) =>
          Effect.gen(function* () {
            yield* play.click(button('Move atlas to another org'));
            yield* play.click(HtmlLocator.role('menuitem', { name: new RegExp(`^${org}`) }));
          });
        yield* moveTo('kestrel');
        const review = dialog('Move atlas to kestrel');
        yield* play.expect(review).toHaveText(/^Access · kestrel · 3 members/);
        yield* play.expect(review).toHaveText(/Gain accessrin-okada and sam-ferris/);
        yield* play.expect(review).toHaveText(/Lose accessNobody/);
        yield* play.click(confirmButton('Move to kestrel'));
        yield* play.expect(Locator.text('Moved atlas to kestrel')).toExist();
        // Moving it back takes it from kestrel's other members.
        yield* moveTo('demo');
        yield* play.expect(dialog('Move atlas to demo')).toHaveText(/Lose accessrin-okada and sam-ferris/);
      }),
    ),
  );

  it.live('only owners of its org move an app', () =>
    withConsole(
      '/apps/notes/settings',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(button('Change the repository')).toExist();
          yield* play.expect(button('Move notes to another org')).toBeAbsent();
        }),
      { as: 'sam-ferris' },
    ),
  );

  it.live('deleting says what goes with each stage, and takes the app’s name typed', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Delete atlas'));
        const review = dialog('Delete atlas');
        yield* play.expect(review).toHaveText(/^Production · /);
        yield* play
          .expect(review)
          .toHaveText(/pr-41.*Everything above, with its flag rules, logs and traces/);
        const confirm = inDialog('Delete atlas', confirmButton(/^Delete/));
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(inDialog('Delete atlas', HtmlLocator.role('textbox')), 'atlass');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(inDialog('Delete atlas', HtmlLocator.role('textbox')), 'atlas');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', false);
      }),
    ),
  );

  it.live('an app with stages is deleted by the platform: it says so here and on Apps', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* agreeToDelete(play);
        yield* play.expect(Locator.text('Deleting atlas')).toExist();
        yield* play.expect(dialog('Delete atlas')).toBeAbsent();
        // One request, whoever stays to watch.
        expect(requested.filter((url) => url.includes('confirm=atlas'))).toHaveLength(1);
        yield* play.expect(deleteBox).toHaveText(/prod.* are being destroyed; atlas goes after the last/);
        yield* play.expect(button('Deleting…')).toHaveAttribute('aria-disabled', 'true');
      }),
    ).pipe(
      Effect.andThen(
        withConsole('/', (play) => play.expect(Locator.text('Deleting', { exact: true })).toExist(), {
          again: true,
        }),
      ),
    ),
  );

  it.live('a stage that couldn’t be destroyed keeps the app, which says why and can be asked again', () =>
    Effect.gen(function* () {
      yield* withConsole('/apps/atlas/settings', (play) =>
        Effect.andThen(agreeToDelete(play), play.expect(Locator.text('Deleting atlas')).toExist()),
      );
      const prod = demoTables
        .items('platform')
        .find((item) => item.pk === 'APP#atlas' && item.sk === 'STAGE#prod')!;
      demoTables.put('platform', { ...prod, status: 'failed', destroyError: 'the bucket is not empty' });
      yield* withConsole('/', (play) => play.expect(Locator.text('Not deleted')).toExist(), { again: true });
      yield* withConsole(
        '/apps/atlas/settings',
        (play) =>
          Effect.gen(function* () {
            yield* play
              .expect(deleteBox)
              .toHaveText(/still has prod\..*prod couldn’t be destroyed: the bucket is not empty/);
            yield* play.click(button('Try again'));
            yield* agree(play);
            yield* play.expect(button('Deleting…')).toExist();
          }),
        { again: true },
      );
    }),
  );

  it.live('an app that never deployed is deleted at once, and its address is gone from the list', () =>
    withConsole('/apps/moodboard/settings', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No deployments yet')).toExist();
        yield* play.click(button('Delete moodboard'));
        yield* play.type(inDialog('Delete moodboard', HtmlLocator.role('textbox')), 'moodboard');
        yield* play.click(inDialog('Delete moodboard', confirmButton(/^Delete/)));
        yield* play.expect(Locator.text('Deleted moodboard')).toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Apps', level: 1 })).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'moodboard' })).toBeAbsent();
      }),
    ),
  );

  it.live('an app’s hosts, prod’s first, and the record that one still needs', () =>
    withConsole('/apps/shortlinks/settings?tab=domains', (play) =>
      Effect.gen(function* () {
        const row = (name: string) => HtmlLocator.role('row', { name: new RegExp(`^${name}`) });
        yield* play.expect(row('go.example.com')).toHaveText(/Platform wildcard/);
        yield* play.expect(row('go.example.org')).toHaveText(/1 record to add/);
        const records = HtmlLocator.role('region', { name: 'DNS records for go.example.org' });
        yield* play.expect(records).toHaveText(/CNAME.*edge\.example\.com.*Differs/);
        yield* play.expect(button('Check now')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );
});
