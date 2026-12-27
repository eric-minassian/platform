import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  failOnce,
  currentRoute,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const open = HtmlLocator.role('table', { name: 'Open issues' });
const main = HtmlLocator.role('main');
/** The issues listed, by the page each opens, in order. */
const listed = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('link').pipe(Locator.inside(open))).map((node) => node.attrs?.['href']);

const MISSING_SECRET = '/apps/atlas/issues/secret%3ARANKING_KEY?stage=pr-41';

describe('issues', () => {
  it.live("every stage's open issues, the firing alert first, each a link to it on its own stage", () =>
    withConsole('/apps/atlas/issues', (play) =>
      Effect.gen(function* () {
        yield* play.expect(open).toExist();
        const hrefs = listed(play.root.container);
        expect(hrefs[0]).toBe('/apps/atlas/issues/alert%3Aa_jobs');
        expect(hrefs).toContain('/apps/atlas/issues/err%3Afp_health');
        expect(hrefs).toContain(MISSING_SECRET);
        expect(unnamedControls(play.root.container)).toEqual([]);
        // The tab counts what the list has, and the navigation the same.
        yield* play
          .expect(link(/^Open/).pipe(Locator.inside(main)))
          .toHaveText(`Open${hrefs.length}, 1 firing`);
        yield* play.expect(link(`Issues, ${hrefs.length} issues open, an alert is firing`)).toExist();
      }),
    ),
  );

  it.live('the text and the kind narrow the list, and are its address; Clear filters takes both away', () =>
    withConsole('/apps/atlas/issues', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Kind: all'));
        yield* play.click(HtmlLocator.role('menuitem', { name: /^Errors/ }));
        yield* play.expect(link(/TypeError/).pipe(Locator.inside(open))).toExist();
        expect(listed(play.root.container).every((href) => href?.includes('/err%3A'))).toBe(true);
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter issues' }), 'nothing like it');
        yield* play.expect(Locator.text('No open errors match “nothing like it”')).toExist();
        expect((yield* currentRoute).search).toMatchObject({ kind: 'error', q: 'nothing like it' });
        yield* play.click(button('Clear filters'));
        expect((yield* currentRoute).search).toEqual({});
        yield* play.expect(link(/Refresh jobs failing/).pipe(Locator.inside(open))).toExist();
      }),
    ),
  );

  it.live('Resolved lists what closed lately, each with how and when', () =>
    withConsole('/apps/atlas/issues?tab=resolved', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table', { name: 'Resolved issues' });
        const row = (name: RegExp) => HtmlLocator.role('row', { name }).pipe(Locator.inside(table));
        // Both closed as the same incident ended, and which was last depends on the hour the demo runs.
        yield* play.expect(row(/feedUrl/)).toHaveText(/ago.*Resolved by demo/);
        yield* play.expect(row(/Search is slow/)).toHaveText(/ago.*Recovered/);
      }),
    ),
  );

  it.live("issues that couldn't be read say so once, where the first would be, with Retry", () =>
    withConsole(
      '/apps/atlas/issues',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the issues').pipe(Locator.inside(open))).toExist();
          expect(Locator.all(play.root.container, Locator.text('Couldn’t load the issues'))).toHaveLength(1);
          yield* play.expect(button('Retry').pipe(Locator.inside(open))).toExist();
          yield* play.expect(Locator.text('No open issues')).toBeAbsent();
        }),
      { failing: /\/issues\?/ },
    ),
  );
});

