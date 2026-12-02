/**
 * A new alert rule, or one being edited, in a dialog: its name, the one
 * series it watches, the condition (above or below a threshold over a window
 * of minutes), a preview of where it would have fired over the last day,
 * what a window with no data counts as, and whether it emails and is on.
 * "Create alert" on a chart opens it with that chart's query (`draft`). The
 * draft lives in the Model until saved; the dialog stays open while saving
 * and when it fails, saying why.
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
import { Html } from 'effect/ui/html';
import { Dialog, ToastProvider } from 'effect/ui/kit';
import { firings, thresholdUnit, WINDOW_RES, windowLabel, worstWindows } from '#domain/alerts';
import { failureMessage, failureOf } from '#domain/errors';
import { plainQuery, viewResolution } from '#domain/view';
import { ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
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
          ? ChartSkeleton(h, 160)
          : h.div
              .class('chart-empty')
              .attr('role', 'alert')
              .style({ height: '160px' })
              .children(failureMessage(failure));
      }
      const merged = worstWindows(
        answer.timestamps.map((t) => Date.parse(t)),
        windows,
        step,
        op,
      );
      return TimeChart(
        h,
        {
          timestamps: merged.timestamps,
          stepMs: step,
          series: [{ key: 'a', label: describeQuery(query), color: 'var(--chart-1)', values: merged.values }],
          kind: 'line',
          unit: answer.unit,
          log: false,
          height: 160,
          ...(threshold === null ? {} : { threshold: { value: threshold, label: 'Threshold' } }),
          ariaLabel: `${describeQuery(query)}, last 24 hours`,
          markers: [],
          utc: h.reads.prefs.utc,
          now: read.at,
          zoomable: false,
        },
        { empty: 'No data in the last 24 hours' },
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
          .class('rule-preview-note t-small t-secondary')
          .attr('role', 'status')
          .children(
            fired === undefined
              ? 'Set a threshold to see where the rule would have fired.'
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
    RequestedClose: ($) => $.emit(RuleEditorEvents.Closed()),
  },
  view: (h, model) => {
    const { app, rule } = h.props;
    const stage = StageName.make(rule?.stage ?? h.props.stage);
    const plain = plainQuery(model.query);
    const problem = checkSeriesQuery(plain, { alert: true });
    const unit = thresholdUnit(plain);
    const threshold = parseThreshold(model.threshold);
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
    return Dialog(h, {
      key: 'dialog',
      props: { open: true },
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
              dialog.popup(h.div.class('dlg').attr('data-size', 'l')).children(
                h.form
                  .on('submit', () => (ready && !running ? RuleEditorMessage.Submitted() : undefined))
                  .children(
                    h.div
                      .class('dlg-header')
                      .children(
                        dialog
                          .title(h.h2.class('dlg-title'))
                          .children(rule === null ? 'New alert rule' : `Edit ${rule.name}`),
                      ),
                    h.div.class('dlg-body grid gap-6').children(
                      dialog
                        .description(h.p.class('t-secondary text-pretty'))
                        .children(
                          `On ${stage}. Checked every minute over the window, three minutes behind so the window's telemetry has arrived.`,
                        ),
                      h.div.class('field').children(
                        h.label.class('field-label').attr('for', id('name')).children('Name'),
                        h.input
                          .id(id('name'))
                          .class('ctl')
                          .attrs({
                            maxlength: '80',
                            autocomplete: 'off',
                            placeholder: problem === undefined ? describeQuery(plain) : 'Requests failing',
                          })
                          .value(model.name)
                          .on('input', ({ value }) => RuleEditorMessage.EditedName({ value })),
                      ),
                      h.fieldset.class('field').children(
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
                      ),
                      h.div.class('rule-condition').children(
                        h.div.class('field').children(
                          h.span.class('field-label').attr('aria-hidden', 'true').children('When it is'),
                          choice('op', 'When it is', model.op, OPS, (value) =>
                            RuleEditorMessage.PickedOp({ value }),
                          ),
                        ),
                        h.div.class('field').children(
                          h.label.class('field-label').attr('for', id('threshold')).children('Threshold'),
                          h.input
                            .id(id('threshold'))
                            .class('ctl tabular')
                            .attrs({
                              type: 'number',
                              inputmode: 'decimal',
                              step: String(unit.step),
                              min: unit.min === undefined ? undefined : String(unit.min),
                              max: unit.max === undefined ? undefined : String(unit.max),
                              placeholder: '0',
                              'aria-describedby': id('threshold-hint'),
                            })
                            .value(model.threshold)
                            .on('input', ({ value }) => RuleEditorMessage.EditedThreshold({ value })),
                          h.span.id(id('threshold-hint')).class('field-hint').children(unit.hint),
                        ),
                        h.div.class('field').children(
                          h.span.class('field-label').attr('aria-hidden', 'true').children('Over the last'),
                          choice('minutes', 'Over the last', String(model.minutes), WINDOWS, (value) =>
                            RuleEditorMessage.PickedMinutes({ value }),
                          ),
                        ),
                      ),
                      problem === undefined
                        ? RulePreview(h, {
                            key: 'preview',
                            props: {
                              app,
                              stage,
                              query: plain,
                              op: model.op,
                              threshold,
                              minutes: model.minutes,
                            },
                          })
                        : null,
                      h.div.class('field').children(
                        h.span
                          .class('field-label')
                          .attr('aria-hidden', 'true')
                          .children('When the window has no data'),
                        h.div.class('w-64').children(
                          choice(
                            'missing',
                            'When the window has no data',
                            model.missing,
                            (Object.keys(MISSING) as AlertMissingData[]).map((m) => ({
                              value: m,
                              label: MISSING[m],
                            })),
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
                        toggle('Enabled', null, model.enabled, (on) =>
                          RuleEditorMessage.ToggledEnabled({ on }),
                        ),
                      ),
                      model.error === null
                        ? null
                        : Flash(h, { tone: 'bad', alert: true, children: [model.error] }),
                    ),
                    h.div.class('dlg-footer').children(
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

/** The rule to save from the draft; undefined until it has a name, a threshold and a query a rule can watch. */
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
