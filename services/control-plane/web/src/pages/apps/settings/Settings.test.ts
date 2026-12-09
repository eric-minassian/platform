import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { confirmButton, linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const orgCard = HtmlLocator.role('region', { name: 'Org' });
const inOrg = (locator: Locator.Locator) => locator.pipe(Locator.inside(orgCard));
/** Picks `org` in the card's Move to, and presses Move app. */
const moveTo = <E>(
  play: { readonly click: (target: Locator.Locator) => Effect.Effect<void, E> },
  org: string,
) =>
  Effect.gen(function* () {
    yield* play.click(HtmlLocator.role('combobox', { name: 'Move to' }));
    yield* play.click(HtmlLocator.role('option', { name: new RegExp(`^${org}`) }));
    yield* play.click(inOrg(button('Move app')));
  });

/** The Settings section's pages are the sidebar's: General, Access and Secrets. */
const page = (name: string) =>
  HtmlLocator.role('link', { name }).pipe(
    Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
  );

describe('settings', () => {
  it.live(
    'General and Access are pages of the sidebar, each in the address with the stage and window kept',
    () =>
      withConsole('/apps/atlas/settings?stage=pr-41&range=7d', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { name: 'General', level: 1 })).toExist();
          // The sidebar is the only way between them: no tab strip repeats it.
          yield* play.expect(HtmlLocator.role('navigation', { name: 'Settings tabs' })).toBeAbsent();
          yield* play.expect(page('General')).toHaveAttribute('aria-current', 'page');
          yield* play
            .expect(page('General'))
            .toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41&range=7d');
          yield* play.expect(page('Access')).toHaveAttribute('aria-current', false);
          yield* play
            .expect(page('Access'))
            .toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41&range=7d&tab=access');
          // General holds the record; who can open it is Access's.
          yield* play.expect(HtmlLocator.role('textbox', { name: 'Repository' })).toExist();
          yield* play.expect(HtmlLocator.role('form', { name: 'Access' })).toBeAbsent();
        }),
      ),
  );

  it.live('Access holds only who can open the stages', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Access', level: 1 })).toExist();
        yield* play.expect(HtmlLocator.role('form', { name: 'Access' })).toExist();
        yield* play.expect(page('Access')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(page('General')).toHaveAttribute('aria-current', false);
        yield* play.expect(page('General')).toHaveAttribute('href', '/apps/atlas/settings');
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const name of ['Description', 'Repository']) {
          yield* play.expect(HtmlLocator.role('textbox', { name })).toBeAbsent();
        }
        yield* play.expect(HtmlLocator.role('region', { name: 'Delete app' })).toBeAbsent();
      }),
    ),
  );

  it.live('each setting saves on its own, once it changed', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const save = button('Save description');
        yield* play.expect(save).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['textbox', 'Description'],
          ['textbox', 'Repository'],
          ['combobox', 'Move to'],
          ['button', 'Save description'],
          ['button', 'Save repository'],
          ['button', 'Move app'],
          ['button', 'Delete app'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.role('textbox', { name: 'Description' }), 'Feeds, indexed');
        yield* play.expect(save).toHaveAttribute('aria-disabled', false);
        yield* play.expect(button('Save repository')).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(save);
        yield* play.expect(Locator.text('Description saved')).toExist();
        // The record was read again: the field holds what's saved, and there's nothing new to save.
        yield* play
          .expect(HtmlLocator.role('textbox', { name: 'Description' }))
          .toHaveValue('Feeds, indexed');
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        // plat.config.ts decides the listing, so it's said here, not set.
        const directory = HtmlLocator.role('region', { name: 'Public directory' });
        yield* play
          .expect(directory)
          .toHaveText(/^Public directoryListed: anyone can read prod's description/);
        yield* play
          .expect(HtmlLocator.role('link', { name: '/v1/public/apps' }).pipe(Locator.inside(directory)))
          .toExist();
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("a repository that isn't owner/name says so, and Discard puts the saved one back", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const repo = HtmlLocator.role('textbox', { name: 'Repository' });
        yield* play.type(repo, 'atlas');
        yield* play.expect(Locator.text('A GitHub repository as owner/name.')).toExist();
        yield* play.expect(button('Save repository')).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(button('Discard repository changes'));
        yield* play.expect(repo).toHaveValue('example/atlas');
        yield* play.expect(Locator.text('A GitHub repository as owner/name.')).toBeAbsent();
      }),
    ),
  );

  it.live('moving the app to another org names who gains and loses it', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(inOrg(HtmlLocator.role('link', { name: 'demo' })))
          .toHaveAttribute('href', '/orgs/demo');
        yield* play.expect(inOrg(button('Move app'))).toHaveAttribute('aria-disabled', 'true');
        yield* moveTo(play, 'kestrel');
        const dialog = HtmlLocator.role('alertdialog', { name: 'Move atlas to kestrel?' });
        yield* play.expect(dialog).toHaveText(/Gain accessrin-okada, sam-ferris/);
        yield* play.expect(dialog).toHaveText(/Lose accessNobody/);
        yield* play.click(confirmButton('Move to kestrel'));
        yield* play.expect(Locator.text('Moved atlas to kestrel')).toExist();
        yield* play.expect(inOrg(HtmlLocator.role('link', { name: 'kestrel' }))).toExist();
        // Moving it back takes it from kestrel's other members.
        yield* moveTo(play, 'demo');
        yield* play
          .expect(HtmlLocator.role('alertdialog', { name: 'Move atlas to demo?' }))
          .toHaveText(/Lose accessrin-okada, sam-ferris/);
      }),
    ),
  );

  it.live('only owners of its org move an app', () =>
    withConsole(
      '/apps/notes/settings',
      (play) =>
        Effect.gen(function* () {
          yield* play
            .expect(inOrg(Locator.text('Only owners of kestrel can move it to another org.')))
            .toExist();
          yield* play.expect(inOrg(HtmlLocator.role('combobox', { name: 'Move to' }))).toBeDisabled();
          yield* play.expect(inOrg(button('Move app'))).toHaveAttribute('aria-disabled', 'true');
        }),
      { as: 'sam-ferris' },
    ),
  );

  it.live("an app with stages can't be deleted; the card says what to destroy first", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const card = HtmlLocator.role('region', { name: 'Delete app' });
        yield* play.expect(card).toHaveText(/Destroy its stages first: pr-41, prod\./);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Deployments' }).pipe(Locator.inside(card)))
          .toHaveAttribute('href', '/apps/atlas/deployments');
        yield* play.expect(button('Delete app')).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(button('Delete app'));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
      }),
    ),
  );
});
