/**
 * A new alert rule, or one being edited, in a wide dialog: the form (its
 * name, the one series it watches, the condition — above or below a threshold
 * over a window of minutes — what a window with no data counts as, and
 * whether it emails and is on) beside a preview of where it would have fired
 * over the last day, which follows every change. A narrow screen stacks the
 * preview under the form; a phone gives the dialog the whole screen. Only the
 * body scrolls: Cancel and Create stay in view. "Create alert" on a chart
 * opens it with that chart's query (`draft`). The draft lives in the Model
 * until saved; the dialog stays open while saving and when it fails, saying
 * why.
 */
import {
  ALERT_METRICS,
  ALERT_WINDOWS,
  AlertMissingData,
  AlertRule,
  type AlertRuleInput,
  checkSeriesQuery,
  describeQuery,
  NamedSeriesQuery,
  QUERY_RESOLUTION_MS,
  SeriesQuery,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Dialog, ToastProvider } from 'effect/ui/kit';
import { firings, inRange, thresholdUnit, WINDOW_RES, windowLabel, worstWindows } from '#domain/alerts';
import { failureMessage, failureOf } from '#domain/errors';
import { drawnWindow, plainQuery, viewResolution } from '#domain/view';
import { ChartEmpty, ChartFailed, ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { referenceItem, TimeChart } from '../../charts/TimeChart.ts';
import { CreateAlertRule, UpdateAlertRule } from '../../queries/alerts.ts';
import { GetSeries } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Flash } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { QueryRow } from '../metrics/QueryEditor.ts';

const DEFAULT_QUERY: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };

const Op = Schema.Literals(['above', 'below']);
const Minutes = Schema.Literals(ALERT_WINDOWS);

const OPS = [
  { value: 'above', label: 'Above' },
  { value: 'below', label: 'Below' },
] as const;

const WINDOWS = ALERT_WINDOWS.map((m) => ({ value: String(m), label: windowLabel(m) }));

const MISSING: Record<AlertMissingData, string> = {
  ok: 'Treat it as OK',
  alarm: 'Treat it as firing',
  keep: 'Keep the current state',
};

/** The day a preview reads. */
const DAY = { range: '24h' } as const;

/** The preview chart's height: beside the form it has the room of a small card. */
const PREVIEW_HEIGHT = 200;
/**
 * The chart with its legend's line on top, where the threshold is named once it's set: every state
 * keeps that room, so typing a threshold doesn't move the chart.
 */
const PREVIEW_FRAME_PX = PREVIEW_HEIGHT + LEGEND_SLOT_PX;

/** The preview's place while the query isn't one a rule can watch: the same frame, saying why. */
const PreviewPending = <M>(h: Html.H<M>, why: string) =>
  h.section
    .class('rule-preview')
    .attr('aria-label', 'Preview')
    .children(
      h.div
        .class('rule-preview-body')
        .children(
          h.p.class('t-small font-medium').children('Last 24 hours'),
          ChartEmpty(h, { height: PREVIEW_FRAME_PX, message: why }),
        ),
      h.p
        .class('rule-preview-note t-secondary')
        .children('Pick a series a rule can watch to see where it would have fired.'),
    );

// ---------------------------------------------------------------------------
// The preview: the query over the last day in windows of the rule's size
// ---------------------------------------------------------------------------

