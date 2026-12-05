/**
 * How many apps and members an org's page listed, and its last card's lines (null where that row
 * wasn't drawn), kept in this browser by the org's name so its next load holds their rows and
 * words. The orgs list, which counts both for every org, notes them for an org not yet opened.
 */
import { Schema } from 'effect';
import { Command } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';

export const Shape = Schema.Struct({
  apps: Schema.Finite,
  members: Schema.Finite,
  end: Schema.optional(
    Schema.Struct({ leave: Schema.NullOr(Schema.String), remove: Schema.NullOr(Schema.String) }),
  ),
});
export type Shape = typeof Shape.Type;

export const shapeMemory = stageMemory('org', Shape);

export const RememberShape = Command.make(
  'RememberOrgShape',
  { args: { org: Schema.String, shape: Shape } },
  ({ org, shape }) => shapeMemory.write(org, shape),
);

/** The orgs list's counts, kept only for an org whose page hasn't kept its own. */
export const NoteShapes = Command.make(
  'NoteOrgShapes',
  { args: { shapes: Schema.Array(Schema.Struct({ org: Schema.String, shape: Shape })) } },
  ({ shapes }) =>
    shapeMemory.writeAll(shapes.map(({ org, shape }) => ({ key: org, shown: (was) => was ?? shape }))),
);
