/**
 * A stage's alert rules as one table, each opening its page, over what they did in the page's
 * window: every time one fired, resolved or had nothing to judge.
 */
import { type AlertEvent, AlertRule } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  CHANGE,
  loggedChanges,
  type LoggedChange,
  pastText,
  rulesElsewhere,
  standing,
  stateRank,
  thresholdText,
  valueOf,
  watchedOf,
  windowPhrase,
} from '#domain/alerts';
import { failureOf } from '#domain/errors';
import { agoFormat, fmtSpan, listMomentFormat, momentFormat, relShort } from '#domain/format';
import { sentenceCase } from '#domain/metrics';
import { describeTime, rangeNote } from '#domain/time';
import { hereOf, issueHref, rulesHref, stageOf, timeOf } from '../../links.ts';
import { GetAlertHistory, ListAlertRules } from '../../queries/alerts.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState, UnreadCell } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../ui/Filters.ts';
import { awaited, heldHeight, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { IndexTable, IndexTools } from '../../ui/IndexTable.ts';
import { Moment } from '../../ui/Moment.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, EmptyState, QuietLink, Section, Skeleton, Status } from '../../ui/parts.ts';

const MetricsRoute = AppRoute.subset(['Metrics']);

/** The changes the log shows at first, and how many more each press adds. */
const LOG_PAGE = 20;

const RulesMessage = UiSchema.TaggedEnum({
  TypedFilter: { text: Schema.String },
  ClearedFilters: {},
  RequestedMore: {},
});

export const Rules = Html.component({
  name: 'Rules',
  props: Schema.Struct({ route: MetricsRoute }),
  model: Schema.Struct({ shown: Schema.Int }),
  message: RulesMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.route.params.app }) },
    history: {
      query: GetAlertHistory,
      args: ({ props: { route }, reads }) => ({
        app: route.params.app,
        stage: stageOf(route),
        window: windowArgs(timeOf(route), reads.prefs.refreshMs),
      }),
    },
  },
}).make({
  init: () => ({ shown: LOG_PAGE }),
  update: ($, message) => {
    const filter = (q: string | undefined) =>
      $.run(
        Router.patchSearch(MetricsRoute, $.props.route, { q }, { history: 'replace' }).pipe(Command.asNoop),
      );
    return RulesMessage.match(message, {
      TypedFilter: ({ text }) => filter(text === '' ? undefined : text),
      ClearedFilters: () => filter(undefined),
      RequestedMore: () => $.evolve({ shown: (n) => n + LOG_PAGE }),
    });
  },
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const here = hereOf(route);
    const time = timeOf(route);
    const { rules, history } = h.queries;
    const { utc } = h.reads.prefs;
    const ago = agoFormat(utc);
    const moment = listMomentFormat(utc, 'minute');
    const all = AsyncResult.isSuccess(rules) ? rules.value : undefined;
    const own = all
      ?.filter((r) => r.stage === stage)
      .toSorted((a, b) => stateRank(a) - stateRank(b) || a.name.localeCompare(b.name));
    const text = route.search.q?.trim() ?? '';
    const words = text.toLowerCase();
    const rows = own?.filter(
      (r) => words === '' || `${r.name} ${conditionText(r)}`.toLowerCase().includes(words),
    );
    // A change says what its rule measures, so it waits for the rules.
    const changes =
      AsyncResult.isSuccess(history) && !AsyncResult.isInitial(rules)
        ? loggedChanges(history.value.events)
        : undefined;
    const during = describeTime(time, utc);
    const lastFired = (rule: AlertRule): string | undefined =>
      changes?.find(({ event }) => event.rule === rule.id && event.to === 'alarm')?.event.ts ??
      (rule.enabled && rule.state === 'alarm' ? rule.stateSince : undefined);
    const now = (rule: AlertRule) =>
      h.span
        .attr('data-tone', isFiring(rule) ? 'bad' : undefined)
        .children(rule.enabled ? valueOf(rule) : '—');
    const newRule = (at: string) =>
      h.a
        .key(at)
        .class('btn')
        .attrs({ href: rulesHref(app, here, { new: true }), 'data-size': 's' })
        .children(h.span.class('inline-flex').children(Icon(h, 'plus')), 'New rule');
    const elsewhere = all === undefined ? [] : rulesElsewhere(all, stage);
    const none = own !== undefined && own.length === 0;

    const table = IndexTable(h, {
      label: 'Alert rules',
      noun: 'the alert rules',
      held: `${app}/${stage}`,
      filling: awaited(history),
      rows,
      failure: failureOf(rules),
      id: (rule) => rule.id,
      name: {
        label: 'Rule',
        href: (rule) => rulesHref(app, here, { rule: rule.id }),
        text: (rule) => rule.name,
        least: 190,
        room: 240,
      },
      columns: [
        {
          key: 'state',
          label: 'State',
          width: 144,
          card: 'end',
          cell: (rule) => StateOf(h, rule),
        },
        {
          key: 'condition',
          label: 'Condition',
          width: [232, 400],
          yields: 3,
          cell: (rule) => Condition(h, rule),
        },
        { key: 'now', label: 'Now', width: 80, end: true, title: 'At the last check', cell: now },
        {
          key: 'fired',
          label: 'Last fired',
          width: 124,
          yields: 2,
          cell: (rule) => {
            const at = lastFired(rule);
            return at !== undefined
              ? h.time.attrs({ datetime: at, title: momentFormat(utc)(at) }).children(ago(at))
              : changes !== undefined
                ? h.span.class('t-secondary').attr('title', during).children('Not in this range')
                : AsyncResult.isInitial(history)
                  ? Skeleton(h, 'h-2.5 w-14')
                  : UnreadCell(h, 'Couldn’t load the history');
          },
        },
        {
          key: 'notify',
          label: 'Notifies',
          width: 80,
          yields: 1,
          cell: (rule) => h.span.class('t-secondary').children(rule.notify ? 'Email' : 'Off'),
        },
      ],
      usualLines: 2,
      lines: (rule) => {
        const at = lastFired(rule);
        return [
          Condition(h, rule),
          rule.enabled ? ['Now ', now(rule)] : 'Not checked',
          ...(at === undefined ? [] : [`Last fired ${ago(at)}`]),
        ];
      },
      empty: none
        ? EmptyState(h, {
            icon: 'bell',
            title: `No alert rules on ${stage}`,
            children: [
              'A rule watches one measurement, and opens an issue while it’s past a threshold.',
              ...(elsewhere.length === 0
                ? []
                : [
                    ' ',
                    ...elsewhere.map((part) =>
                      part.stage === undefined
                        ? part.text
                        : h.a
                            .class('t-link')
                            .attr('href', rulesHref(app, { ...here, stage: part.stage }))
                            .children(part.text),
                    ),
                    '.',
                  ]),
            ],
            action: [newRule('first')],
          })
        : NoMatches(h, { title: `No rules match “${text}”`, onClear: RulesMessage.ClearedFilters() }),
    });

    return PageBody(h, {
      children: [
        none
          ? null
          : IndexTools(h, {
              children: [
                FilterField(h, {
                  value: route.search.q ?? '',
                  label: 'Filter rules',
                  onInput: (value) => RulesMessage.TypedFilter({ text: value }),
                }),
                text === '' || rows === undefined || rows.length === 0
                  ? null
                  : ClearFilters(h, RulesMessage.ClearedFilters()),
              ],
              end: [
                HelpTip(h, {
                  key: 'help',
                  props: {
                    label: 'About alert rules',
                    text: `Rules are checked every minute on ${stage}. One that fires opens an issue, and resolves it on its own when the value recovers.`,
                  },
                }),
                newRule('new'),
              ],
            }),
        table,
        // Without a rule there's nothing it could have done, unless one was deleted since.
        none && (changes === undefined || changes.length === 0)
          ? null
          : Section(h, {
              title: 'History',
              count: changes?.length,
              note: rangeNote(time, utc),
              children: [
                Log(h, {
                  held: `alert-log:${app}/${stage}`,
                  changes,
                  shown: model.shown,
                  failed: !AsyncResult.isFailure(history)
                    ? null
                    : ErrorState(h, {
                        key: 'log-failed',
                        props: {
                          title: 'Couldn’t load the history',
                          inline: true,
                          ...(failureOf(history) === undefined ? {} : { failure: failureOf(history)! }),
                        },
                      }),
                  more: RulesMessage.RequestedMore(),
                  row: ({ event, firedForMs }) => {
                    const rule = all?.find((r) => r.id === event.rule);
                    // The change that opened the issue that's open now: the rule's latest, while it fires.
                    const open =
                      rule !== undefined &&
                      isFiring(rule) &&
                      changes?.find((c) => c.event.rule === event.rule)?.event === event;
                    return [
                      Moment(h, moment(event.ts), event.ts),
                      h.span
                        .class('alert-log-what')
                        .children(
                          Status(
                            h,
                            event.to === 'alarm' ? 'bad' : event.to === 'ok' ? 'ok' : 'muted',
                            CHANGE[event.to],
                          ),
                        ),
                      rule === undefined
                        ? h.span
                            .class('alert-log-rule truncate')
                            .attr('title', event.name)
                            .children(event.name)
                        : h.a
                            .class('alert-log-rule')
                            .attrs({
                              href: rulesHref(app, here, { rule: rule.id }),
                              title: rule.name,
                              'data-hit': '',
                            })
                            .children(h.span.class('block truncate').children(rule.name)),
                      h.span.class('alert-log-text').children(changeText(event, rule, firedForMs)),
                      open ? QuietLink(h, issueHref(app, here, `alert:${event.rule}`), 'Open issue') : null,
                    ];
                  },
                }),
              ],
            }),
      ],
    });
  },
});