const RulePreview = Html.component({
  name: 'RulePreview',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    query: SeriesQuery,
    op: Op,
    threshold: Schema.NullOr(Schema.Finite),
    /**
     * The threshold typed is outside its unit's range: the values it can take ("between 0 and
     * 100", "of 0 or more"), which the note asks for rather than for any threshold.
     */
    wanted: Schema.optional(Schema.String),
    minutes: Minutes,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    series: {
      query: GetSeries,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(DAY, 0),
        res: WINDOW_RES[props.minutes],
        query: props.query,
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { query, op, threshold, minutes } = h.props;
    const result = h.queries.series;
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const answer = read?.value;
    const windows = answer?.series[0]?.values ?? [];
    const fired =
      threshold === null || answer === undefined ? undefined : firings(windows, { op, threshold });
    // Drawn in the buckets of a day's charts elsewhere, each the worst of the rule's windows in it.
    const step = Math.max(
      QUERY_RESOLUTION_MS[viewResolution(DAY, read?.at ?? 0)],
      QUERY_RESOLUTION_MS[answer?.res ?? WINDOW_RES[minutes]],
    );
    const windowName = minutes === 60 ? 'hour' : `${minutes}-minute window`;
    const failure = failureOf(result);
    const chart = () => {
      if (answer === undefined || read === undefined) {
        return failure === undefined
          ? ChartSkeleton(h, PREVIEW_FRAME_PX)
          : ChartFailed(h, { height: PREVIEW_FRAME_PX, title: "Couldn't load the preview", failure });
      }
      const merged = worstWindows(
        answer.timestamps.map((t) => Date.parse(t)),
        windows,
        step,
        op,
      );
      const plot = TimeChart(
        h,
        {
          timestamps: merged.timestamps,
          stepMs: step,
          series: [{ key: 'a', label: describeQuery(query), color: 'var(--chart-1)', values: merged.values }],
          kind: 'line',
          unit: answer.unit,
          log: false,
          height: PREVIEW_HEIGHT,
          ...(threshold === null ? {} : { threshold: { value: threshold, label: 'Threshold' } }),
          ariaLabel: `${describeQuery(query)}, last 24 hours`,
          markers: [],
          utc: h.reads.prefs.utc,
          // The day up to now, as RuleDetail draws it: the axis ends on now, not the last round hour.
          window: drawnWindow(DAY, read.at),
          now: read.at,
          zoomable: false,
        },
        { empty: 'No data in the last 24 hours' },
      );
      return h.div.class('flex min-w-0 flex-col').children(
        ChartLegend(h, {
          items:
            threshold === null ? [] : [referenceItem({ value: threshold, label: 'Threshold' }, answer.unit)],
          line: true,
        }),
        plot,
      );
    };
    return h.section
      .class('rule-preview')
      .attr('aria-label', 'Preview')
      .children(
        h.div
          .class('rule-preview-body')
          .children(
            h.p
              .class('t-small font-medium')
              .children(
                'Last 24 hours',
                step > QUERY_RESOLUTION_MS[WINDOW_RES[minutes]]
                  ? h.span
                      .class('t-secondary font-normal')
                      .children(
                        ` · worst ${windowName} in each ${step === 30 * 60_000 ? 'half hour' : `${step / 60_000} minutes`}`,
                      )
                  : null,
              ),
            chart(),
          ),
        h.p
          .class('rule-preview-note t-secondary')
          .attrs({ role: 'status', 'data-fired': fired === undefined || fired === 0 ? undefined : '' })
          .children(
            fired === undefined
              ? h.props.wanted === undefined
                ? 'Set a threshold to see where the rule would have fired.'
                : // One line on a phone, as the note it replaces is.
                  `A threshold ${h.props.wanted} shows where it fires.`
              : fired === 0
                ? 'It would not have fired in the last 24 hours.'
                : `It would have fired ${fired === 1 ? 'once' : `${fired} times`} in the last 24 hours.`,
          ),
      );
  },
});

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

/** The fields Enter sends focus to when the rule is missing what they hold, in the form's order. */
const NameInput = Html.ref('RuleName', 'input');
const WatchField = Html.ref('RuleWatch', 'fieldset');
const ThresholdInput = Html.ref('RuleThreshold', 'input');

const RuleEditorMessage = UiSchema.TaggedEnum({
  EditedName: { value: Schema.String },
  ChangedQuery: { query: NamedSeriesQuery },
  PickedOp: { value: Schema.String },
  EditedThreshold: { value: Schema.String },
  PickedMinutes: { value: Schema.String },
  PickedMissing: { value: Schema.String },
  ToggledNotify: { on: Schema.Boolean },
  ToggledEnabled: { on: Schema.Boolean },
  Submitted: {},
  /** Enter before the rule has all it needs: focus goes to the first field missing. */
  SubmittedIncomplete: {},
  SucceededSave: { rule: AlertRule },
  FailedSave: { reason: Schema.String },
  RequestedClose: {},
});

export const RuleEditorEvents = UiSchema.TaggedEnum({
  Saved: { rule: AlertRule },
  Closed: {},
});

