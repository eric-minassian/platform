/**
 * The stages the Deployments page listed last time, in order, and how many deployments each had,
 * kept in this browser by app: its next load holds a card per stage, each as tall as it was. The
 * Overview, which reads a stage's deployments first, notes the count of a stage the page hasn't
 * listed, so its first visit holds that many rows too.
 */
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';

export const Listed = Schema.Array(Schema.Struct({ stage: Schema.String, rows: Schema.Finite }));
export type Listed = typeof Listed.Type;

export const listedMemory = stageMemory('deployments-listed', Listed);

export const RememberListed = Command.make(
  'RememberDeploymentsListed',
  { args: { app: Schema.String, listed: Listed } },
  ({ app, listed }) => listedMemory.write(app, listed),
);

/**
 * A stage's count from another page's read, kept only where the Deployments page hasn't listed the
 * stage itself: its own count, of its own list, stands.
 */
export const NoteListed = Command.make(
  'NoteDeploymentsListed',
  { args: { app: Schema.String, stage: Schema.String, rows: Schema.Finite } },
  ({ app, stage, rows }) =>
    Effect.suspend(() => {
      const was = listedMemory.read(app) ?? [];
      return was.some((r) => r.stage === stage)
        ? Effect.void
        : listedMemory.write(app, [...was, { stage, rows }]);
    }),
);