const isFiring = (rule: AlertRule): boolean => rule.enabled && rule.state === 'alarm';

const StateOf = <M>(h: Html.H<M>, rule: AlertRule) => {
  const { tone, label, since } = standing(rule);
  return h.span
    .class('rule-state')
    .children(
      Status(h, tone, label, { live: isFiring(rule) }),
      since === undefined
        ? null
        : h.span.class('t-small t-secondary tabular').children(`for ${relShort(since)}`),
    );
};

/** "p95 latency of GET /api/search above 600ms for 10 min", its route as an identifier. */
const Condition = <M>(h: Html.H<M>, rule: AlertRule) => {
  const { what, of, named } = watchedOf(rule.query);
  const { op, threshold, minutes } = rule.condition;
  return h.span
    .class('rule-condition')
    .attr('title', conditionText(rule))
    .children(
      sentenceCase(what),
      of === undefined ? null : [' of ', h.span.class(named && 'mono').children(of)],
      ` ${op} `,
      h.b.children(thresholdText(rule.query, threshold)),
      ` ${windowPhrase(rule.query, minutes)}`,
    );
};

const conditionText = ({ query, condition: { op, threshold, minutes } }: AlertRule): string => {
  const { what, of } = watchedOf(query);
  return `${sentenceCase(what)}${of === undefined ? '' : ` of ${of}`} ${op} ${thresholdText(query, threshold)} ${windowPhrase(query, minutes)}`;
};