export const RuleEditor = Html.component({
  name: 'RuleEditor',
  props: Schema.Struct({
    app: AppName,
    /** The page's stage: a new rule's. */
    stage: StageName,
    /** The rule edited; a new one when null. */
    rule: Schema.NullOr(AlertRule),
    /** A query to start a new rule from ("Create alert" on a chart). */
    draft: Schema.optional(SeriesQuery),
    /** The owner keeps it while it closes, so it fades out as it came in. */
    open: Schema.Boolean,
  }),
  model: Schema.Struct({
    name: Schema.String,
    query: NamedSeriesQuery,
    op: Op,
    threshold: Schema.String,
    minutes: Minutes,
    missing: AlertMissingData,
    notify: Schema.Boolean,
    enabled: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: RuleEditorMessage,
  events: RuleEditorEvents,
}).make({
  init: ($) => {
    const { rule, draft } = $.props;
    const start = rule?.query ?? draft ?? DEFAULT_QUERY;
    return {
      name: rule?.name ?? '',
      query: { id: 'a', ...plainQuery({ id: 'a', ...start }) },
      op: rule?.condition.op ?? 'above',
      threshold: rule === null ? '' : String(rule.condition.threshold),
      minutes: rule?.condition.minutes ?? 5,
      missing: rule?.missing ?? 'ok',
      notify: rule?.notify ?? true,
      enabled: rule?.enabled ?? true,
      error: null,
    };
  },
  update: {
    EditedName: ($, { value }) => $.evolve({ name: value }),
    ChangedQuery: ($, { query }) => $.evolve({ query }),
    PickedOp: ($, { value }) => (value === 'above' || value === 'below' ? $.evolve({ op: value }) : $.model),
    EditedThreshold: ($, { value }) => $.evolve({ threshold: value }),
    PickedMinutes: ($, { value }) => {
      const minutes = ALERT_WINDOWS.find((m) => String(m) === value);
      return minutes === undefined ? $.model : $.evolve({ minutes });
    },
    PickedMissing: ($, { value }) =>
      value === 'ok' || value === 'alarm' || value === 'keep' ? $.evolve({ missing: value }) : $.model,
    ToggledNotify: ($, { on }) => $.evolve({ notify: on }),
    ToggledEnabled: ($, { on }) => $.evolve({ enabled: on }),
    Submitted: ($) => {
      const input = inputFrom($.model, $.props.rule?.stage ?? $.props.stage);
      if (input === undefined) return $.model;
      const { rule, app } = $.props;
      const saved = Command.match({
        onSuccess: (r: AlertRule) => RuleEditorMessage.SucceededSave({ rule: r }),
        onFailure: (failure: Parameters<typeof failureMessage>[0]) =>
          RuleEditorMessage.FailedSave({ reason: failureMessage(failure) }),
      });
      return $.evolve({ error: null }).run(
        rule === null
          ? CreateAlertRule.make({ app, input }).pipe(saved)
          : UpdateAlertRule.make({ app, id: rule.id, input }).pipe(saved),
      );
    },
    SucceededSave: ($, { rule }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'saved-rule',
          title: $.props.rule === null ? `Created ${rule.name}` : `Saved ${rule.name}`,
          type: 'success',
        },
      }).emit(RuleEditorEvents.Saved({ rule })),
    FailedSave: ($, { reason }) => $.evolve({ error: reason }),
    // Missing or outside its unit's range, the threshold takes focus as a missing field does.
    SubmittedIncomplete: ($) => {
      const ref =
        $.model.name.trim() === ''
          ? NameInput
          : checkSeriesQuery(plainQuery($.model.query), { alert: true }) !== undefined
            ? WatchField
            : ThresholdInput;
      return $.run(HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop));
    },
    RequestedClose: ($) => $.emit(RuleEditorEvents.Closed()),
  },
  view: (h, model) => {
    const { app, rule } = h.props;
    const stage = StageName.make(rule?.stage ?? h.props.stage);
    const plain = plainQuery(model.query);
    const problem = checkSeriesQuery(plain, { alert: true });
    const unit = thresholdUnit(plain);
    const typed = parseThreshold(model.threshold);
    // A threshold its unit can't take ("5xx rate above 500%") is said under the field at once, in
    // the hint's place, and isn't saved or previewed: a line no value can reach scales the chart.
    const outOfRange = typed !== null && !inRange(typed, unit);
    const threshold = outOfRange ? null : typed;
    const running = h.isRunning(CreateAlertRule) || h.isRunning(UpdateAlertRule);
    const ready = inputFrom(model, stage) !== undefined;
    const id = (part: string) => h.id('rule', part);
    const choice = (
      key: string,
      label: string,
      value: string,
      options: ReadonlyArray<{ readonly value: string; readonly label: string }>,
      pick: (value: string) => typeof RuleEditorMessage.Type,
    ) =>
      // One grid item: the select's popup sits beside its trigger and would take a gap of its own.
      h.div.class('grid').children(
        SelectField(h, {
          key,
          props: { label, options, value },
          onEmit: { Picked: ({ value: next }) => pick(next) },
        }),
      );
    const toggle = (
      label: string,
      hint: string | null,
      checked: boolean,
      pick: (on: boolean) => typeof RuleEditorMessage.Type,
    ) =>
      h.label.class('flex items-start justify-between gap-4').children(
        h.span
          .class('grid gap-0.5')
          .children(
            h.span.class('field-label').children(label),
            hint === null ? null : h.span.class('field-hint').children(hint),
          ),
        h.input
          .class('toggle mt-0.5')
          .attrs({ type: 'checkbox', role: 'switch' })
          .checked(checked)
          .on('change', ({ checked: on }) => pick(on)),
      );
    // The values the unit takes, as the footer and the preview ask for them: "between 0 and 100".
    const wanted = outOfRange
      ? `${unit.max === undefined ? 'of ' : ''}${(unit.range ?? '').toLowerCase()}`
      : undefined;
    // What Create waits for, said beside it rather than left to a dead button.
    const needs = [
      model.name.trim() === '' ? 'a name' : undefined,
      wanted !== undefined ? `a threshold ${wanted}` : threshold === null ? 'a threshold' : undefined,
      problem === undefined ? undefined : 'a series a rule can watch',
    ].filter((n) => n !== undefined);
    const form = h.div.class('rule-editor-form').children(
      h.div.class('field').children(
        h.label.class('field-label').attr('for', id('name')).children('Name'),
        h.input
          .id(id('name'))
          .ref(NameInput)
          .class('ctl')
          .attrs({
            maxlength: '80',
            autocomplete: 'off',
            placeholder: problem === undefined ? describeQuery(plain) : 'Requests failing',
          })
          .value(model.name)
          .on('input', ({ value }) => RuleEditorMessage.EditedName({ value })),
      ),
      // Focusable from code alone: Enter lands here when the series is one a rule can't watch.
      h.fieldset
        .ref(WatchField)
        .class('field')
        .attr('tabindex', '-1')
        .children(
          h.legend.class('field-label mb-1').children('Watch'),
          h.div.class('rule-watch').children(
            QueryRow(h, {
              key: 'query',
              props: {
                query: model.query,
                app,
                stage,
                window: windowArgs(DAY, 0),
                removable: false,
                metrics: ALERT_METRICS,
                grouping: false,
                hideable: false,
              },
              onEmit: {
                Changed: ({ query }) => RuleEditorMessage.ChangedQuery({ query }),
                Removed: () => undefined,
              },
            }),
          ),
          problem === undefined
            ? null
            : h.p.class('field-error mt-1').attr('role', 'alert').children(problem),
        ),
      h.div.class('rule-condition').children(
        h.div.class('field').children(
          h.span.class('field-label').attr('aria-hidden', 'true').children('When it is'),
          choice('op', 'When it is', model.op, OPS, (value) => RuleEditorMessage.PickedOp({ value })),
        ),
        h.div.class('field').children(
          h.label.class('field-label').attr('for', id('threshold')).children('Threshold'),
          h.input
            .id(id('threshold'))
            .ref(ThresholdInput)
            .class('ctl tabular')
            .attrs({
              type: 'number',
              inputmode: 'decimal',
              step: String(unit.step),
              min: unit.min === undefined ? undefined : String(unit.min),
              max: unit.max === undefined ? undefined : String(unit.max),
              placeholder: '0',
              'aria-describedby': id('threshold-hint'),
              'aria-invalid': outOfRange ? 'true' : undefined,
            })
            .value(model.threshold)
            .on('input', ({ value }) => RuleEditorMessage.EditedThreshold({ value })),
          outOfRange
            ? h.span
                .id(id('threshold-hint'))
                .key('threshold-error')
                .class('field-error')
                .attr('role', 'alert')
                .children(unit.range ?? unit.hint)
            : h.span.id(id('threshold-hint')).key('threshold-hint').class('field-hint').children(unit.hint),
        ),
        h.div.class('field').children(
          h.span.class('field-label').attr('aria-hidden', 'true').children('Over the last'),
          choice('minutes', 'Over the last', String(model.minutes), WINDOWS, (value) =>
            RuleEditorMessage.PickedMinutes({ value }),
          ),
        ),
      ),
      h.div.class('field').children(
        h.span.class('field-label').attr('aria-hidden', 'true').children('When the window has no data'),
        h.div.class('w-64 max-w-full').children(
          choice(
            'missing',
            'When the window has no data',
            model.missing,
            (Object.keys(MISSING) as AlertMissingData[]).map((m) => ({ value: m, label: MISSING[m] })),
            (value) => RuleEditorMessage.PickedMissing({ value }),
          ),
        ),
        h.span
          .class('field-hint')
          .children(
            'No requests (or page loads, for a browser metric) behind a percentage or percentile, no values of a custom metric. Counts are never missing: none is 0.',
          ),
      ),
      h.div.class('grid gap-4 border-t border-[var(--divider)] pt-5').children(
        toggle(
          'Email when it fires and recovers',
          "Sent to the platform's alerts address, like uptime alerts.",
          model.notify,
          (on) => RuleEditorMessage.ToggledNotify({ on }),
        ),
        toggle('Enabled', null, model.enabled, (on) => RuleEditorMessage.ToggledEnabled({ on })),
      ),
      model.error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [model.error] }),
    );
    return Dialog(h, {
      key: 'dialog',
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        // Escape and Cancel close it, unless it's saving.
        RequestedClose: () => (running ? undefined : RuleEditorMessage.RequestedClose()),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dlg-backdrop')),
            dialog.viewport(h.div.class('dlg-viewport')).children(
              dialog.popup(h.div.class('dlg').attr('data-size', 'xl')).children(
                // The dialog checks its own fields, rather than the browser refusing a threshold
                // between the input's steps.
                h.form
                  .attr('novalidate', '')
                  .on('submit', () =>
                    running
                      ? undefined
                      : ready
                        ? RuleEditorMessage.Submitted()
                        : RuleEditorMessage.SubmittedIncomplete(),
                  )
                  .children(
                    h.div
                      .class('dlg-header')
                      .children(
                        dialog
                          .title(h.h2.class('dlg-title'))
                          .children(rule === null ? 'New alert rule' : `Edit ${rule.name}`),
                      ),
                    h.div.class('dlg-body gap-5').children(
                      dialog
                        .description(h.p.class('t-secondary max-w-[70ch] text-pretty'))
                        .children(`Checked every minute on ${stage}, over the window you choose.`),
                      h.div.class('rule-editor').children(
                        form,
                        problem === undefined
                          ? RulePreview(h, {
                              key: 'preview',
                              props: {
                                app,
                                stage,
                                query: plain,
                                op: model.op,
                                threshold,
                                ...(wanted === undefined ? {} : { wanted }),
                                minutes: model.minutes,
                              },
                            })
                          : PreviewPending(h, problem),
                      ),
                    ),
                    h.div.class('dlg-footer').children(
                      ready || running
                        ? null
                        : h.p
                            .id(id('needs'))
                            .class('dlg-footer-note')
                            .children(
                              `Needs ${needs.slice(0, -1).join(', ')}${needs.length > 1 ? ' and ' : ''}${needs.at(-1) ?? ''}.`,
                            ),
                      dialog
                        .close(
                          h.button
                            .class('btn')
                            .attrs({ type: 'button', 'aria-disabled': running ? 'true' : undefined }),
                        )
                        .children('Cancel'),
                      h.button
                        .class('btn')
                        .attrs({
                          type: 'submit',
                          'data-variant': 'primary',
                          'aria-disabled': running || !ready ? 'true' : undefined,
                          'aria-busy': running ? 'true' : undefined,
                          'aria-describedby': ready || running ? undefined : id('needs'),
                        })
                        .children(running ? 'Saving…' : rule === null ? 'Create rule' : 'Save rule'),
                    ),
                  ),
              ),
            ),
          ) ?? null,
        ),
    });
  },
});

/** The threshold typed, when it's a number. */
const parseThreshold = (text: string): number | null => {
  const n = Number(text);
  return text.trim() === '' || !Number.isFinite(n) ? null : n;
};

/**
 * The rule to save from the draft; undefined until it has a name, a threshold its unit can take and
 * a query a rule can watch.
 */
function inputFrom(
  model: {
    readonly name: string;
    readonly query: NamedSeriesQuery;
    readonly op: 'above' | 'below';
    readonly threshold: string;
    readonly minutes: (typeof ALERT_WINDOWS)[number];
    readonly missing: AlertMissingData;
    readonly notify: boolean;
    readonly enabled: boolean;
  },
  stage: string,
): AlertRuleInput | undefined {
  const plain = plainQuery(model.query);
  const threshold = parseThreshold(model.threshold);
  if (
    model.name.trim() === '' ||
    threshold === null ||
    !inRange(threshold, thresholdUnit(plain)) ||
    checkSeriesQuery(plain, { alert: true }) !== undefined
  )
    return undefined;
  return {
    name: model.name.trim(),
    stage,
    query: plain,
    condition: { op: model.op, threshold, minutes: model.minutes },
    missing: model.missing,
    notify: model.notify,
    enabled: model.enabled,
  };
}
