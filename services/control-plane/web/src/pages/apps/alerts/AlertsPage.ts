/**
 * Alert rules on the stage: what each watches, its state, the metric with its
 * threshold over the page's window, and every state change. A rule is
 * evaluated each minute over its window; firing and recovering email the
 * platform's alerts address when `notify` is on. The open rule (`rule`) and a
 * query to start a new one from (`draft`) live in the URL.
 */
import type { AlertRule } from '@ericminassian/platform-core';
import { describeQuery } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { describeCondition, rulesElsewhere, STATE, stateRank, valueOf } from '#domain/alerts';
import { failureMessage, failureOf } from '#domain/errors';
import { relTime } from '#domain/format';
import { zoomTo } from '#domain/time';
import { AlertHistory } from '../../../features/alerts/AlertHistory.ts';
import { RuleDetail } from '../../../features/alerts/RuleDetail.ts';
import { RuleEditor } from '../../../features/alerts/RuleEditor.ts';
import { alertsHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { ListAlertRules } from '../../../queries/alerts.ts';
import { AppRoute } from '../../../routes.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, PageHeader, Panel, Skeleton, StatusChip } from '../../../ui/parts.ts';

const AlertsRoute = AppRoute.subset(['Alerts']);

/** Which rule the editor holds: none, a new one, or one being edited. */
const Editing = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('New', {}),
  Schema.TaggedStruct('Rule', { id: Schema.String }),
]);

const AlertsMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClickedRule: { id: Schema.String },
  EditedRule: { id: Schema.String },
  ClosedEditor: {},
  SavedRule: { id: Schema.String },
  DeletedRule: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const AlertsPage = Html.component({
  name: 'AlertsPage',
  props: Schema.Struct({ route: AlertsRoute }),
  model: Schema.Struct({ editing: Editing }),
  message: AlertsMessage,
  queries: {
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.route.params.app }) },
  },
}).make({
  // A link with a draft opens the editor on it.
  init: ($) => ({ editing: $.props.route.search.draft === undefined ? { _tag: 'None' } : { _tag: 'New' } }),
  update: {
    ClickedNew: ($) => $.evolve({ editing: { _tag: 'New' } }),
    // Picking a rule replaces the entry: Back leaves the page rather than stepping through rules.
    ClickedRule: ($, { id }) =>
      $.run(
        Router.patchSearch(AlertsRoute, $.props.route, { rule: id }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    EditedRule: ($, { id }) => $.evolve({ editing: { _tag: 'Rule', id } }),
    ClosedEditor: ($) =>
      $.evolve({ editing: { _tag: 'None' } }).run(
        Router.patchSearch(AlertsRoute, $.props.route, { draft: undefined }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    SavedRule: ($, { id }) =>
      $.evolve({ editing: { _tag: 'None' } }).run(
        Router.patchSearch(
          AlertsRoute,
          $.props.route,
          { rule: id, draft: undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    DeletedRule: ($) =>
      $.run(
        Router.patchSearch(AlertsRoute, $.props.route, { rule: undefined }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    ZoomedChart: ($, { from, to }) =>
      $.run(
        Router.patchSearch(AlertsRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      ),
  },
  head: ({ props }) => [Head.title(pageTitle('Alerts', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const result = h.queries.rules;
    const all = AsyncResult.isSuccess(result) ? result.value : [];
    const rules = all.filter((r) => r.stage === stage).toSorted((a, b) => stateRank(a) - stateRank(b));
    const elsewhere = all.length - rules.length;
    const loaded = AsyncResult.isSuccess(result);
    const selected = rules.find((r) => r.id === route.search.rule) ?? rules[0];
    const editing = model.editing;
    const edited = editing._tag === 'Rule' ? all.find((r) => r.id === editing.id) : undefined;
    const failure = failureOf(result);
    const newRule = (variant: 'primary' | 'normal') =>
      Button(h, { variant, icon: 'add-plus' }).on('click', AlertsMessage.ClickedNew()).children('New rule');
    const row = (r: AlertRule) => {
      const pick = AlertsMessage.ClickedRule({ id: r.id });
      // The rule's name is its link (to share, or open in a tab); the rest of the row opens it here.
      const cell = () => h.td.on('click', pick);
      return h.tr
        .key(r.id)
        .attrs({
          'data-clickable': '',
          tabindex: '0',
          'aria-selected': r.id === selected?.id ? 'true' : 'false',
        })
        .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? pick : undefined), {
          preventDefault: true,
        })
        .children(
          cell().children(
            r.enabled
              ? StatusChip(h, STATE[r.state].tone, STATE[r.state].label)
              : StatusChip(h, 'muted', 'Paused'),
          ),
          h.td.attr('data-truncate', '').children(
            h.div.class('grid min-w-0 max-w-[40rem] gap-0.5').children(
              h.a
                .class('link block truncate font-medium')
                .attrs({
                  href: alertsHref(app, { time, stage }, { rule: r.id }),
                  'data-plain': '',
                  tabindex: '-1',
                })
                .children(r.name),
              // Wraps rather than cutting off: on a phone the threshold is the part one would lose.
              h.span
                .class('t-small t-secondary text-pretty')
                .children(`${describeQuery(r.query)} ${describeCondition(r)}`),
            ),
          ),
          cell().attr('data-numeric', '').children(valueOf(r)),
          cell().class('t-secondary whitespace-nowrap tabular max-sm:hidden').children(relTime(r.stateSince)),
          cell()
            .class('max-sm:hidden')
            .children(
              r.notify
                ? h.span
                    .class('relative inline-flex t-secondary')
                    .children(
                      Icon(h, 'notification'),
                      h.span.class('sr-only').children('Emails when it fires and recovers'),
                    )
                : h.span
                    .class('relative inline-flex t-secondary')
                    .children(
                      h.span.attr('aria-hidden', 'true').children('—'),
                      h.span.class('sr-only').children('No email'),
                    ),
            ),
        );
    };
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Alerts',
          description:
            loaded && rules.length === 0 && elsewhere > 0
              ? `Each stage has its own rules, checked every minute. ${rulesElsewhere(all, stage)}.`
              : `Rules are checked every minute on ${stage}${elsewhere > 0 ? `; ${elsewhere} more on other stages` : ''}.`,
          actions: [newRule('primary')],
        }),
        AsyncResult.isInitial(result)
          ? Panel(h, {
              label: 'Alert rules',
              flush: true,
              children: [
                h.div.attr('aria-busy', 'true').children(
                  [0, 1, 2].map((i) =>
                    h.div
                      .key(String(i))
                      .class('row-skeleton grid-cols-[5rem_minmax(0,1fr)_4rem]')
                      .children(
                        Skeleton(h, 'w-14'),
                        h.div
                          .class('row-skeleton-lines')
                          .children(
                            Skeleton(h, ['w-36', 'w-32', 'w-28'][i] ?? 'w-32'),
                            Skeleton(h, ['w-3/5', 'w-1/2', 'w-2/3'][i] ?? 'w-1/2'),
                          ),
                        Skeleton(h, 'ml-auto w-10'),
                      ),
                  ),
                ),
              ],
            })
          : failure !== undefined && all.length === 0
            ? Panel(h, {
                label: 'Alert rules',
                children: [h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure))],
              })
            : rules.length === 0
              ? Panel(h, {
                  label: 'Alert rules',
                  children: [
                    EmptyState(h, {
                      icon: 'notification',
                      title: `No alert rules on ${stage}`,
                      children: [
                        h.p.children(
                          "A rule watches one metric, such as the share of 5xx responses or a route's p95, and emails when it crosses a threshold for a window of minutes. Charts' menus start one too.",
                        ),
                        h.div.class('mt-3').children(newRule('normal')),
                      ],
                    }),
                  ],
                })
              : Panel(h, {
                  label: 'Alert rules',
                  flush: true,
                  dimmed: AsyncResult.isSuccess(result) && result.waiting,
                  children: [
                    h.table
                      .class('tbl table-fixed')
                      .attr('aria-label', 'Alert rules')
                      .children(
                        h.thead.children(
                          h.tr.children(
                            h.th.class('w-28').children('State'),
                            h.th.children('Rule'),
                            h.th.class('w-24').attr('data-numeric', '').children('Now'),
                            h.th.class('w-28 max-sm:hidden').children('Since'),
                            h.th.class('w-16 max-sm:hidden').children('Email'),
                          ),
                        ),
                        h.tbody.children(rules.map(row)),
                      ),
                  ],
                }),
        h.div.class('alerts-detail', selected === undefined && 'alerts-detail-alone').children(
          selected === undefined
            ? null
            : RuleDetail(h, {
                key: selected.id,
                props: { app, stage, time, rule: selected },
                onEmit: {
                  Edit: () => AlertsMessage.EditedRule({ id: selected.id }),
                  Deleted: () => AlertsMessage.DeletedRule(),
                  Zoomed: ({ from, to }) => AlertsMessage.ZoomedChart({ from, to }),
                },
              }),
          AlertHistory(h, {
            key: 'history',
            props: { app, stage, time, rules: all, onlyEvents: loaded && rules.length === 0 },
          }),
        ),
        editing._tag === 'None' || (editing._tag === 'Rule' && edited === undefined)
          ? null
          : RuleEditor(h, {
              key: edited?.id ?? 'new',
              props: {
                app,
                stage,
                rule: edited ?? null,
                ...(route.search.draft === undefined ? {} : { draft: route.search.draft }),
              },
              onEmit: {
                Saved: ({ rule }) => AlertsMessage.SavedRule({ id: rule.id }),
                Closed: () => AlertsMessage.ClosedEditor(),
              },
            }),
      ],
    });
  },
});
