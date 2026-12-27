/**
 * How many apps and members an org's page listed, kept in this browser by the org's name so its
 * next load holds their rows. The orgs list, which counts both for every org, notes them for an
 * org not yet opened.
 */
import { Schema } from 'effect';
import { Command } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';

export const Shape = Schema.Struct({
  apps: Schema.Finite,
  members: Schema.Finite,
  /** Whether the reader manages it: an owner's page has more on it. */
  manages: Schema.optional(Schema.Boolean),
});
export type Shape = typeof Shape.Type;

export const shapeMemory = stageMemory('org', Shape);

export const RememberShapes = Command.make(
  'RememberOrgShapes',
  { args: { shapes: Schema.Array(Schema.Struct({ org: Schema.String, shape: Shape })) } },
  ({ shapes }) =>
    shapeMemory.writeAll(
      shapes.map(({ org, shape }) => ({
        key: org,
        shown: (was) => ({ ...was, ...shape }),
      })),
    ),
);
