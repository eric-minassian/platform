import { AlertHistoryResponse, AlertRule, AlertRuleInput } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { isStageName } from '#domain/deployments';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, apiWindow, ConsoleTag, followLive, IssuesTag, WindowArgs } from './window.ts';

export const AlertsTag = Query.Tag('alerts');

/** A stage's alert rules and their states: the Alerts page, the drawer and the nav's firing count. */
export class ListAlertRules extends Query.Service<ListAlertRules>()('console/alerts/ListAlertRules', {
  args: { app: AppName, stage: Schema.optional(StageName) },
  success: Schema.Array(AlertRule),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '60 seconds',
  tags: [ConsoleTag, AlertsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.alerts.list({ params: { app }, query: stage === undefined ? {} : { stage } })),
    ),
  );
}

/** When each rule fired and resolved within the window. */
export class GetAlertHistory extends Query.Service<GetAlertHistory>()('console/alerts/GetAlertHistory', {
  args: { app: AppName, stage: StageName, window: WindowArgs },
  success: AlertHistoryResponse,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, AlertsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.alerts.history({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

/** A change to an app's rules as they're listed: all of them, and one stage's. */
const listed = (
  app: AppName,
  stage: string,
  change: (rules: ReadonlyArray<AlertRule>) => ReadonlyArray<AlertRule>,
) => [
  ListAlertRules.patch({ app }, change),
  ...(isStageName(stage) ? [ListAlertRules.patch({ app, stage }, change)] : []),
];

/** Adds a rule to a stage; the rules, the drawer and the nav's firing count read anew. */
export class CreateAlertRule extends Command.Service<CreateAlertRule>()('console/alerts/CreateAlertRule', {
  args: { app: AppName, input: AlertRuleInput },
  success: AlertRule,
  error: ApiFailure,
  invalidates: () => [AlertsTag, IssuesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, input }) =>
          call(api.alerts.create({ params: { app }, payload: input })),
    ),
  );
}

/** Replaces a rule's settings (pausing and resuming are this too). */
export class UpdateAlertRule extends Command.Service<UpdateAlertRule>()('console/alerts/UpdateAlertRule', {
  args: { app: AppName, id: Schema.String, input: AlertRuleInput },
  success: AlertRule,
  error: ApiFailure,
  optimistic: ({ app, id, input }) =>
    listed(app, input.stage, (rules) => rules.map((rule) => (rule.id === id ? { ...rule, ...input } : rule))),
  invalidates: () => [AlertsTag, IssuesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, id, input }) =>
          call(api.alerts.update({ params: { app, id }, payload: input })),
    ),
  );
}

/** Deletes a rule: it stops being checked; its history stays. */
export class RemoveAlertRule extends Command.Service<RemoveAlertRule>()('console/alerts/RemoveAlertRule', {
  args: { app: AppName, stage: Schema.String, id: Schema.String },
  error: ApiFailure,
  optimistic: ({ app, stage, id }) => listed(app, stage, (rules) => rules.filter((rule) => rule.id !== id)),
  invalidates: () => [AlertsTag, IssuesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, id }) =>
          Effect.asVoid(call(api.alerts.remove({ params: { app, id } }))),
    ),
  );
}

export const AlertsLive = Layer.mergeAll(
  ListAlertRules.layer,
  GetAlertHistory.layer,
  CreateAlertRule.layer,
  UpdateAlertRule.layer,
  RemoveAlertRule.layer,
);
