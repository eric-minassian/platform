/**
 * One alert rule: what it watches and when it fires, its metric with the
 * threshold over the page's window (in buckets of the rule's window), when it
 * was last checked, and pausing, resuming, editing and deleting it. Deleting
 * asks first, naming the rule (`DeleteRuleDialog`, which the page draws: the
 * question outlives the rule it deletes, and fades out after it).
 */
import { AlertRule, describeQuery, type MetricsView } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { describeCondition, inputOf, WINDOW_RES } from '#domain/alerts';
import { failureMessage } from '#domain/errors';
import { relTime } from '#domain/format';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { RemoveAlertRule, UpdateAlertRule } from '../../queries/alerts.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, HeldRoom, Panel, Skeleton, SkeletonText } from '../../ui/parts.ts';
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
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

/** The chart's height, loaded or not. */
const CHART_PX = 220;

export const RuleDetailEvents = UiSchema.TaggedEnum({
  Edit: {},
  /** Delete was pressed: the page asks first. */
  Delete: {},
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

export const RuleDetail = Html.component({
  name: 'RuleDetail',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    rule: AlertRule,
    /** The ··· menu's id, which the page's delete question gives focus back to when it's cancelled. */
    menuId: Schema.String,
  }),
  model: Schema.Null,
  message: RuleDetailMessage,
  events: RuleDetailEvents,
}).make({
  init: () => null,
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
    ClickedDelete: ($) => $.emit(RuleDetailEvents.Delete()),
    ZoomedChart: ($, { from, to }) => $.emit(RuleDetailEvents.Zoomed({ from, to })),
  },
  view: (h) => {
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
      // Named at every width; Delete is in the ··· menu, named there, never an icon beside Edit.
      actions: [
        Button(h, { size: 's', icon: rule.enabled ? 'pause' : 'play', disabled: pausing })
          .on('click', () => (pausing ? undefined : RuleDetailMessage.ClickedPause()))
          .children(rule.enabled ? 'Pause' : 'Resume'),
        Button(h, { size: 's', icon: 'edit' }).on('click', RuleDetailMessage.ClickedEdit()).children('Edit'),
        MenuButton(h, {
          key: 'menu',
          props: {
            entries: [{ value: 'delete', label: 'Delete rule…', icon: 'remove', danger: true }],
            look: 'icon',
            icon: 'ellipsis',
            label: `Actions for ${rule.name}`,
            align: 'end',
            size: 's',
            id: h.props.menuId,
          },
          onEmit: {
            Picked: ({ value }) => (value === 'delete' ? RuleDetailMessage.ClickedDelete() : undefined),
          },
        }),
      ],
      children: [
        MetricView(h, {
          key: 'chart',
          props: {
            app,
            stage,
            time,
            view,
            height: CHART_PX,
            legend: false,
            empty: 'No data in this range',
            res: WINDOW_RES[rule.condition.minutes],
            zoomable: true,
          },
          onEmit: { Zoomed: ({ from, to }) => RuleDetailMessage.ZoomedChart({ from, to }) },
        }),
        h.p
          .class('rule-note')
          .children(
            `${rule.evaluatedAt === undefined ? '' : `Checked ${relTime(rule.evaluatedAt)} · `}${
              rule.condition.minutes === 60 ? 'Hourly' : `${rule.condition.minutes}-minute`
            } windows · No data ${rule.missing === 'keep' ? 'keeps the state' : rule.missing === 'ok' ? 'counts as OK' : 'fires'}`,
          ),
      ],
    });
  },
});

const DeleteRuleMessage = UiSchema.TaggedEnum({
  Confirmed: {},
  RequestedClose: {},
  Succeeded: {},
  Failed: { reason: Schema.String },
});

export const DeleteRuleEvents = UiSchema.TaggedEnum({ Closed: {}, Deleted: {} });

/**
 * "Delete Requests failing?", and the delete once a person agrees. It stays open while the delete
 * runs and if it fails, saying why. The page keeps it, and whether it's open, past the rule.
 */
