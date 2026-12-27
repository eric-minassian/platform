/**
 * What Undo does, as data: each carries all it needs (the app, the stage, the rule), so it undoes what
 * it was offered for wherever it's pressed from, after the page that offered it has gone too.
 */
import {
  BOARD_MAX_CHARTS,
  BoardChart,
  UpdateFlagRequest,
  UpdateIssueRequest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Change } from '#domain/change';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from '../queries/window.ts';

const stage = { app: AppName, stage: StageName };
const collection = { place: Schema.String, collection: Schema.String };

export const Undo = UiSchema.TaggedEnum({
  /** A change Activity has, put back as it was. `stored`: it was to documents. */
  Reverts: { app: AppName, activity: Schema.String, stored: Schema.Boolean },
  ChangesIssue: { ...stage, issue: Schema.String, change: UpdateIssueRequest },
  ChangesFlag: { ...stage, flag: Schema.String, change: UpdateFlagRequest },
  /** A preview rolled back, served again by what it was. */
  SwitchesStage: { ...stage, deployment: Schema.String },
  ResumesRule: { app: AppName, rule: Schema.String },
  /** A chart taken off the board, and where it was. */
  PutsChartBack: { ...stage, chart: BoardChart, at: Schema.Finite },
  /** Changes discarded, queued again: a document changed since keeps its later change. */
  Requeues: { ...collection, changes: Schema.Array(Change) },
  /** The last edit queued on a collection's documents: what each document had queued before it. */
  StepsBack: {
    ...collection,
    before: Schema.Array(Schema.Struct({ id: Schema.String, change: Schema.NullOr(Change) })),
    field: Schema.NullOr(Schema.String),
  },
});
export type Undo = typeof Undo.Type;

/** The ones the platform makes; the rest are this tab's own queue. */
export type StoredUndo = Exclude<Undo, { readonly _tag: 'Requeues' | 'StepsBack' }>;
export const isStored = (undo: Undo): undo is StoredUndo =>
  undo._tag !== 'Requeues' && undo._tag !== 'StepsBack';

const refused = (message: string) => new ApiFailure({ kind: 'refused', message });

/** Undoes a change on the platform. Whatever page is up by then may show it, so everything reads anew. */
export class PerformUndo extends Command.Service<PerformUndo>()('console/PerformUndo', {
  args: { undo: Undo },
  error: ApiFailure,
  invalidates: () => [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) => {
      const made = (undo: StoredUndo): Effect.Effect<unknown, ApiFailure> => {
        const params = { app: undo.app };
        switch (undo._tag) {
          case 'Reverts':
            return call(api.changes.revertActivity({ params: { ...params, id: undo.activity } }));
          case 'ChangesIssue':
            return call(
              api.changes.updateIssue({
                params: { ...params, id: undo.issue },
                query: { stage: undo.stage },
                payload: undo.change,
              }),
            );
          case 'ChangesFlag':
            return call(
              api.flags.update({
                params: { ...params, flag: undo.flag },
                query: { stage: undo.stage },
                payload: undo.change,
              }),
            );
          case 'SwitchesStage':
            return call(
              api.stages.rollback({
                params: { ...params, stage: undo.stage },
                payload: { deploymentId: undo.deployment },
              }),
            );
          // As the rule is now: someone may have changed its settings since it was paused.
          case 'ResumesRule':
            return Effect.gen(function* () {
              const rules = yield* call(api.alerts.list({ params, query: {} }));
              const rule = rules.find((each) => each.id === undo.rule);
              return yield* rule === undefined
                ? refused('The rule was deleted since.')
                : call(
                    api.alerts.update({
                      params: { ...params, id: rule.id },
                      payload: { ...rule, enabled: true },
                    }),
                  );
            });
          // On the board as it is now, others' charts and all.
          case 'PutsChartBack':
            return Effect.gen(function* () {
              const { charts, updatedAt } = yield* call(
                api.observe.board({ params, query: { stage: undo.stage } }),
              );
              if (charts.some((each) => each.id === undo.chart.id)) return undefined;
              return yield* charts.length >= BOARD_MAX_CHARTS
                ? refused(`A board holds ${BOARD_MAX_CHARTS} charts. Remove one first.`)
                : call(
                    api.observe.saveBoard({
                      params,
                      payload: {
                        charts: [...charts.slice(0, undo.at), undo.chart, ...charts.slice(undo.at)],
                        ...(updatedAt === undefined ? {} : { base: updatedAt }),
                      },
                    }),
                  );
            });
          default:
            return absurd<never>(undo);
        }
      };
      return ({ undo }) => (isStored(undo) ? Effect.asVoid(made(undo)) : Effect.void);
    }),
  );
}
