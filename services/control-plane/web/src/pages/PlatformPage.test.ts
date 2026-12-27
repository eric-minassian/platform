import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { linksToNowhere, unnamedControls, withConsole } from '../testing/console.ts';

const { role } = HtmlLocator;

describe('platform', () => {
  it.live('says whether every app is up, and how many there are', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Every app is up', { exact: true })).toExist();
        yield* play.expect(Locator.text('5 apps · 5 stages, 1 of them a preview')).toExist();
        for (const name of ['Cost by app', 'Limits', 'Members'])
          yield* play.expect(role('heading', { name: new RegExp(`^${name}`) })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('an app picked in the key is brought forward, says its month, and is where the link leads', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        const picked = role('button', { name: 'inbox' }).pipe(
          Locator.inside(role('group', { name: 'Apps' })),
        );
        yield* play.expect(role('link', { name: /^atlas’s cost/ })).toExist();
        yield* play.expect(picked).toHaveAttribute('aria-pressed', 'false');
        yield* play.click(picked);
        yield* play.expect(picked).toHaveAttribute('aria-pressed', 'true');
        yield* play.expect(role('link', { name: /^inbox’s cost/ })).toExist();
        yield* play.expect(Locator.text('inbox $')).toExist();
        yield* play.click(picked);
        yield* play.expect(role('link', { name: /^atlas’s cost/ })).toExist();
      }),
    ),
  );

  it.live('the edge floor is one line that opens onto its limits and the last day', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        const row = role('button', { name: 'Edge floor' });
        yield* play.expect(row).toHaveAttribute('aria-expanded', 'false');
        yield* play.expect(Locator.text('Turns on at', { exact: true })).toBeAbsent();
        yield* play.click(row);
        yield* play.expect(row).toHaveAttribute('aria-expanded', 'true');
        for (const figure of ['Turns on at', 'Limit', 'Allowed · 24h', 'Blocked · 24h'])
          yield* play.expect(Locator.text(figure, { exact: true })).toExist();
        yield* play
          .expect(role('img', { name: /^Requests a minute the edge floor allowed and blocked/ }))
          .toExist();
      }),
    ),
  );

  it.live('says who is nearest each limit, and marks you among the members', () =>
    withConsole('/platform', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('demo has created 3 apps')).toExist();
        yield* play.expect(Locator.text('atlas: prod, pr-41')).toExist();
        const rows = Locator.all(
          play.root.container,
          role('row').pipe(Locator.inside(role('table', { name: 'Members' }))),
        ).map((row) => Locator.textOf(row));
        expect(rows).toHaveLength(5);
        expect(rows[1]).toMatch(/demo.*you.*Admin/);
        expect(rows[2]).toMatch(/jo-marsh.*Member/);
      }),
    ),
  );

  it.live('one app’s cost failing leaves the others’, and says whose is missing', () =>
    withConsole(
      '/platform',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Without atlas, whose cost couldn’t be read.')).toExist();
          yield* play
            .expect(role('button', { name: 'atlas' }).pipe(Locator.inside(role('group', { name: 'Apps' }))))
            .toBeAbsent();
          yield* play.expect(role('link', { name: /^inbox’s cost/ })).toExist();
        }),
      { failing: /\/apps\/atlas\/cost/ },
    ),
  );

  it.live('the overview failing: one row says so, the cost and the edge floor still show', () =>
    withConsole(
      '/platform',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          expect(
            Locator.all(
              play.root.container,
              role('button', { name: 'Retry' }).pipe(Locator.inside(role('main'))),
            ),
          ).toHaveLength(1);
          yield* play.expect(Locator.text('Couldn’t load the platform’s members and limits')).toExist();
          yield* play.expect(role('heading', { name: /^Limits/ })).toBeAbsent();
          yield* play.expect(role('link', { name: /^atlas’s cost/ })).toExist();
          yield* play.expect(role('button', { name: 'Edge floor' })).toExist();
        }),
      { failing: /\/admin\/overview/ },
    ),
  );
});