/** What a change was: how far the value went, or how long the rule had been firing. */
function changeText(event: AlertEvent, rule: AlertRule | undefined, firedForMs: number | undefined): string {
  // In the unit it was recorded in: the rule may watch something else by now.
  const { value, threshold } = pastText(event.unit ?? 'count', event.value ?? 0, event.threshold);
  if (event.to === 'no_data') return 'Nothing to judge in its window';
  if (event.to === 'ok') {
    const back = event.value === null ? 'Nothing measured' : `Back within ${threshold}`;
    return firedForMs === undefined
      ? back
      : `${back} after ${fmtSpan(Math.round(firedForMs / 60_000) * 60_000)}`;
  }
  if (event.value === null) return 'Nothing measured in its window';
  const fell = event.value < event.threshold;
  const what = rule === undefined ? 'Value' : sentenceCase(watchedOf(rule.query).what);
  return `${what} ${fell ? 'fell to' : 'reached'} ${value}, ${fell ? 'below' : 'above'} ${threshold}`;
}

/** The changes, newest first: a line each, its parts in columns; on a phone, on two lines. */
const Log = <M, F extends View.Input<M, unknown>, R extends View.Children<M>>(
  h: Html.H<M>,
  o: {
    readonly held: string;
    readonly changes: ReadonlyArray<LoggedChange> | undefined;
    readonly shown: number;
    /** Drawn when the read failed; null while it's going. */
    readonly failed: F;
    readonly more: M;
    readonly row: (change: LoggedChange) => R;
  },
) => {
  const { changes } = o;
  if (changes === undefined)
    return o.failed !== null
      ? h.div.key('failed').class('alert-log').children(o.failed)
      : h.div
          .key('reading')
          .class('alert-log')
          .attr('aria-busy', 'true')
          .style({ minHeight: heldHeight(o.held) })
          .children(
            [36, 28, 40].map((width, i) =>
              h.div
                .key(String(i))
                .class('alert-log-row')
                .attr('aria-hidden', 'true')
                .children(
                  Skeleton(h, 'h-2.5 w-12'),
                  Skeleton(h, 'h-2.5 w-14'),
                  Skeleton(h, 'h-2.5 w-28'),
                  Skeleton(h, 'h-2.5').style({ width: `${width * 5}px` }),
                ),
            ),
          );
  // A last one alone takes the room its button would.
  const shown = changes.length === o.shown + 1 ? changes.length : o.shown;
  if (changes.length === 0)
    return h.p.key('none').class('alert-log alert-log-none').children('No rule changed state in this range.');
  return h.div
    .key('log')
    .class('alert-log')
    .onMount(HoldsHeights({ key: o.held }))
    .children(
      h.ul
        .attr('aria-label', 'State changes')
        .children(
          changes
            .slice(0, shown)
            .map((change) =>
              h.li
                .key(`${change.event.rule}:${change.event.ts}`)
                .class('alert-log-row')
                .children(o.row(change)),
            ),
        ),
      changes.length > shown
        ? h.div.class('show-more').children(
            Button(h, { size: 's', variant: 'link' })
              .on('click', o.more)
              .children(`Show ${Math.min(LOG_PAGE, changes.length - shown)} more`),
          )
        : null,
    );
};