export const DeleteRuleDialog = Html.component({
  name: 'DeleteRuleDialog',
  props: Schema.Struct({
    app: AppName,
    id: Schema.String,
    name: Schema.String,
    open: Schema.Boolean,
    /** The id of what takes focus once the rule is deleted, and its menu with it. */
    after: Schema.optional(Schema.String),
    /** The id of the ··· menu it was asked from: focus goes back to it if the question is cancelled. */
    menuId: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    deleted: Schema.Boolean,
    /** Why the last delete failed: the question stays open and says so. */
    error: Schema.NullOr(Schema.String),
  }),
  message: DeleteRuleMessage,
  events: DeleteRuleEvents,
  restore: () => ({ deleted: false, error: null }),
}).make({
  init: () => ({ deleted: false, error: null }),
  update: {
    Confirmed: ($) =>
      $.model.deleted || !$.props.open
        ? $.model
        : $.evolve({ error: null }).run(
            RemoveAlertRule.make({ app: $.props.app, id: $.props.id }).pipe(
              Command.match({
                onSuccess: () => DeleteRuleMessage.Succeeded(),
                onFailure: (failure) => DeleteRuleMessage.Failed({ reason: failureMessage(failure) }),
              }),
            ),
          ),
    RequestedClose: ($) => $.evolve({ error: null }).emit(DeleteRuleEvents.Closed()),
    Succeeded: ($) =>
      $.evolve({ deleted: true })
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: 'deleted-rule', title: `Deleted ${$.props.name}`, type: 'success' },
        })
        .emit(DeleteRuleEvents.Deleted()),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const running = h.isRunning(RemoveAlertRule);
    const { after, menuId } = h.props;
    // The entry that asked is gone with its menu: focus goes back to the menu's button, or, once the
    // rule is deleted (or going), on to what the page says.
    const returnTo = after !== undefined && (running || model.deleted) ? after : menuId;
    return ConfirmDialog(h, {
      key: 'delete',
      open: h.props.open,
      title: `Delete ${h.props.name}?`,
      description: 'The rule stops being checked; its history stays for 90 days.',
      confirmLabel: 'Delete rule',
      danger: true,
      running,
      error: model.error,
      ...(returnTo === undefined ? {} : { returnTo }),
      onConfirm: DeleteRuleMessage.Confirmed(),
      onClose: DeleteRuleMessage.RequestedClose(),
    });
  },
});

/**
 * A rule's place while the rules are read, in its shape: its name and what it watches (the words
 * the page listed last time, when it has them), its actions' room, the chart's skeleton and the
 * note's line, so the rule comes in without moving what's around it.
 */
export const RuleDetailLoading = <M>(
  h: Html.H<M>,
  lines: { readonly name: string; readonly summary: string },
) =>
  h.section
    .class('panel')
    .attrs({ 'aria-label': 'Alert rule', 'aria-busy': 'true' })
    .children(...ruleLoading(h, lines));

/**
 * The rule's place when the link's rule isn't the stage's (deleted, or another stage's): the room
 * `RuleDetailLoading` drew, unseen, so what's beside and under it stays put, with `children` (what
 * happened to it) at its top.
 */
export const RuleDetailFrame = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  lines: { readonly name: string; readonly summary: string },
  children: C,
) =>
  h.section
    .class('panel')
    .attr('aria-label', 'Alert rule')
    .children(HeldRoom(h, ruleLoading(h, lines), children));

/**
 * The rule's place when the card above already says why there's none to show (the stage has no
 * rules, or they couldn't be read): one quiet line where the rule's name would be, in the room
 * `RuleDetailLoading` drew, so nothing beside or under it moves, and no second empty state.
 */
export const RuleDetailNote = <M>(
  h: Html.H<M>,
  lines: { readonly name: string; readonly summary: string },
  note: string,
) =>
  h.section
    .class('panel')
    .attr('aria-label', 'Alert rule')
    .children(
      h.div
        .class('grid *:col-start-1 *:row-start-1')
        .children(
          h.div.class('held invisible').attr('aria-hidden', 'true').children(ruleLoading(h, lines)),
          h.div.class('panel-header self-start').children(h.p.class('t-secondary').children(note)),
        ),
    );

const ruleLoading = <M>(h: Html.H<M>, lines: { readonly name: string; readonly summary: string }) => [
  h.header.class('panel-header').children(
    h.div
      .class('panel-heading')
      .children(
        h.div.class('panel-title').children(SkeletonText(h, lines.name)),
        h.p.class('panel-description').children(SkeletonText(h, lines.summary)),
      ),
    // Pause, Edit and the ··· menu.
    h.div
      .class('flex items-center gap-2')
      .children(Skeleton(h, 'h-7 w-[4.75rem]'), Skeleton(h, 'h-7 w-16'), Skeleton(h, 'h-7 w-7')),
  ),
  h.div.class('panel-body').children(
    // With the legend's line, where the chart names its threshold (`MetricView`).
    ChartSkeleton(h, CHART_PX + LEGEND_SLOT_PX),
    h.p
      .class('rule-note')
      .children(SkeletonText(h, 'Checked 1m ago · 15-minute windows · No data counts as OK')),
  ),
];
