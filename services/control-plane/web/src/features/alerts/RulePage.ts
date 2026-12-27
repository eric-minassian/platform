/**
 * One alert rule's page: what it watches, when it fires and whom it tells, changed in place, over
 * what that would have done to the last day. The draft stays on the page until it's saved, on
 * production through a review; pausing is done at once, with Undo. A rule not made yet is the same
 * page, started empty or from a chart's query (`draft`).
 */
import {
  ALERT_METRICS,
  ALERT_WINDOWS,
  AlertMissingData,
  AlertRule,
  type AlertRuleInput,
  describeQuery,
  NamedSeriesQuery,
  PROD_STAGE,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import {
  canBeMissing,
  draftOf,
  editedFields,
  inputFrom,
  inputOf,
  MISSING,
  missingFrom,
  newDraft,
  type RuleDraft,
  type RuleField,
  standing,
  startersOf,
  thresholdOf,
  thresholdProblem,
  thresholdSuffix,
  thresholdText,
  watchedOf,
  windowShort,
} from '#domain/alerts';
import { isStageName, liveOn } from '#domain/deployments';
import { ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { relShort } from '#domain/format';
import { sentenceCase } from '#domain/metrics';
import { plainQuery } from '#domain/view';
import { hereOf, rulesHref, stageOf } from '../../links.ts';
import { CreateAlertRule, ListAlertRules, RemoveAlertRule, UpdateAlertRule } from '../../queries/alerts.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { GetCustomMetrics } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { Diff, type DiffLine } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { awaited, heldHeight, heldRoom, HoldsHeights } from '../../ui/held.ts';
import { ItemHeader } from '../../ui/ItemHeader.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { missing, NotFound } from '../../ui/NotFound.ts';
import { Page } from '../../ui/Page.ts';
import { Button, EmptyState, Flash, Section, Skeleton, Status } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import { QueryRow } from '../metrics/QueryEditor.ts';
import { previewReading, RuleEffect, RulePreview } from './RulePreview.ts';

const MetricsRoute = AppRoute.subset(['Metrics']);

const DAY = { range: '24h' } as const;

const NameInput = Html.ref('RuleName', 'input');
const ThresholdInput = Html.ref('RuleThreshold', 'input');

const RulePageMessage = UiSchema.TaggedEnum({
  TypedName: { name: Schema.String },
  PickedStarter: { key: Schema.String },
  ChangedQuery: { query: NamedSeriesQuery },
  PickedOp: { op: Schema.Literals(['above', 'below']) },
  TypedThreshold: { text: Schema.String },
  PickedMinutes: { minutes: Schema.Literals(ALERT_WINDOWS) },
  PickedMissing: { missing: AlertMissingData },
  ToggledNotify: { on: Schema.Boolean },
  /** Save, or Enter in a field: what the rule still needs takes focus instead. */
  RequestedSave: {},
  ConfirmedSave: {},
  ClosedReview: {},
  SucceededSave: { rule: AlertRule },
  FailedSave: { failure: ApiFailure },
  /** Pause, or Resume: on production it's reviewed first. */
  RequestedPause: { enabled: Schema.Boolean },
  ConfirmedPause: {},
  ClosedPause: {},
  SucceededPause: { rule: AlertRule },
  FailedPause: { enabled: Schema.Boolean, failure: ApiFailure },
  RequestedDelete: {},
  ConfirmedDelete: {},
  ClosedDelete: {},
  SucceededDelete: { id: Schema.String, name: Schema.String },
  FailedDelete: { failure: ApiFailure },
});
type RulePageMessage = typeof RulePageMessage.Type;

const Draft = Schema.Struct({
  name: Schema.String,
  query: Schema.NullOr(NamedSeriesQuery),
  op: Schema.Literals(['above', 'below']),
  threshold: Schema.String,
  minutes: Schema.Literals(ALERT_WINDOWS),
  missing: AlertMissingData,
  notify: Schema.Boolean,
});

/** Each of a rule's settings as a line of its review. */
const REVIEWED: ReadonlyArray<{
  readonly field: RuleField;
  readonly label: string;
  readonly value: (input: AlertRuleInput) => string | undefined;
  readonly prose?: boolean;
}> = [
  { field: 'name', label: 'name', value: (r) => r.name, prose: true },
  { field: 'query', label: 'watches', value: (r) => describeQuery(r.query), prose: true },
  { field: 'op', label: 'condition', value: (r) => r.condition.op, prose: true },
  {
    field: 'threshold',
    label: 'threshold',
    value: (r) => thresholdText(r.query, r.condition.threshold),
  },
  { field: 'minutes', label: 'window', value: (r) => windowShort(r.condition.minutes), prose: true },
  {
    field: 'missing',
    label: 'no data',
    value: (r) => (canBeMissing(r.query) ? MISSING[r.missing].says : undefined),
    prose: true,
  },
  { field: 'notify', label: 'email', value: (r) => (r.notify ? 'on' : 'off') },
];

/** What saving changes: the settings it adds, or the old value of each beside its new one. */
const reviewLines = (input: AlertRuleInput, saved: AlertRuleInput | undefined): ReadonlyArray<DiffLine> =>
  REVIEWED.flatMap(({ label, value, prose }): ReadonlyArray<DiffLine> => {
    const now = value(input);
    const was = saved === undefined ? undefined : value(saved);
    const line = (kind: DiffLine['kind'], text: string): DiffLine => ({
      kind,
      field: label,
      value: text,
      ...(prose === undefined ? {} : { prose }),
    });
    if (now === was) return now === undefined ? [] : [line('same', now)];
    return [
      ...(was === undefined ? [] : [line('removed', was)]),
      ...(now === undefined ? [] : [line('added', now)]),
    ];
  });

export const RulePage = Html.component({
  name: 'RulePage',
  props: Schema.Struct({ route: MetricsRoute }),
  model: Schema.Struct({
    /** The rule as it's being changed; null while it's as saved. */
    draft: Schema.NullOr(Draft),
    /** The last threshold its unit can take, which the preview stays at while another is typed. */
    threshold: Schema.NullOr(Schema.Finite),
    reviewing: Schema.Boolean,
    deleting: Schema.Boolean,
    /** Reviewing Pause, or Resume (`enabled`): kept while the dialog closes, once the rule has changed. */
    pausing: Schema.NullOr(Schema.Struct({ enabled: Schema.Boolean, open: Schema.Boolean })),
    /** The pause, or the resume, is being made: what saving a change runs too. */
    switching: Schema.Boolean,
    /** The rule while it's deleted: gone from the list before the page has left. */
    leaving: Schema.NullOr(AlertRule),
    /** Why the last save or delete failed. */
    error: Schema.NullOr(Schema.String),
    /** When the page opened: an older answer may not have a rule made since. */
    opened: Schema.Finite,
  }),
  message: RulePageMessage,
  queries: {
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.route.params.app }) },
    // What a new rule can start from: what the stage runs, and the metrics its code records.
    summary: {
      query: GetAppSummary,
      args: ({ props: { route } }) =>
        route.search.rule === undefined ? { app: route.params.app } : undefined,
    },
    live: {
      query: GetDeployment,
      args: ({ props: { route }, queries }) => liveOn(queries.summary, stageOf(route)),
    },
    custom: {
      query: GetCustomMetrics,
      args: ({ props: { route } }) =>
        route.search.rule === undefined
          ? { app: route.params.app, stage: stageOf(route), window: windowArgs(DAY, 0) }
          : undefined,
    },
  },
}).make({
  init: ({ props: { route } }) => ({
    draft: route.search.rule === undefined ? newDraft(route.search.draft) : null,
    threshold: null,
    reviewing: false,
    deleting: false,
    pausing: null,
    switching: false,
    leaving: null,
    error: null,
    opened: Date.now(),
  }),
  update: ($, message) => {
    const { route } = $.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const { rules, live, custom } = $.queries;
    const rule = AsyncResult.isSuccess(rules)
      ? rules.value.find((r) => r.id === route.search.rule)
      : undefined;
    const saved = rule === undefined ? undefined : draftOf(rule);
    const draft = $.model.draft ?? saved;
    /** A change to a field. */
    const change = (patch: Partial<RuleDraft>) => {
      if (draft === undefined) return $.model;
      const next: RuleDraft = { ...draft, ...patch };
      const threshold = thresholdOf(next);
      return $.evolve({
        draft: () => next,
        error: null,
        threshold: (last) => (next.threshold.trim() === '' ? null : (threshold ?? last)),
      });
    };
    const focus = (field: RuleField) =>
      field === 'name'
        ? HtmlCommand.Focus.make({ ref: NameInput }).pipe(Command.asNoop)
        : HtmlCommand.Focus.make({ ref: ThresholdInput }).pipe(Command.asNoop);
    const patch = (search: Parameters<typeof Router.patchSearch<typeof MetricsRoute, typeof route>>[2]) =>
      Router.patchSearch(MetricsRoute, route, search, { history: 'replace' }).pipe(Command.asNoop);
    const save = () => {
      const input = draft === undefined ? undefined : inputFrom(draft, stage, rule?.enabled ?? true);
      if (input === undefined) return $.model;
      const settled = Command.match({
        onSuccess: (made: AlertRule) => RulePageMessage.SucceededSave({ rule: made }),
        onFailure: (failure: ApiFailure) => RulePageMessage.FailedSave({ failure }),
      });
      return $.evolve({ error: null }).run(
        rule === undefined
          ? CreateAlertRule.make({ app, input }).pipe(settled)
          : UpdateAlertRule.make({ app, id: rule.id, input }).pipe(settled),
      );
    };
    const pause = (enabled: boolean) =>
      rule === undefined
        ? $.model
        : $.evolve({ switching: true, error: null }).run(
            UpdateAlertRule.make({ app, id: rule.id, input: { ...inputOf(rule), enabled } }).pipe(
              Command.match({
                onSuccess: (now: AlertRule) => RulePageMessage.SucceededPause({ rule: now }),
                onFailure: (failure: ApiFailure) => RulePageMessage.FailedPause({ enabled, failure }),
              }),
            ),
          );

    return RulePageMessage.match(message, {
      TypedName: ({ name }) => change({ name }),
      PickedStarter: ({ key }) => {
        const starter = startersOf(
          AsyncResult.isSuccess(live) ? live.value.manifest : undefined,
          AsyncResult.isSuccess(custom) ? custom.value.value.metrics.map((m) => m.name) : [],
        ).find((s) => s.key === key);
        if (starter === undefined || draft === undefined) return $.model;
        return $.evolve({
          draft: () => ({ ...draft, query: { ...starter.query, id: 'a' } }),
          error: null,
        }).run(focus(draft.name.trim() === '' ? 'name' : 'threshold'));
      },
      ChangedQuery: ({ query }) => change({ query }),
      PickedOp: ({ op }) => change({ op }),
      TypedThreshold: ({ text }) => change({ threshold: text }),
      PickedMinutes: ({ minutes }) => change({ minutes }),
      PickedMissing: ({ missing: kept }) => change({ missing: kept }),
      ToggledNotify: ({ on }) => change({ notify: on }),
      RequestedSave: () => {
        if (draft === undefined) return $.model;
        const needs = missingFrom(draft);
        if (needs !== undefined) return needs.field === 'query' ? $.model : $.run(focus(needs.field));
        if (saved !== undefined && editedFields(draft, saved).size === 0) return $.model;
        return stage === PROD_STAGE ? $.evolve({ reviewing: true, error: null }) : save();
      },
      ConfirmedSave: () => save(),
      ClosedReview: () => $.evolve({ reviewing: false, error: null }),
      SucceededSave: ({ rule: made }) => {
        const isNew = route.search.rule === undefined;
        const step = $.evolve({ reviewing: false, draft: null, threshold: null }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: 'saved-rule',
            title: isNew ? 'Created the rule' : 'Saved the rule',
            type: 'success',
          },
        });
        return isNew ? step.run(patch({ rule: made.id, new: undefined, draft: undefined })) : step;
      },
      FailedSave: ({ failure }) => $.evolve({ error: () => failureMessage(failure) }),
      RequestedPause: ({ enabled }) =>
        stage === PROD_STAGE
          ? $.evolve({ pausing: () => ({ enabled, open: true }), error: null })
          : pause(enabled),
      ConfirmedPause: () => ($.model.pausing === null ? $.model : pause($.model.pausing.enabled)),
      ClosedPause: () =>
        $.evolve({ pausing: (asked) => (asked === null ? null : { ...asked, open: false }), error: null }),
      SucceededPause: ({ rule: now }) => {
        const done = $.evolve({
          pausing: (asked) => (asked === null ? null : { ...asked, open: false }),
          switching: false,
          error: null,
        });
        // A reviewed change isn't undone in one press, and a rule that's on has no pause to undo.
        return now.enabled || now.stage === PROD_STAGE
          ? done.send(WorkKey, WorkMessage.Withdrew({ id: `rule:${now.id}` })).send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: {
                id: 'rule-paused',
                title: `${now.enabled ? 'Resumed' : 'Paused'} ${now.name}`,
                type: 'success',
              },
            })
          : done.send(
              WorkKey,
              WorkMessage.Offered({
                id: `rule:${now.id}`,
                title: `Paused ${now.name}`,
                done: `Resumed ${now.name}`,
                undo: Undo.ResumesRule({ app, rule: now.id }),
              }),
            );
      },
      FailedPause: ({ enabled, failure }) =>
        $.model.pausing?.open
          ? $.evolve({ switching: false, error: () => failureMessage(failure) })
          : $.evolve({ switching: false }).send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: {
                id: 'rule-pause-failed',
                title: `Couldn’t ${enabled ? 'resume' : 'pause'} the rule`,
                description: failureMessage(failure),
                type: 'error',
              },
            }),
      RequestedDelete: () => $.evolve({ deleting: true, error: null }),
      ClosedDelete: () => $.evolve({ deleting: false, error: null }),
      ConfirmedDelete: () =>
        rule === undefined
          ? $.model
          : $.evolve({ leaving: () => rule, error: null }).run(
              RemoveAlertRule.make({ app, stage: rule.stage, id: rule.id }).pipe(
                Command.match({
                  onSuccess: () => RulePageMessage.SucceededDelete({ id: rule.id, name: rule.name }),
                  onFailure: (failure: ApiFailure) => RulePageMessage.FailedDelete({ failure }),
                }),
              ),
            ),
      SucceededDelete: ({ id, name }) =>
        $.evolve({ deleting: false })
          // Its pause can't be undone any more.
          .send(WorkKey, WorkMessage.Withdrew({ id: `rule:${id}` }))
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: 'deleted-rule', title: `Deleted ${name}`, type: 'success' },
          })
          .run(patch({ rule: undefined })),
      FailedDelete: ({ failure }) => $.evolve({ leaving: null, error: () => failureMessage(failure) }),
    });
  },
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const here = hereOf(route);
    const id = route.search.rule;
    const isNew = id === undefined;
    const { rules, live, summary, custom } = h.queries;
    const listed = AsyncResult.isSuccess(rules) ? rules.value : undefined;
    const rule = listed?.find((r) => r.id === id) ?? model.leaving ?? undefined;
    const back = { href: rulesHref(app, here), label: 'All alert rules' };
    const heldKey = `${app}/${stage}/${id ?? 'new'}`;

    if (!isNew && rule === undefined) {
      // One just made, here or elsewhere, isn't in an answer older than this page.
      const unsure =
        AsyncResult.isInitial(rules) ||
        (AsyncResult.isSuccess(rules) && rules.waiting && rules.timestamp <= model.opened);
      if (unsure) return Page(h, { children: held(h, heldKey) });
      const failure = failureOf(rules);
      if (listed === undefined && failure !== undefined)
        return Page(h, {
          children: ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load the rule', failure } }),
        });
      return Page(h, {
        children: NotFound(h, {
          title: missing(h, 'alert rule', id, `on ${stage}`),
          body: 'It may have been deleted. Activity keeps what happened to it.',
          action: back,
        }),
      });
    }
    // A link that lost its stage: the rule is there, on its own.
    if (rule !== undefined && rule.stage !== stage)
      return Page(h, {
        children: NotFound(h, {
          title: missing(h, 'alert rule', rule.id, `on ${stage}`),
          body: `${rule.name} is a rule on ${rule.stage}. Each stage has its own.`,
          action: isStageName(rule.stage)
            ? {
                href: rulesHref(app, { ...here, stage: rule.stage }, { rule: rule.id }),
                label: `Open it on ${rule.stage}`,
              }
            : back,
        }),
      });

    const saved = rule === undefined ? undefined : draftOf(rule);
    const draft: RuleDraft = model.draft ?? saved ?? newDraft(undefined);
    const query = draft.query === null ? undefined : plainQuery(draft.query);
    const edited: ReadonlySet<RuleField> = saved === undefined ? new Set() : editedFields(draft, saved);
    const problem = query === undefined ? undefined : thresholdProblem(query, draft.threshold);
    const valid = thresholdOf(draft) ?? model.threshold ?? undefined;
    const needs = missingFrom(draft);
    const off = needs?.why ?? (saved !== undefined && edited.size === 0 ? 'Nothing to save.' : undefined);
    const input = inputFrom(draft, stage, rule?.enabled ?? true);
    const pausing = model.switching;
    const firing = rule !== undefined && rule.enabled && rule.state === 'alarm';
    const saving = h.isRunning(CreateAlertRule) || (h.isRunning(UpdateAlertRule) && !pausing);
    const onEnter = ({ key, repeat, composing }: Html.KeyPayload) =>
      key === 'Enter' && !repeat && !composing ? RulePageMessage.RequestedSave() : undefined;
    const label = isNew ? 'Create rule' : 'Save rule';
    const title = draft.name.trim() || (isNew ? 'New rule' : (rule?.name ?? 'Alert rule'));

    const state = rule === undefined ? h.span.class('t-secondary').children('Not saved') : StateOf(h, rule);
    const watched = query === undefined ? undefined : watchedOf(query);
    const header = ItemHeader(h, {
      title,
      noun: 'Alert rule',
      held: heldKey,
      field: h.span
        .class('item-title-grow')
        .attr('data-text', draft.name === '' ? 'Rule name' : draft.name)
        .children(
          h.input
            .key('name')
            .ref(NameInput)
            .class('item-title-field')
            .attrs({
              type: 'text',
              'aria-label': 'Rule name',
              placeholder: 'Rule name',
              maxlength: '80',
              autocomplete: 'off',
              spellcheck: 'false',
            })
            .value(draft.name)
            .on('input', ({ value }) => RulePageMessage.TypedName({ name: value }))
            .on('keydown', onEnter),
        ),
      facts: [
        state,
        watched === undefined
          ? null
          : [
              sentenceCase(watched.what),
              ...(watched.of === undefined
                ? []
                : [' of ', h.span.class(watched.named && 'mono').children(watched.of)]),
            ],
      ],
      actions: [
        rule === undefined
          ? null
          : Button(h, { size: 's', icon: rule.enabled ? 'pause' : 'play', disabled: pausing })
              .key('pause')
              .attr('aria-busy', pausing ? 'true' : undefined)
              .on('click', () =>
                pausing ? undefined : RulePageMessage.RequestedPause({ enabled: !rule.enabled }),
              )
              .children(rule.enabled ? 'Pause' : 'Resume'),
        rule === undefined
          ? null
          : Button(h, { size: 's', icon: 'trash', variant: 'danger' })
              .key('delete')
              .on('click', RulePageMessage.RequestedDelete())
              .children('Delete'),
        off !== undefined && !saving
          ? WhyOff(h, { key: 'off', props: { label, why: off, variant: 'primary' } })
          : Button(h, { size: 's', variant: 'primary', disabled: saving })
              .key('save')
              .attr('aria-busy', saving ? 'true' : undefined)
              .on('click', () => (saving ? undefined : RulePageMessage.RequestedSave()))
              .children(saving ? 'Saving…' : label),
      ],
    });

    const row = <C extends View.Children<RulePageMessage>>(
      key: string,
      name: string,
      children: C,
      bad = false,
    ) =>
      h.div
        .key(key)
        .class('rule-row')
        .attr('data-bad', bad ? '' : undefined)
        .children(
          h.span.class('rule-row-name').attr('aria-hidden', 'true').children(name),
          h.div.class('rule-row-value').children(children),
        );
    /** A setting that isn't saved yet has a dot after it. */
    const mark = (...fields: ReadonlyArray<RuleField>) =>
      fields.some((field) => edited.has(field))
        ? h.span
            .key(`edited:${fields[0]}`)
            .class('rule-edited')
            .attrs({ title: 'Edited, not saved' })
            .children(h.span.class('sr-only').children('Edited, not saved'))
        : null;

    const errorId = h.id('rule-threshold-error');
    const suffix = query === undefined ? undefined : thresholdSuffix(query);
    const starters = startersOf(
      AsyncResult.isSuccess(live) ? live.value.manifest : undefined,
      AsyncResult.isSuccess(custom) ? custom.value.value.metrics.map((m) => m.name) : [],
    );
    const form = h.div
      .key('form')
      .class('rule-form')
      .onMount(HoldsHeights({ key: `rule-form:${heldKey}` }))
      .attrs({ role: 'group', 'aria-label': 'When it fires' })
      .children(
        row('when', 'When', [
          draft.query === null
            ? MenuButton(h, {
                key: 'starter',
                props: {
                  look: 'picker',
                  size: 's',
                  icon: 'chart-line',
                  text: 'Choose a series',
                  entries: starters.map((s) => ({ value: s.key, label: s.label, group: s.group })),
                  // The list is what the stage runs; every series there is would then lose some.
                  disabled: awaited(summary, live),
                },
                onEmit: { Picked: ({ value }) => RulePageMessage.PickedStarter({ key: value }) },
              })
            : QueryRow(h, {
                key: 'query',
                props: {
                  query: draft.query,
                  app,
                  stage,
                  window: windowArgs(DAY, 0),
                  metrics: ALERT_METRICS,
                  grouping: false,
                  look: 'row',
                },
                onEmit: { Changed: ({ query: next }) => RulePageMessage.ChangedQuery({ query: next }) },
              }),
          mark('query'),
        ]),
        row(
          'is',
          'is',
          [
            Segments(h, {
              label: 'Fires when it is',
              value: draft.op,
              choices: [
                { value: 'above', label: 'Above' },
                { value: 'below', label: 'Below' },
              ],
              onPick: (op) => RulePageMessage.PickedOp({ op }),
            })
              .key('op')
              .attr('data-size', 's'),
            mark('op'),
            h.div
              .key('threshold')
              .class('ctl-wrap rule-threshold')
              .children(
                h.input
                  .ref(ThresholdInput)
                  .class('ctl tabular')
                  .attrs({
                    type: 'text',
                    inputmode: 'decimal',
                    'data-size': 's',
                    'aria-label': suffix === undefined ? 'Threshold' : `Threshold, ${suffix}`,
                    'aria-invalid': problem === undefined ? undefined : 'true',
                    'aria-describedby': problem === undefined ? undefined : errorId,
                    autocomplete: 'off',
                    spellcheck: 'false',
                  })
                  .disabled(query === undefined)
                  .value(draft.threshold)
                  .on('input', ({ value }) => RulePageMessage.TypedThreshold({ text: value }))
                  .on('keydown', onEnter),
                suffix === undefined
                  ? null
                  : h.span.class('ctl-end').attr('aria-hidden', 'true').children(suffix),
              ),
            mark('threshold'),
            problem === undefined
              ? null
              : h.p.key('problem').id(errorId).class('field-error').attr('role', 'alert').children(problem),
          ],
          problem !== undefined,
        ),
        row('over', 'over', [
          Segments(h, {
            label: 'Over the last',
            value: String(draft.minutes),
            choices: ALERT_WINDOWS.map((m) => ({ value: String(m), label: windowShort(m) })),
            onPick: (value) =>
              RulePageMessage.PickedMinutes({
                minutes: ALERT_WINDOWS.find((m) => String(m) === value) ?? draft.minutes,
              }),
          })
            .key('minutes')
            .attr('data-size', 's'),
          mark('minutes'),
        ]),
        query === undefined || !canBeMissing(query)
          ? null
          : row('missing', 'No data', [
              Segments(h, {
                label: 'When there is no data',
                value: draft.missing,
                choices: AlertMissingData.literals.map((value) => ({
                  value,
                  label: MISSING[value].label,
                })),
                onPick: (kept) => RulePageMessage.PickedMissing({ missing: kept }),
              })
                .key('missing')
                .attr('data-size', 's'),
              mark('missing'),
            ]),
        row('notify', 'Notify', [
          h.label
            .key('email')
            .class('rule-check')
            .children(
              h.input
                .class('check')
                .attrs({ type: 'checkbox' })
                .checked(draft.notify)
                .on('change', ({ checked }) => RulePageMessage.ToggledNotify({ on: checked })),
              'Email the platform’s alerts address when it fires and when it recovers',
            ),
          mark('notify'),
        ]),
      );

    const watches = query === undefined || needs?.field === 'query' ? undefined : query;
    const sameSeries = !edited.has('query');
    const changedCondition = (['op', 'threshold', 'minutes', 'missing'] as const).some((field) =>
      edited.has(field),
    );
    const preview =
      watches === undefined
        ? Section(h, {
            title: 'Preview',
            note: 'last 24 hours',
            children: [
              h.div.class('rule-chart rule-chart-none').children(
                EmptyState(h, {
                  icon: 'chart-line',
                  title:
                    query === undefined
                      ? 'Choose a series to see when this rule would have fired'
                      : (needs?.why ?? ''),
                }),
              ),
            ],
          }).key('preview')
        : RulePreview(h, {
            key: 'preview',
            props: {
              app,
              stage,
              held: `rule-preview:${heldKey}`,
              query: watches,
              op: draft.op,
              threshold: valid ?? null,
              stale: problem !== undefined,
              minutes: draft.minutes,
              missing: draft.missing,
              firingSince:
                rule?.enabled === true &&
                rule.state === 'alarm' &&
                rule.stateSince !== undefined &&
                sameSeries &&
                !changedCondition
                  ? Date.parse(rule.stateSince)
                  : null,
              saved:
                rule !== undefined && sameSeries && changedCondition
                  ? { condition: rule.condition, missing: rule.missing }
                  : null,
            },
          });

    return Page(h, {
      children: [
        header,
        model.error === null || model.reviewing || model.deleting
          ? null
          : Flash(h, {
              tone: 'bad',
              alert: true,
              title: 'Couldn’t save the rule',
              children: [model.error],
            }).key('error'),
        form,
        preview,
        ReviewDialog(h, {
          key: 'review',
          open: model.reviewing,
          title: isNew ? 'Create alert rule' : 'Save alert rule',
          where: { app, stage },
          target: ['alert rule ', h.b.children(title)],
          body:
            input === undefined
              ? []
              : [
                  Diff(h, {
                    head: input.name,
                    prose: true,
                    icon: 'bell',
                    end:
                      watched?.of === undefined
                        ? watched?.what
                        : [`${watched.what} of `, h.span.class(watched.named && 'mono').children(watched.of)],
                    lines: reviewLines(input, rule === undefined ? undefined : inputOf(rule)),
                  }),
                  RuleEffect(h, {
                    key: 'effect',
                    props: {
                      app,
                      stage,
                      query: input.query,
                      condition: input.condition,
                      missing: input.missing,
                      firing,
                    },
                  }),
                ],
          confirmLabel: label,
          running: saving,
          error: model.error,
          onConfirm: RulePageMessage.ConfirmedSave(),
          onClose: RulePageMessage.ClosedReview(),
        }),
        ReviewDialog(h, {
          key: 'pause',
          open: model.pausing?.open === true,
          title: model.pausing?.enabled ? 'Resume alert rule' : 'Pause alert rule',
          where: { app, stage },
          target: ['alert rule ', h.b.children(rule?.name ?? '')],
          description: model.pausing?.enabled
            ? 'It’s checked every minute again, and fires when its condition is met.'
            : firing
              ? 'The rule stops checking until it’s resumed, and its open issue closes.'
              : 'The rule stops checking until it’s resumed.',
          confirmLabel: model.pausing?.enabled ? 'Resume rule' : 'Pause rule',
          running: pausing,
          error: model.error,
          onConfirm: RulePageMessage.ConfirmedPause(),
          onClose: RulePageMessage.ClosedPause(),
        }),
        ReviewDialog(h, {
          key: 'delete',
          open: model.deleting,
          title: 'Delete alert rule',
          where: { app, stage },
          target: ['alert rule ', h.b.children(rule?.name ?? '')],
          description: firing
            ? 'The rule stops checking, and its open issue goes with it. Activity keeps the changes made to it.'
            : 'The rule stops checking. Activity keeps the changes made to it.',
          confirmLabel: 'Delete rule',
          danger: true,
          running: h.isRunning(RemoveAlertRule),
          error: model.error,
          onConfirm: RulePageMessage.ConfirmedDelete(),
          onClose: RulePageMessage.ClosedDelete(),
        }),
      ],
    });
  },
});