describe('issue', () => {
  /** What a section says, as it's read. */
  const section = (name: string) => HtmlLocator.role('region', { name });

  it.live('a firing alert: its runs, the path to the call that fails, what changed first, the rule', () =>
    withConsole('/apps/atlas/issues/alert%3Aa_jobs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Refresh jobs failing' })).toExist();
        yield* play.expect(section('What')).toHaveText(/failed runs.*per 15 min/);
        yield* play
          .expect(HtmlLocator.role('img', { name: /Fires above 3/ }).pipe(Locator.inside(section('What'))))
          .toExist();
        yield* play
          .expect(section('Where'))
          .toHaveText(
            /POST \/api\/sources\/:id\/refresh.*send.*refresh.*failed runs.*fetch · 429.*news\.example\.org/,
          );
        // Where the path wraps, the way to a step goes with it to the next line.
        const steps = HtmlLocator.role('list', { name: 'How it’s reached' });
        const [, second] = Locator.all(
          play.root.container,
          HtmlLocator.role('listitem').pipe(Locator.inside(steps)),
        );
        expect(Locator.textOf(second!)).toMatch(/^send.*refresh/);
        yield* play
          .expect(section('Why'))
          .toHaveText(/Fired .*Failing call.*Payload.*Latest failed run.*fetchFeed/);
        yield* play.expect(section('Fix')).toHaveText(/no longer above 3/);
        yield* play.expect(link('Refresh jobs failing').pipe(Locator.inside(main))).toExist();
        // An alert closes by itself, so it can't be resolved.
        yield* play.expect(button('Resolve')).toBeAbsent();
        yield* play
          .expect(
            link(/^Issues, /).pipe(Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' }))),
          )
          .toHaveAttribute('aria-current', 'page');
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("a server error: turning off the flag raised just before it is the page's main action", () =>
    withConsole('/apps/atlas/issues/err%3Afp_timeout', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^TimeoutError/ })).toExist();
        yield* play.expect(section('What')).toHaveText(/Events.*p95 of GET \/api\/search/);
        yield* play
          .expect(section('Why'))
          .toHaveText(/First seen 8 minutes after demo set new-ranking to 50% on prod/);
        yield* play
          .expect(section('Why'))
          .toHaveText(/at rank \(src\/search\/rank\.ts:61:9\)First app frame/);
        yield* play.expect(section('Fix')).toHaveText(/Turn off new-ranking.*Roll back to .*Fix the code/);
        yield* play.click(button('Turn off new-ranking'));
        yield* play.expect(HtmlLocator.role('alertdialog')).toHaveText(/on · 50%.*off/);
        yield* play.click(confirmButton(/^Turn off.* on prod$/));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play
          .expect(section('Fix'))
          .toHaveText(/new-ranking is off on prodTurned off just now by demo/);
        yield* play.expect(button('Turn off new-ranking')).toBeAbsent();
      }),
    ),
  );

  it.live("an error's Log lines are its own, and no other's", () =>
    withConsole('/apps/atlas/issues/err%3Afp_timeout', (play) =>
      Effect.gen(function* () {
        yield* play.expect(link('Log lines')).toExist();
        const [ways] = Locator.all(play.root.container, link('Log lines'));
        yield* Effect.flatMap(Router.Router, (router) => router.navigate(ways!.attrs['href']!));
        expect((yield* currentRoute).search).toMatchObject({ view: 'lines', f: { error: 'fp_timeout' } });
        const lines = HtmlLocator.role('option').pipe(
          Locator.inside(HtmlLocator.role('listbox', { name: 'Log lines' })),
        );
        yield* play.expect(lines).toExist();
        const texts = Locator.all(play.root.container, lines).map(Locator.textOf);
        expect(texts.filter((text) => !text.includes('TimeoutError: search ranking'))).toEqual([]);
        // The chart counts them too.
        yield* play
          .expect(HtmlLocator.role('region', { name: 'Lines over time' }))
          .toHaveText(new RegExp(`(^|\\D)${texts.length} lines`));
        yield* play.click(button('Remove error TimeoutError'));
        expect((yield* currentRoute).search).not.toHaveProperty('f');
      }),
    ),
  );

  it.live('rolling back from an issue is reviewed, and a failure stays in the review', () =>
    withConsole('/apps/atlas/issues/err%3Afp_timeout', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Roll back').pipe(Locator.inside(section('Fix'))));
        yield* play.expect(HtmlLocator.role('alertdialog')).toHaveText(/^Production.*Roll back prod to/);
        failOnce(/\/rollback$/);
        yield* play.click(confirmButton(/^Roll back/));
        yield* play
          .expect(
            Locator.text('The platform ran into a problem').pipe(
              Locator.inside(HtmlLocator.role('alertdialog')),
            ),
          )
          .toExist();
        yield* play.click(confirmButton(/^Roll back/));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play
          .expect(section('Fix'))
          .toHaveText(/prod is back on 8c9jqmph.*tasgq7dp, isn’t live any more/);
        yield* play.expect(button('Roll back')).toBeAbsent();
      }),
    ),
  );

  it.live("a page's error follows the call it made to the route behind it", () =>
    withConsole('/apps/atlas/issues/err%3Afp_health', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(section('Where'))
          .toHaveText(/Visitors.*\/sources.*GET.*Edge.*GET \/api\/sources.*read.*sources/);
        yield* play.expect(section('Why')).toHaveText(/turned on source-health.*at SourceRow/);
        yield* play.expect(link('Session')).toExist();
      }),
    ),
  );

  it.live('a dead letter: each attempt, what it was sent, and running it again', () =>
    withConsole('/apps/atlas/issues/dead%3Aqueue%3Arefresh', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(section('What'))
          .toHaveText(/Attempt 1 of 2.*TypeError.*Attempt 2 of 2.*TypeError.*Moved to the dead-letter queue/);
        yield* play.expect(section('Why')).toHaveText(/"source":"src_19".*at refreshSource/);
        yield* play.click(button('Redrive').pipe(Locator.inside(section('Fix'))));
        yield* play.expect(HtmlLocator.role('alertdialog')).toHaveText(/Redrive 1 dead letter.*src_19/);
        yield* play.click(confirmButton(/^Redrive.* on prod$/));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play.expect(section('Fix')).toHaveText(/^FixRedriven by demo just now/);
      }),
    ),
  );

  it.live('a secret nothing sets: which stages have it, and setting it here', () =>
    withConsole(MISSING_SECRET, (play) =>
      Effect.gen(function* () {
        yield* play.expect(section('What')).toHaveText(/RANKING_KEY.*Set.*by jo-marsh.*Missing/);
        yield* play.expect(section('Where')).toHaveText(/Server.*not set on pr-41/);
        yield* play.type(
          HtmlLocator.label('RANKING_KEY on pr-41').pipe(Locator.inside(section('Fix'))),
          'a value',
        );
        yield* play.click(button('Set on pr-41'));
        yield* play.click(confirmButton(/^Set secret/));
        yield* play.expect(section('Fix')).toHaveText(/Set by demo just now/);
      }),
    ),
  );

  it.live('one that closed says how and when, and an error can be reopened', () =>
    withConsole('/apps/atlas/issues/err%3Afp_feedurl', (play) =>
      Effect.gen(function* () {
        yield* play.expect(section('Fix')).toHaveText(/Resolved by demo .* ago/);
        yield* play.expect(button('Mute')).toBeAbsent();
        yield* play.click(button('Reopen'));
        yield* play.click(confirmButton(/^Reopen/));
        yield* play.expect(button('Resolve')).toExist();
      }),
    ),
  );

  it.live('on production, muting and resolving are reviewed before they are sent', () =>
    withConsole('/apps/atlas/issues/err%3Afp_health', (play) =>
      Effect.gen(function* () {
        const sent = () => requested.filter((url) => /\/issues\/[^/?]+$/.test(new URL(url).pathname)).length;
        yield* play.click(button('Resolve'));
        const dialog = HtmlLocator.role('alertdialog');
        yield* play.expect(dialog).toHaveText(/^Production.*live traffic/);
        const reads = sent();
        yield* play.click(button('Cancel').pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
        expect(sent()).toBe(reads);
        yield* play.click(button('Resolve'));
        yield* play.click(confirmButton(/^Resolve.* on prod$/));
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(button('Reopen')).toExist();
      }),
    ),
  );

  it.live('on a preview it is done at once, and Undo in its toast takes it back', () =>
    withConsole(MISSING_SECRET, (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Mute'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'For a week' }));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play.expect(button('Unmute')).toExist();
        yield* play.click(button('Undo'));
        yield* play.expect(button('Mute')).toExist();
      }),
    ),
  );

  it.live('one that fails on a preview says what wasn’t done, then why', () =>
    withConsole(MISSING_SECRET, (play) =>
      Effect.gen(function* () {
        yield* play.expect(button('Mute')).toExist();
        failOnce(/\/issues\//);
        yield* play.click(button('Mute'));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'For a week' }));
        yield* play.expect(Locator.text('Couldn’t mute the issue')).toExist();
        yield* play.expect(Locator.text('The platform ran into a problem. Try again in a moment.')).toExist();
        yield* play.expect(button('Mute')).toExist();
      }),
    ),
  );

  it.live("one that isn't there says so, with the way to the list", () =>
    withConsole('/apps/atlas/issues/err%3Anope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^No issue/ })).toExist();
        yield* play.expect(link('All issues')).toHaveAttribute('href', '/apps/atlas/issues');
        yield* play.expect(button('Mute')).toBeAbsent();
      }),
    ),
  );
});
