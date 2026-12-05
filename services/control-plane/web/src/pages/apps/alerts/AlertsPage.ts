/**
 * Alert rules on the stage: what each watches, its state, the metric with its
 * threshold over the page's window, and every state change. A rule is
 * evaluated each minute over its window; firing and recovering email the
 * platform's alerts address when `notify` is on. The open rule (`rule`) and a
 * query to start a new one from (`draft`) live in the URL.
 */
import type { AlertRule } from '@ericminassian/platform-core';
import { describeQuery } from '@ericminassian/platform-core';
import { StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { describeCondition, rulesElsewhere, STATE, stateRank, valueOf } from '#domain/alerts';
import { failureOf } from '#domain/errors';
import { relTime } from '#domain/format';
import { zoomTo } from '#domain/time';
import { AlertHistory } from '../../../features/alerts/AlertHistory.ts';
import {
  DeleteRuleDialog,
  RuleDetail,
  RuleDetailFrame,
  RuleDetailLoading,
  RuleDetailNote,
} from '../../../features/alerts/RuleDetail.ts';
import { RuleEditor } from '../../../features/alerts/RuleEditor.ts';
import { alertsHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { ListAlertRules } from '../../../queries/alerts.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  HeldRoom,
  Link,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../../../ui/parts.ts';
import { Row, RowLink } from '../../../ui/rows.ts';

const AlertsRoute = AppRoute.subset(['Alerts']);

/** A rule's row in words: its name, and what it watches and when it fires. */
const Lines = Schema.Struct({ id: Schema.String, name: Schema.String, summary: Schema.String });
type Lines = typeof Lines.Type;

/**
 * What the page listed of a stage, so its next load draws the rules' room before they're read: how
 * many rules, the first rows' words, which set a row's height where it wraps (a phone), and the
 * empty state's line when there were none.
 */
const Listed = Schema.Struct({ count: Schema.Finite, rows: Schema.Array(Lines), empty: Schema.String });
type Listed = typeof Listed.Type;

const listedMemory = stageMemory('alerts', Listed);

/** A rule's row: a new rule's takes focus once it's listed, as a deleted one's neighbour does. */
const RuleRow = Html.ref('RuleRow', 'tr');

/** The rows kept in words; past them, a row holds a placeholder's room (they're under the fold). */
const KEPT_ROWS = 12;

const RememberListed = Command.make(
  'RememberAlertsListed',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

/**
 * A first visit's rows, until the rules are read: most stages have some, so their room is held,
 * in typical rules' words (unseen under the shimmer), which wrap on a phone where real ones do.
 */
const PLACEHOLDER: ReadonlyArray<Omit<Lines, 'id'>> = [
  { name: 'Refresh jobs failing', summary: 'failed job runs of queue:refresh above 3 over 15 minutes' },
  { name: 'Requests failing', summary: '5xx rate above 2% over 10 minutes' },
  { name: 'Checkout is slow', summary: 'p95 latency of GET /api/checkout above 800ms over 10 minutes' },
];
const placeholderOf = (i: number) => PLACEHOLDER[i % PLACEHOLDER.length]!;

/**
 * Why a stage has no rules, and how to start one, in parts: each stage has its own, and others may
 * have some (a part with a `stage` names one, to link to it). It names the header's New rule.
 */
const emptyPartsOf = (
  all: ReadonlyArray<AlertRule>,
  stage: string,
): ReadonlyArray<{ readonly text: string; readonly stage?: string }> => {
  const start = "chart's ⋯ menu, or New rule.";
  return all.some((r) => r.stage !== stage)
    ? [
        { text: 'Each stage has its own rules; ' },
        ...rulesElsewhere(all, stage),
        { text: `. Start one from a ${start}` },
      ]
    : [{ text: `Alert on any metric crossing a threshold. Start from a ${start}` }];
};

/** The empty state's line in words, as this browser keeps it for the next load's shimmer. */
const emptyLineOf = (all: ReadonlyArray<AlertRule>, stage: string): string =>
  emptyPartsOf(all, stage)
    .map((p) => p.text)
    .join('');

/** The empty state's line, the stages with rules linked to theirs. */
const emptyLine = <M>(
  h: Html.H<M>,
  app: (typeof AlertsRoute.Type)['params']['app'],
  time: ReturnType<typeof timeOf>,
  all: ReadonlyArray<AlertRule>,
  stage: string,
) =>
  emptyPartsOf(all, stage).map((p) => {
    const name =
      p.stage === undefined ? undefined : Option.getOrUndefined(Schema.decodeOption(StageName)(p.stage));
    return name === undefined ? p.text : Link(h, alertsHref(app, { time, stage: name })).children(p.text);
  });

/** Whose rules a memory is: the app's stage. */
const stageKey = (route: typeof AlertsRoute.Type) => `${route.params.app}/${stageOf(route)}`;

const rememberedOf = (key: string) => {
  const listed = listedMemory.read(key);
  return listed === null ? null : { key, listed };
};

const sameListed = (a: Listed, b: Listed) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether a stage's page is drawn without the open rule's column, the history taking the row: when
 * it had no rules as it was first drawn (what this browser remembered, or what was read). It's
 * decided once per stage, so the layout never follows a read: a failed read, or deleting the last
 * rule, keeps the column in its room; a first rule opens it.
 */
const Drawn = Schema.Struct({ key: Schema.String, alone: Schema.Boolean });

/** Which rule the editor holds: none, a new one, or one being edited. It's kept while the editor closes. */
const Editing = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('New', {}),
  Schema.TaggedStruct('Rule', { id: Schema.String }),
]);

const AlertsMessage = UiSchema.TaggedEnum({
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  /** The rules answered: what the table listed is remembered. */
  ChangedRules: {},
  /** The link's rule changed (or was read first): one the stage doesn't have is said, its param dropped. */
  LinkedRule: {},
  ClickedNew: {},
  ClickedRule: { id: Schema.String },
  EditedRule: { id: Schema.String },
  ClosedEditor: {},
  SavedRule: { id: Schema.String },
  /** `next`: the rule beside it, which takes its place (and focus) once it's deleted; `null` when none is left. */
  AskedDelete: { id: Schema.String, name: Schema.String, next: Schema.NullOr(Schema.String) },
  ClosedDelete: {},
  DeletedRule: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const AlertsPage = Html.component({
  name: 'AlertsPage',
  props: Schema.Struct({ route: AlertsRoute }),
  model: Schema.Struct({
    editing: Editing,
    /** The editor is open; closed, it stays drawn while it fades out. */
    open: Schema.Boolean,
    /** How many times it opened: each opening starts a fresh editor, while the last one fades out. */
    opened: Schema.Finite,
    /** The rule a delete is asked about; kept while the question closes, past the rule. */
    deleting: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        next: Schema.NullOr(Schema.String),
        open: Schema.Boolean,
      }),
    ),
    /** What this browser remembers of the stage's rules (`key` is its `app/stage`). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
    /** A rule just created: its row takes focus once the rules are read anew with it. */
    focusing: Schema.NullOr(Schema.String),
    /** How the stage's page was first drawn (`key` is its `app/stage`). */
    drawn: Drawn,
    /**
     * A rule the link named that the stage doesn't have (deleted, or another stage's), by its
     * `app/stage`: the open rule's place says so, the param gone from the URL, until one is picked.
     */
    gone: Schema.NullOr(Schema.Struct({ key: Schema.String, id: Schema.String })),
    /** The rule just saved: it exists whether or not the rules read since has it yet. */
    saved: Schema.NullOr(Schema.String),
  }),
  message: AlertsMessage,
  queries: {
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => AlertsMessage.ChangedRules(),
    },
  },
}).make({
  // A link with a draft opens the editor on it; one with `new`, on a blank rule. What this browser
  // remembers of the stage's rules is read before the first paint, so their room is held from the
  // start; and again for each stage shown after.
  init: ({ props }) => {
    const asked = props.route.search.draft !== undefined || props.route.search.new === true;
    const key = stageKey(props.route);
    const remembered = rememberedOf(key);
    return {
      editing: asked ? { _tag: 'New' as const } : { _tag: 'None' as const },
      open: asked,
      opened: 0,
      deleting: null,
      remembered,
      focusing: null,
      drawn: { key, alone: remembered?.listed.count === 0 },
      gone: null,
      saved: null,
    };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', stageKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => AlertsMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
    Subscription.make('linked', props.route.search.rule ?? '', () =>
      Stream.succeed(AlertsMessage.LinkedRule()),
    ),
    // `new` arriving on the page already open (⌘K) opens a blank rule too.
    ...(props.route.search.new === true
      ? [Subscription.make('new', Stream.succeed(AlertsMessage.ClickedNew()))]
      : []),
  ],
  update: {
    ReadRemembered: ($, { key, listed }) => {
      const remembered =
        listed === null || $.model.remembered?.key === key ? $.model.remembered : { key, listed };
      const drawn =
        $.model.drawn.key === key
          ? $.model.drawn
          : { key, alone: aloneOf($.queries.rules, stageOf($.props.route), listed) };
      return remembered === $.model.remembered && drawn === $.model.drawn
        ? $.model
        : $.evolve({ remembered, drawn });
    },
    ChangedRules: ($) => {
      const result = $.queries.rules;
      if (!AsyncResult.isSuccess(result)) return $.model;
      const stage = stageOf($.props.route);
      const rules = rulesOf(result.value, stage);
      // The editor gave focus back to what opened it as it closed; the new rule's row takes it now.
      const focusing = $.model.focusing;
      const created = focusing !== null && rules.some((r) => r.id === focusing);
      const focused = created
        ? $.evolve({ focusing: null }).run(
            HtmlCommand.Focus.make({ ref: RuleRow.at(focusing) }).pipe(Command.asNoop),
          )
        : $;
      const listed: Listed = {
        count: rules.length,
        rows: rules.slice(0, KEPT_ROWS).map((r) => ({ id: r.id, name: r.name, summary: summaryOf(r) })),
        // As the next load draws it: a stage with none is then drawn alone, with its own New rule.
        empty: emptyLineOf(result.value, stage),
      };
      const key = stageKey($.props.route);
      // A first rule on a page drawn without one opens its column.
      const opened =
        rules.length > 0 && $.model.drawn.key === key && $.model.drawn.alone
          ? focused.evolve({ drawn: { key, alone: false } })
          : focused;
      const was = $.model.remembered;
      const settled =
        was !== null && was.key === key && sameListed(was.listed, listed)
          ? opened
          : opened
              .evolve({ remembered: { key, listed } })
              .run(RememberListed.make({ key, listed }).pipe(Command.asNoop));
      const gone = goneOf(result, $.props.route, $.model.saved);
      return gone === undefined
        ? settled
        : settled.evolve({ gone: { key, id: gone } }).run(dropRule($.props.route));
    },
    LinkedRule: ($) => {
      const route = $.props.route;
      const gone = goneOf($.queries.rules, route, $.model.saved);
      if (gone !== undefined)
        return $.evolve({ gone: { key: stageKey(route), id: gone } }).run(dropRule(route));
      // A rule the stage has, linked again (Back, another link): its own place.
      return route.search.rule !== undefined && $.model.gone !== null ? $.evolve({ gone: null }) : $.model;
    },
    ClickedNew: ($) =>
      $.model.open && $.model.editing._tag === 'New'
        ? $.model
        : $.evolve({ editing: { _tag: 'New' }, open: true, opened: $.model.opened + 1 }),
    // Picking a rule replaces the entry: Back leaves the page rather than stepping through rules.
    ClickedRule: ($, { id }) =>
      $.evolve({ focusing: null, gone: null, saved: null }).run(
        Router.patchSearch(AlertsRoute, $.props.route, { rule: id }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    EditedRule: ($, { id }) =>
      $.evolve({ editing: { _tag: 'Rule', id }, open: true, opened: $.model.opened + 1 }),
    ClosedEditor: ($) =>
      $.evolve({ open: false }).run(
        Router.patchSearch(
          AlertsRoute,
          $.props.route,
          { draft: undefined, new: undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    SavedRule: ($, { id }) =>
      $.evolve({
        open: false,
        focusing: $.model.editing._tag === 'New' ? id : null,
        gone: null,
        saved: id,
      }).run(
        Router.patchSearch(
          AlertsRoute,
          $.props.route,
          { rule: id, draft: undefined, new: undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    AskedDelete: ($, { id, name, next }) => $.evolve({ deleting: { id, name, next, open: true } }),
    ClosedDelete: ($) => $.evolve({ deleting: (d) => (d === null ? null : { ...d, open: false }) }),
    DeletedRule: ($) =>
      $.evolve({ deleting: (d) => (d === null ? null : { ...d, open: false }), gone: null, saved: null }).run(
        Router.patchSearch(
          AlertsRoute,
          $.props.route,
          { rule: $.model.deleting?.next ?? undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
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
    const rules = rulesOf(all, stage);
    const loading = AsyncResult.isInitial(result);
    // While they're read, the rules' room is what the stage listed last time. A first visit holds a
    // few rows' room, since most stages have some, and the open rule's and the history's under them.
    const remembered = model.remembered?.key === stageKey(route) ? model.remembered.listed : null;
    const listed: Listed = remembered ?? { count: PLACEHOLDER.length, rows: [], empty: '' };
    const linesAt = (i: number) => listed.rows[i] ?? placeholderOf(i);
    // The rule that will open: the link's, else the first listed.
    const opening = listed.rows.find((r) => r.id === route.search.rule) ?? linesAt(0);
    // A rule the link named that the stage doesn't have: none is open, and its place says why.
    const key = stageKey(route);
    const gone =
      goneOf(result, route, model.saved) ??
      (model.gone?.key === key && route.search.rule === undefined ? model.gone.id : undefined);
    const selected =
      gone !== undefined ? undefined : (rules.find((r) => r.id === route.search.rule) ?? rules[0]);
    // Deleting the selected rule selects the one listed after it (else before it), and focuses its row.
    const at = selected === undefined ? -1 : rules.indexOf(selected);
    const beside = at === -1 ? undefined : (rules[at + 1] ?? rules[at - 1]);
    const editing = model.editing;
    const edited = editing._tag === 'Rule' ? all.find((r) => r.id === editing.id) : undefined;
    const failure = failureOf(result);
    const failedRead = failure !== undefined && all.length === 0;
    // The open rule's column, beside the history (over it on a phone), unless the stage had no rules
    // as the page was first drawn; then the history alone, and only when it lists changes.
    const alone = model.drawn.key === key ? model.drawn.alone : aloneOf(result, stage, remembered);
    const column = !alone || selected !== undefined;
    // The rules' card while they're read: as many rows as last time, in their words; or the empty
    // state's room (with its New rule's, drawn alone). A failed read keeps it, unseen, as its room.
    const rulesLoading =
      listed.count === 0
        ? noRules(h, column, [EmptyLoading(h, { body: listed.empty, action: !column })])
        : tableLoading(h, listed.count, linesAt);
    // `flush` under the table's header, padded as its rows' cells are.
    const failed = (flush: boolean) =>
      ErrorState(h, {
        key: 'error',
        props: {
          title: "Couldn't load the alert rules",
          inline: true,
          flush,
          failure,
          waiting: result.waiting,
        },
      });
    const newRule = (variant: 'primary' | 'normal') =>
      Button(h, { variant, icon: 'add-plus' }).on('click', AlertsMessage.ClickedNew()).children('New rule');
    const row = (r: AlertRule) => {
      const pick = AlertsMessage.ClickedRule({ id: r.id });
      // The rule's name is its link (to share, or open in a tab); a click anywhere else opens it here.
      return Row(h, { open: pick, selected: r.id === selected?.id })
        .key(r.id)
        .id(h.id('rule-row', r.id))
        .ref(RuleRow.at(r.id))
        .children(
          h.td.children(
            r.enabled
              ? StatusChip(h, STATE[r.state].tone, STATE[r.state].label)
              : StatusChip(h, 'muted', 'Paused'),
          ),
          h.td.attr('data-truncate', '').children(
            h.div.class('grid min-w-0 max-w-[40rem] gap-0.5').children(
              RowLink(h, alertsHref(app, { time, stage }, { rule: r.id }), { open: pick })
                .class('block truncate font-medium')
                .children(r.name),
              // Wraps rather than cutting off: on a phone the threshold is the part one would lose.
              h.span.class('t-small t-secondary text-pretty').children(summaryOf(r)),
            ),
          ),
          h.td.attr('data-numeric', '').children(valueOf(r)),
          h.td.class('t-secondary whitespace-nowrap tabular max-sm:hidden').children(relTime(r.stateSince)),
          h.td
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
          description: `Rules are checked every minute on ${stage}.`,
          actions: [newRule('primary').id(h.id('new-rule'))],
        }),
        loading
          ? Panel(h, { label: 'Alert rules', flush: true, children: [rulesLoading] })
          : failedRead
            ? // In the room the rules took while they were read, the message where their first row
              // would be: under the table's header, in line with its columns; or where an empty
              // state's title would be.
              Panel(h, {
                label: 'Alert rules',
                flush: true,
                children: [
                  listed.count === 0
                    ? HeldRoom(h, [rulesLoading], [failed(false)])
                    : tableFailed(h, listed.count, linesAt, [failed(true)]),
                ],
              })
            : rules.length === 0
              ? Panel(h, {
                  label: 'Alert rules',
                  flush: true,
                  children: [
                    noRules(
                      h,
                      column,
                      // Drawn alone (the stage was known to have none) or in a first visit's rows'
                      // room, its line names the header's New rule rather than repeating it a card
                      // below.
                      [
                        EmptyState(h, {
                          icon: 'notification',
                          title: `No alert rules on ${stage}`,
                          children: emptyLine(h, app, time, all, stage),
                        }),
                      ],
                    ),
                  ],
                })
              : Panel(h, {
                  label: 'Alert rules',
                  flush: true,
                  dimmed: AsyncResult.isSuccess(result) && result.waiting,
                  children: [table(h, rules.map(row))],
                }),
        // The open rule's place is in the room its loading state drew, whatever the read does: with
        // no rule to show, a frame of that size, with one quiet line when the card above already
        // says why (the rules couldn't be read, or there are none), and what happened to the link's
        // rule when it's gone. The history beside it never moves.
        h.div.class('alerts-detail', !column && 'alerts-detail-alone').children(
          !column
            ? null
            : loading
              ? RuleDetailLoading(h, opening).key('rule-loading')
              : selected === undefined
                ? failedRead || gone === undefined
                  ? RuleDetailNote(
                      h,
                      opening,
                      failedRead ? 'Rule details show once the rules load' : 'No rule to show',
                    ).key('rule-note')
                  : RuleDetailFrame(h, opening, [
                      EmptyState(h, {
                        icon: 'notification',
                        title: 'No rule to show',
                        children: goneLine(h, app, time, all, gone),
                      }).class('py-0'),
                    ]).key('rule-frame')
                : RuleDetail(h, {
                    key: selected.id,
                    props: {
                      app,
                      stage,
                      time,
                      rule: selected,
                      menuId: h.id('rule-menu', selected.id),
                    },
                    onEmit: {
                      Edit: () => AlertsMessage.EditedRule({ id: selected.id }),
                      Delete: () =>
                        AlertsMessage.AskedDelete({
                          id: selected.id,
                          name: selected.name,
                          next: beside?.id ?? null,
                        }),
                      Zoomed: ({ from, to }) => AlertsMessage.ZoomedChart({ from, to }),
                    },
                  }),
          AlertHistory(h, {
            key: 'history',
            props: { app, stage, time, rules: all, onlyEvents: !column },
          }),
        ),
        editing._tag === 'None' || (editing._tag === 'Rule' && edited === undefined)
          ? null
          : RuleEditor(h, {
              key: `${edited?.id ?? 'new'}:${model.opened}`,
              props: {
                app,
                stage,
                rule: edited ?? null,
                open: model.open,
                ...(route.search.draft === undefined ? {} : { draft: route.search.draft }),
              },
              onEmit: {
                Saved: ({ rule }) => AlertsMessage.SavedRule({ id: rule.id }),
                Closed: () => AlertsMessage.ClosedEditor(),
              },
            }),
        model.deleting === null
          ? null
          : DeleteRuleDialog(h, {
              key: `delete:${model.deleting.id}`,
              props: {
                app,
                id: model.deleting.id,
                name: model.deleting.name,
                open: model.deleting.open,
                after:
                  model.deleting.next === null ? h.id('new-rule') : h.id('rule-row', model.deleting.next),
                menuId: h.id('rule-menu', model.deleting.id),
              },
              onEmit: {
                Closed: () => AlertsMessage.ClosedDelete(),
                Deleted: () => AlertsMessage.DeletedRule(),
              },
            }),
      ],
    });
  },
});

/**
 * Whether a stage's page is drawn without the open rule's column: it has no rules, as read, or as
 * this browser remembers (a first visit draws the column: most stages have some).
 */
const aloneOf = (
  result: AsyncResult.AsyncResult<ReadonlyArray<AlertRule>, unknown>,
  stage: string,
  listed: Listed | null,
) => (AsyncResult.isSuccess(result) ? rulesOf(result.value, stage).length === 0 : listed?.count === 0);

/**
 * The rule the link names, once the rules are read, when the stage doesn't have it. The rule just
 * saved isn't: the read that has it may not have answered yet.
 */
const goneOf = (
  result: AsyncResult.AsyncResult<ReadonlyArray<AlertRule>, unknown>,
  route: typeof AlertsRoute.Type,
  saved: string | null,
): string | undefined => {
  const id = route.search.rule;
  if (id === undefined || id === saved || !AsyncResult.isSuccess(result)) return undefined;
  return result.value.some((r) => r.id === id && r.stage === stageOf(route)) ? undefined : id;
};

/** The link's rule off the URL, in place: Back doesn't return to it. */
const dropRule = (route: typeof AlertsRoute.Type) =>
  Router.patchSearch(AlertsRoute, route, { rule: undefined }, { history: 'replace' }).pipe(Command.asNoop);

/** Why the link's rule isn't shown: it's another stage's (a link to it there), or it's gone. */
const goneLine = <M>(
  h: Html.H<M>,
  app: (typeof AlertsRoute.Type)['params']['app'],
  time: ReturnType<typeof timeOf>,
  all: ReadonlyArray<AlertRule>,
  id: string,
) => {
  const elsewhere = all.find((r) => r.id === id);
  if (elsewhere === undefined) return ['That rule no longer exists.'];
  const stage = Option.getOrUndefined(Schema.decodeOption(StageName)(elsewhere.stage));
  return [
    'That rule is on ',
    stage === undefined
      ? elsewhere.stage
      : Link(h, alertsHref(app, { time, stage }, { rule: elsewhere.id })).children(stage),
    '.',
  ];
};

/** A stage's rules, firing first. */
const rulesOf = (all: ReadonlyArray<AlertRule>, stage: string) =>
  all.filter((r) => r.stage === stage).toSorted((a, b) => stateRank(a) - stateRank(b));

/** What a rule watches and when it fires, as its row says under its name. */
const summaryOf = (r: AlertRule) => `${describeQuery(r.query)} ${describeCondition(r)}`;

/** The rules' table while they're read: `count` rows, each in its lines' words under the shimmer. */
const tableLoading = <M>(h: Html.H<M>, count: number, linesAt: (i: number) => Omit<Lines, 'id'>) =>
  table(
    h,
    Array.from({ length: count }, (_, i) =>
      h.tr
        .key(`loading:${i}`)
        .attr('aria-busy', 'true')
        .children(
          h.td.children(Skeleton(h, 'h-3.5 w-14')),
          h.td.attr('data-truncate', '').children(
            h.div.class('grid min-w-0 max-w-[40rem] gap-0.5').children(
              // Its ellipsis is as unseen as its words.
              h.span
                .class('block truncate font-medium text-transparent')
                .children(SkeletonText(h, linesAt(i).name)),
              h.span.class('t-small text-pretty').children(SkeletonText(h, linesAt(i).summary)),
            ),
          ),
          h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
          h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-14')),
          h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-4')),
        ),
    ),
  );

/**
 * The rules' card when they couldn't be read: the table's header over the room its rows took while
 * they were read, the failure in its first row's place, in line with the columns.
 */
const tableFailed = <M, E extends View.Children<M>>(
  h: Html.H<M>,
  count: number,
  linesAt: (i: number) => Omit<Lines, 'id'>,
  failed: E,
) =>
  h.div.class('grid items-start *:col-start-1 *:row-start-1').children(
    h.div
      .class('held invisible')
      .attr('aria-hidden', 'true')
      .children(tableLoading(h, count, linesAt)),
    // Under the header, not in a cell: a phone hides some columns, which a cell spanning them
    // all would draw as empty ones beside the header.
    h.div.children(table(h, []), h.div.class('grid justify-items-start px-4 py-2').children(failed)),
  );

/**
 * A stage without rules, said (or its shimmer). `held`: in the room of a first visit's rows, on a
 * page drawn with the open rule's column (a first visit can't know there are none), so what's under
 * the card stays put when the read says so; else at its own size.
 */
const noRules = <M, C extends View.Children<M>>(h: Html.H<M>, held: boolean, content: C) =>
  h.div.class('grid *:col-start-1 *:row-start-1').children(
    held
      ? h.div
          .class('held invisible')
          .attr('aria-hidden', 'true')
          .children(tableLoading(h, PLACEHOLDER.length, placeholderOf))
      : null,
    h.div.class('self-center').children(content),
  );

/** The rules' table, its header over the rows (or over their room, while they're read). */
const table = <M, R extends View.Children<M>>(h: Html.H<M>, rows: R) =>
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
      h.tbody.children(rows),
    );