/** " for 44m", where it's known since when. */
const StateOf = <M>(h: Html.H<M>, rule: AlertRule) => {
  const { tone, label, since } = standing(rule);
  const lasted = since === undefined ? '' : ` for ${relShort(since).replace(/^now$/, 'under a minute')}`;
  return Status(h, tone, `${label}${lasted}`, { live: tone === 'bad' });
};

/** The page while its rule is read: its header, its rows and its chart, in their places. */
const held = <M>(h: Html.H<M>, key: string) => [
  ItemHeader(h, {
    title: undefined,
    noun: 'Alert rule',
    held: key,
    facts: [undefined, undefined],
    usual: [72, 180],
    actions: [undefined, undefined, undefined],
    likely: ['Pause', 'Delete', 76],
  }),
  h.div
    .class('rule-form')
    .style({ minHeight: heldHeight(`rule-form:${key}`) })
    .attr('aria-hidden', 'true')
    .children(
      ['When', 'is', 'over', 'Notify'].map((name, i) =>
        h.div
          .key(name)
          .class('rule-row')
          .children(
            h.span.class('rule-row-name').children(name),
            h.div
              .class('rule-row-value')
              .children(
                Skeleton(h, ['h-7 w-96 max-w-full', 'h-7 w-60', 'h-[26px] w-80 max-w-full', 'h-3 w-72'][i]!),
              ),
          ),
      ),
    ),
  Section(h, {
    ...previewReading(h),
    children: [h.div.class('rule-chart').children(Skeleton(h, 'h-[180px] w-full'))],
  }).style(heldRoom(`rule-preview:${key}`, true)),
];
