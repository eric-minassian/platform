/**
 * One alert rule: what it watches and when it fires, its metric with the
 * threshold over the page's window (in buckets of the rule's window), when it
 * was last checked, and pausing, resuming, editing and deleting it. Deleting
 * asks first, naming the rule.
 */
import { AlertRule, describeQuery, type MetricsView } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { describeCondition, inputOf, WINDOW_RES } from '#domain/alerts';
import { failureMessage } from '#domain/errors';
import { relTime } from '#domain/format';
import { RemoveAlertRule, UpdateAlertRule } from '../../queries/alerts.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Button, IconButton, Panel } from '../../ui/parts.ts';
import { MetricView } from '../metrics/MetricView.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const RuleDetailMessage = UiSchema.TaggedEnum({
  ClickedPause: {},
  SucceededPause: { enabled: Schema.Boolean },
  FailedPause: { reason: Schema.String },
  ClickedEdit: {},
  ClickedDelete: {},
  ClosedDelete: {},
  ConfirmedDelete: {},
  SucceededDelete: {},
  FailedDelete: { reason: Schema.String },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const RuleDetailEvents = UiSchema.TaggedEnum({
  Edit: {},
  Deleted: {},
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

export const RuleDetail = Html.component({
  name: 'RuleDetail',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema, rule: AlertRule }),
  model: Schema.Struct({
    /** The delete confirmation is open. */
    deleting: Schema.Boolean,
    /** Why the last delete failed: the confirmation stays open and says so. */
    error: Schema.NullOr(Schema.String),
  }),
  message: RuleDetailMessage,
  events: RuleDetailEvents,
}).make({
  init: () => ({ deleting: false, error: null }),
  update: {
    ClickedPause: ($) => {
      const { app, rule } = $.props;
      const enabled = !rule.enabled;
      return $.run(
        UpdateAlertRule.make({ app, id: rule.id, input: { ...inputOf(rule), enabled } }).pipe(
          Command.match({
            onSuccess: () => RuleDetailMessage.SucceededPause({ enabled }),
            onFailure: (failure) => RuleDetailMessage.FailedPause({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    SucceededPause: ($, { enabled }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'paused-rule',
          title: enabled ? `Resumed ${$.props.rule.name}` : `Paused ${$.props.rule.name}`,
          type: 'success',
        },
      }),
    FailedPause: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: 'paused-rule', title: "Couldn't change the rule", description: reason, type: 'error' },
      }),
    ClickedEdit: ($) => $.emit(RuleDetailEvents.Edit()),
    ClickedDelete: ($) => $.evolve({ deleting: true, error: null }),
    ClosedDelete: ($) => $.evolve({ deleting: false, error: null }),
    ConfirmedDelete: ($) =>
      $.evolve({ error: null }).run(
        RemoveAlertRule.make({ app: $.props.app, id: $.props.rule.id }).pipe(
          Command.match({
            onSuccess: () => RuleDetailMessage.SucceededDelete(),
            onFailure: (failure) => RuleDetailMessage.FailedDelete({ reason: failureMessage(failure) }),
          }),
        ),
      ),
    SucceededDelete: ($) =>
      $.evolve({ deleting: false })
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: 'deleted-rule', title: `Deleted ${$.props.rule.name}`, type: 'success' },
        })
        .emit(RuleDetailEvents.Deleted()),
    FailedDelete: ($, { reason }) => $.evolve({ error: reason }),
    ZoomedChart: ($, { from, to }) => $.emit(RuleDetailEvents.Zoomed({ from, to })),
  },
  view: (h, model) => {
    const { app, stage, time, rule } = h.props;
    const view: MetricsView = {
      kind: 'metrics',
      queries: [{ id: 'a', ...rule.query, label: describeQuery(rule.query) }],
      chart: 'line',
      threshold: rule.condition.threshold,
    };
    const pausing = h.isRunning(UpdateAlertRule);
    return Panel(h, {
      title: rule.name,
      description: `${describeQuery(rule.query)} ${describeCondition(rule)}`,
      actions: [
        Button(h, { size: 's', icon: rule.enabled ? 'pause' : 'play', disabled: pausing })
          .attr('aria-label', rule.enabled ? 'Pause' : 'Resume')
          .on('click', () => (pausing ? undefined : RuleDetailMessage.ClickedPause()))
          .children(h.span.class('max-sm:hidden').children(rule.enabled ? 'Pause' : 'Resume')),
        Button(h, { size: 's', icon: 'edit' })
          .attr('aria-label', 'Edit')
          .on('click', RuleDetailMessage.ClickedEdit())
          .children(h.span.class('max-sm:hidden').children('Edit')),
        IconButton(h, { icon: 'remove', label: `Delete ${rule.name}`, size: 's' }).on(
          'click',
          RuleDetailMessage.ClickedDelete(),
        ),
      ],
      children: [
        MetricView(h, {
          key: 'chart',
          props: {
            app,
            stage,
            time,
            view,
            height: 220,
            legend: false,
            empty: 'No data in this range',
            res: WINDOW_RES[rule.condition.minutes],
            zoomable: true,
          },
          onEmit: { Zoomed: ({ from, to }) => RuleDetailMessage.ZoomedChart({ from, to }) },
        }),
        h.p
          .class('t-small t-secondary mt-3')
          .children(
            `${rule.evaluatedAt === undefined ? '' : `Checked ${relTime(rule.evaluatedAt)} · `}${
              rule.condition.minutes === 60 ? 'Hourly' : `${rule.condition.minutes}-minute`
            } windows · No data ${rule.missing === 'keep' ? 'keeps the state' : rule.missing === 'ok' ? 'counts as OK' : 'fires'}`,
          ),
        ConfirmDialog(h, {
          key: 'delete',
          open: model.deleting,
          title: `Delete ${rule.name}?`,
          description: 'The rule stops being checked; its history stays for 90 days.',
          confirmLabel: 'Delete rule',
          danger: true,
          running: h.isRunning(RemoveAlertRule),
          error: model.error,
          onConfirm: RuleDetailMessage.ConfirmedDelete(),
          onClose: RuleDetailMessage.ClosedDelete(),
        }),
      ],
    });
  },
});
