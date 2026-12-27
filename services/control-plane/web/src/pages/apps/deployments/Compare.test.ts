import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { holdAnswers, linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';

const LIVE = 'd01m7tsqw40dpjx3tdhtasgq7dp';
const BEFORE = 'd01m7spq8r0s6q5t55a8c9jqmph';
const PREVIEW = 'd01m7tfe980apxddsgszmfxwtes';
const NOTES = 'd01m7t54pc00febkpzqjszt14yq';
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const heading = (level: number, name: string | RegExp) => HtmlLocator.role('heading', { level, name });
const row = (table: string, name: RegExp) =>
  HtmlLocator.role('row', { name }).pipe(Locator.inside(HtmlLocator.role('table', { name: table })));

describe('two deployments compared', () => {
  it.live('of one stage: names both, their commits and config, and links to the diff on GitHub', () =>
    withConsole(`/apps/atlas/deployments/compare?base=${BEFORE}&head=${LIVE}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(heading(1, 'Compare tasgq7dp with 8c9jqmph')).toExist();
        for (const [side, id] of [
          ['tasgq7dp on prod', LIVE],
          ['8c9jqmph on prod', BEFORE],
        ] as const)
          yield* play
            .expect(HtmlLocator.role('link').pipe(Locator.inside(HtmlLocator.role('region', { name: side }))))
            .toHaveAttribute('href', `/apps/atlas/deployments/${id}`);
        yield* play
          .expect(link(/^Diff on GitHub/))
          .toHaveAttribute('href', 'https://github.com/example/atlas/compare/c27d4b8a31...4f2c1a90e1');
        yield* play.expect(Locator.text('Ahead', { exact: true })).toExist();
        yield* play.expect(Locator.text('plat.config.ts', { exact: true })).toExist();
        // One stage has one set of flags and secrets.
        yield* play.expect(heading(2, 'Flags')).toBeAbsent();
        yield* play.expect(heading(2, 'Secrets')).toBeAbsent();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('of two stages: their flags and secrets too, and a missing one can be set there', () =>
    withConsole(`/apps/atlas/deployments/compare?base=${LIVE}&head=${PREVIEW}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(heading(1, 'Compare pr-41 with prod')).toExist();
        yield* play.expect(row('Flags on both stages', /^new-ranking.*Differs$/)).toExist();
        yield* play.expect(row('Secrets on both stages', /^RANKING_KEY\s*Missing\s*Set/)).toExist();
        const set = HtmlLocator.role('button', { name: 'Set RANKING_KEY on pr-41' });
        yield* play.click(set);
        const dialog = HtmlLocator.role('alertdialog', { name: 'Set RANKING_KEY on pr-41' });
        yield* play.expect(dialog).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Set secret' }).pipe(Locator.inside(dialog)))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.click(HtmlLocator.role('button', { name: 'Cancel' }).pipe(Locator.inside(dialog)));
        yield* play.expect(dialog).toBeAbsent();
      }),
    ),
  );

  it.live('the breadcrumb switches to another pair of stages, and turns this one round', () =>
    withConsole(`/apps/atlas/deployments/compare?base=${LIVE}&head=${PREVIEW}`, (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Switch comparison' }));
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: /^Compare prod with pr-41/ }))
          .toHaveAttribute('href', `/apps/atlas/deployments/compare?base=${PREVIEW}&head=${LIVE}`);
      }),
    ),
  );

  it.live('another pair’s flags and secrets are read before any is drawn, or can be set', () =>
    withConsole(
      `/apps/atlas/deployments/compare?base=${LIVE}&head=${PREVIEW}`,
      (play) =>
        Effect.gen(function* () {
          const set = HtmlLocator.role('button', { name: /^Set RANKING_KEY on/ });
          yield* play.expect(set).toExist();
          holdAnswers(/stage=pr-40/);
          yield* (yield* Router.Router).navigate(
            `/apps/atlas/deployments/compare?base=${LIVE}&head=${BEFORE}`,
          );
          yield* play.expect(heading(1, 'Compare pr-40 with prod')).toExist();
          yield* play.expect(heading(2, 'Flags')).toExist();
          yield* play.expect(row('Flags on both stages', /new-ranking/)).toBeAbsent();
          yield* play.expect(set).toBeAbsent();
        }),
      {
        // A second preview, and a deployment on it.
        amended: {
          of: new RegExp(`/deployments/${BEFORE}$|/apps/atlas$`),
          as: (answer) => {
            const { stages } = answer as { stages?: ReadonlyArray<{ stage: string }> };
            return stages === undefined
              ? { ...(answer as object), stage: 'pr-40' }
              : {
                  ...(answer as object),
                  stages: stages.flatMap((s) =>
                    s.stage === 'prod' ? s : [s, { ...s, stage: 'pr-40', currentDeployment: BEFORE }],
                  ),
                };
          },
        },
      },
    ),
  );

  it.live("a preview's deployment links to its comparison with what prod runs", () =>
    withConsole(`/apps/atlas/deployments/${PREVIEW}?stage=pr-41`, (play) =>
      play
        .expect(link('Compare with prod'))
        .toHaveAttribute('href', `/apps/atlas/deployments/compare?stage=pr-41&base=${LIVE}&head=${PREVIEW}`),
    ),
  );

  it.live('needs both, each of this app; short of that it says which is missing', () =>
    Effect.gen(function* () {
      yield* withConsole(`/apps/atlas/deployments/compare?base=${LIVE}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(heading(1, 'Two deployments to compare')).toExist();
          yield* play.expect(link('All deployments')).toHaveAttribute('href', '/apps/atlas/deployments');
        }),
      );
      yield* withConsole(`/apps/atlas/deployments/compare?base=${LIVE}&head=${NOTES}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(heading(1, /^No deployment /)).toExist();
          yield* play.expect(heading(2, 'Config')).toBeAbsent();
        }),
      );
    }),
  );

  it.live('flags that can’t be read say so where they’d be, and the rest stays', () =>
    withConsole(
      `/apps/atlas/deployments/compare?base=${LIVE}&head=${PREVIEW}`,
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t load the flags')).toExist();
          yield* play.expect(row('Secrets on both stages', /^FEED_TOKEN/)).toExist();
        }),
      { failing: /\/flags/ },
    ),
  );
});
