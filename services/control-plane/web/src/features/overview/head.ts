/**
 * What an app's Overview header shows of a stage, kept in this browser by
 * `app/stage`, so the header's next load is drawn in its shape: the
 * description (its words, so it wraps as it will), the repository, Visit, and
 * whether the stage measures browsers. Written by the Overview from the
 * stage's summary, and by any read of the apps list for each app's prod.
 */
import { AppSummary } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { Command } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';

export const HeadShown = Schema.Struct({
  description: Schema.NullOr(Schema.String),
  repo: Schema.NullOr(Schema.String),
  visit: Schema.Boolean,
  /** The Speed card: known only with the stage's parts. */
  speed: Schema.optional(Schema.Boolean),
});
export type HeadShown = typeof HeadShown.Type;

export const headMemory = stageMemory('overview-head', HeadShown);

/** Where Visit goes: an app with hosts of its own in platform.config.ts is visited at the first. */
export const visitOf = (summary: AppSummary, stage: string) => {
  const current = summary.stages.find((s) => s.stage === stage);
  const host = stage === 'prod' ? summary.hosts?.[0] : undefined;
  return current === undefined || current.status === 'destroyed'
    ? undefined
    : host !== undefined
      ? `https://${host}`
      : current.url;
};

export const headOf = (summary: AppSummary, stage: string): HeadShown => {
  const parts = summary.features?.[stage];
  return {
    description: summary.app.description ?? null,
    repo: summary.app.repo ?? null,
    visit: visitOf(summary, stage) !== undefined,
    ...(parts === undefined ? {} : { speed: parts.includes('analytics') }),
  };
};

export const sameHead = (a: HeadShown, b: HeadShown) =>
  a.description === b.description && a.repo === b.repo && a.visit === b.visit && a.speed === b.speed;

export const RememberHead = Command.make(
  'RememberOverviewHead',
  { args: { key: Schema.String, shown: HeadShown } },
  ({ key, shown }) => headMemory.write(key, shown),
);

/**
 * Every listed app's prod header, from the apps list (the apps page's, or the navigation's): an
 * Overview opened next is drawn as it will be from the first paint. What the list doesn't carry (a
 * stage's parts it doesn't say) stays as it was.
 */
export const rememberListedHeads = (apps: ReadonlyArray<AppSummary>) =>
  headMemory.writeAll(
    apps.map((summary) => ({
      key: `${summary.app.name}/prod`,
      shown: (was: HeadShown | null): HeadShown => {
        const shown = headOf(summary, 'prod');
        return shown.speed === undefined && was?.speed !== undefined ? { ...shown, speed: was.speed } : shown;
      },
    })),
  );

export const RememberListedHeads = Command.make(
  'RememberListedHeads',
  { args: { apps: Schema.Array(AppSummary) } },
  ({ apps }) => rememberListedHeads(apps),
);
