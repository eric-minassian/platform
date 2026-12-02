/**
 * The `stages` queue's body. A module of its own, importing only Effect:
 * `plat.config.ts` declares the queue with it, and `plat` evaluates that file.
 */
import { Schema } from 'effect';

/** A deploy or a destroy, as the `stages` queue carries it. */
export const StageJob = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('deploy'), id: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('destroy'), app: Schema.String, stage: Schema.String }),
]);
export type StageJob = typeof StageJob.Type;
