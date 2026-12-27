/**
 * What needs attention in an app, on every stage: open error groups, the alert
 * rules firing, dead letters, secrets nothing sets, and a stage that's down;
 * what's firing first, then by when each was last seen. Resolved is what
 * closed in the last two weeks, and how; an error group opens again by itself
 * if it comes back.
 */
import '../../../styles/issues.css';
import { type Issue, IssueKind, ISSUE_RESOLVED_DAYS } from '@ericminassian/platform-core';
import { StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum, momentFormat, relTime } from '#domain/format';
import { countNoun, howResolved, ISSUE_KINDS, issueStatus, issueTitle, issueWhere } from '#domain/issues';
import { Columns } from '../../../charts/Sparkline.ts';
import { hereOf, issueHref, issuesHref, pageTitle, rulesHref } from '../../../links.ts';
import { ListIssues } from '../../../queries/changes.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited } from '../../../ui/held.ts';
import { Icon } from '../../../ui/Icon.ts';
import { IndexTable, IndexTools } from '../../../ui/IndexTable.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { NodeName } from '../../../ui/NodeName.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, StageName as StageMark, Status } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';
import { type Sort, sortedBy, sortOf, sortParam } from '../../../ui/table.ts';

const IssuesRoute = AppRoute.subset(['Issues']);

const IssuesMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  PickedKind: { kind: Schema.String },
  Sorted: { by: Schema.NullOr(Schema.String) },
  ClearedFilters: {},
});

const matches = (issue: Issue, q: string): boolean =>
  [issueTitle(issue), issue.message, issue.where, ISSUE_KINDS[issue.kind].label].some(
    (text) => text?.toLowerCase().includes(q) === true,
  );

/** When it was last seen, or closed. A secret nothing sets and a stage that's down are so now. */
const seenAt = (issue: Issue): string | undefined =>
  issue.status === 'resolved'
    ? (issue.resolved?.at ?? issue.lastSeen)
    : issue.kind === 'secret' || issue.kind === 'down'
      ? undefined
      : (issue.lastSeen ?? issue.firstSeen);

/** What a column sorts by; what's still so sorts as the latest. */
const valueOf = (issue: Issue, key: string): string | number =>
  key === 'count' ? (issue.count ?? 0) : (seenAt(issue) ?? '9');

/** How often it happened, over the window's shape. */
const eventsOf = <M>(h: Html.H<M>, issue: Issue) =>
  h.span
    .class('issue-count')
    .children(
      issue.trend === undefined || issue.status === 'resolved'
        ? null
        : Columns(h, issue.trend, { hot: issue.status === 'firing' }),
      issue.count === undefined
        ? '—'
        : h.span.children(h.b.class('tabular').children(fmtNum(issue.count)), ` ${countNoun(issue)}`),
    );

export const IssuesPage = Html.component({
  name: 'IssuesPage',
  props: Schema.Struct({ route: IssuesRoute }),
  model: Schema.Null,
  message: IssuesMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    open: {
      query: ListIssues,
      args: ({ props }) => ({ app: props.route.params.app, status: 'open' as const }),
    },
    closed: {
      query: ListIssues,
      args: ({ props }) => ({ app: props.route.params.app, status: 'closed' as const }),
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const patch = (search: Partial<typeof IssuesRoute.Type.search>) =>
      $.run(
        Router.patchSearch(IssuesRoute, $.props.route, search, { history: 'replace' }).pipe(Command.asNoop),
      );
    switch (message._tag) {
      case 'ChangedText':
        return patch({ q: message.text === '' ? undefined : message.text });
      case 'PickedKind':
        return patch({ kind: Option.getOrUndefined(Schema.decodeUnknownOption(IssueKind)(message.kind)) });
      case 'Sorted':
        return patch({ sort: message.by ?? undefined });
      case 'ClearedFilters':
        return patch({ q: undefined, kind: undefined });
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Issues', props.route))],
  view: (h) => {
    const { route } = h.props;
    const { app } = route.params;
    const { kind, q = '', sort } = route.search;
    const here = hereOf(route);
    const resolved = route.search.tab === 'resolved';
    const read = (result: AsyncResult.AsyncResult<{ readonly issues: ReadonlyArray<Issue> }, unknown>) =>
      AsyncResult.isSuccess(result) ? result.value.issues : undefined;
    const open = read(h.queries.open);
    const closed = read(h.queries.closed);
    const result = resolved ? h.queries.closed : h.queries.open;
    const all = resolved ? closed : open;
    const firing = open?.filter((issue) => issue.status === 'firing').length ?? 0;
    const text = q.trim().toLowerCase();
    const when = momentFormat(h.reads.prefs?.utc === true, 'minute');
    const by: Sort | null = sortOf(sort);
    const rows = all?.filter(
      (issue) => (kind === undefined || issue.kind === kind) && (text === '' || matches(issue, text)),
    );
    const kept = { kind, q: route.search.q };
    const matching = all?.filter((issue) => text === '' || matches(issue, text));
    const countOf = (each: IssueKind | undefined) =>
      matching === undefined
        ? undefined
        : fmtNum(matching.filter((issue) => each === undefined || issue.kind === each).length);
    const state = resolved ? 'resolved' : 'open';
    const some = kind === undefined ? 'issues' : ISSUE_KINDS[kind].many.toLowerCase();
    const whereOf = (issue: Issue) => {
      const where = issueWhere(issue);
      return where === undefined ? null : NodeName(h, where);
    };
    return Page(h, {
      title: 'Issues',
      subbar: Subbar(h, {
        label: 'Issues by state',
        tabs: [
          {
            label: 'Open',
            href: issuesHref(app, here, kept),
            current: !resolved,
            count: open?.length,
            reading: awaited(h.queries.open),
            note: firing === 0 ? undefined : `${firing} firing`,
          },
          {
            label: 'Resolved',
            href: issuesHref(app, here, { ...kept, tab: 'resolved' }),
            current: resolved,
            count: closed?.length,
            reading: awaited(h.queries.closed),
          },
        ],
      }),
      children: [
        IndexTools(h, {
          children: [
            FilterField(h, {
              value: q,
              label: 'Filter issues',
              onInput: (value) => IssuesMessage.ChangedText({ text: value }),
            }),
            MenuButton(h, {
              key: 'kind',
              props: {
                look: 'button',
                size: 's',
                icon: 'list-filter',
                label: kind === undefined ? 'Kind: all' : `Kind: ${ISSUE_KINDS[kind].many}`,
                text: kind === undefined ? 'All kinds' : ISSUE_KINDS[kind].many,
                entries: [
                  {
                    value: 'all',
                    label: 'All kinds',
                    selected: kind === undefined,
                    detail: countOf(undefined),
                  },
                  ...IssueKind.literals.map((each) => ({
                    value: each,
                    label: ISSUE_KINDS[each].many,
                    icon: ISSUE_KINDS[each].icon,
                    selected: each === kind,
                    detail: countOf(each),
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => IssuesMessage.PickedKind({ kind: value }) },
            }),
            (kind === undefined && q === '') || rows?.length === 0
              ? null
              : ClearFilters(h, IssuesMessage.ClearedFilters()),
          ],
          end: h.a
            .class('btn')
            .attrs({ href: rulesHref(app, here), 'data-size': 's' })
            .children(Icon(h, 'siren'), 'Alert rules'),
        }).class('index-tools-wide'),
        IndexTable(h, {
          label: resolved ? 'Resolved issues' : 'Open issues',
          noun: 'the issues',
          held: app,
          rows: rows === undefined ? undefined : by === null ? rows : sortedBy(rows, by, valueOf),
          failure: failureOf(result),
          id: (issue) => issue.id,
          done: (issue) => issue.status === 'resolved',
          name: {
            label: 'Issue',
            least: 260,
            room: 400,
            wraps: true,
            href: (issue) => issueHref(app, { ...here, stage: StageName.make(issue.stage) }, issue.id),
            text: issueTitle,
            icon: (issue) => (issue.status === 'resolved' ? 'circle-check' : ISSUE_KINDS[issue.kind].icon),
            tone: (issue) => (issue.status === 'firing' ? 'bad' : undefined),
            beside: (issue) => {
              const { tone, text: words } = issueStatus(issue);
              return issue.status === 'firing' || issue.status === 'muted'
                ? Status(h, tone, words, { live: issue.status === 'firing', muted: issue.status === 'muted' })
                : null;
            },
            sub: (issue) => issue.message ?? ISSUE_KINDS[issue.kind].label,
          },
          columns: [
            {
              key: 'where',
              label: 'Where',
              width: [172, 250],
              yields: 1,
              after: 340,
              cell: whereOf,
            },
            {
              key: 'stage',
              label: 'Stage',
              width: 76,
              yields: 2,
              cell: (issue) => StageMark(h, issue.stage),
            },
            {
              key: 'count',
              label: 'Events',
              sort: 'number',
              // Its longest words whole: "488.3K dead letters", after the trend of what's open.
              width: resolved ? 150 : 200,
              yields: 3,
              cell: (issue) => eventsOf(h, issue),
            },
            {
              key: 'seen',
              label: resolved ? 'Resolved' : 'Last seen',
              width: resolved ? 200 : 112,
              end: true,
              card: 'end',
              sort: 'number',
              cell: (issue) => {
                const at = seenAt(issue);
                const how = howResolved(issue);
                return h.span
                  .class('issue-seen')
                  .children(
                    at === undefined
                      ? h.span
                          .attr('title', issue.firstSeen && `Since ${when(issue.firstSeen)}`)
                          .children('Now')
                      : h.time.attrs({ datetime: at, title: when(at) }).children(relTime(at)),
                    how === undefined ? null : h.span.class('issue-how').children(how),
                  );
              },
            },
          ],
          lines: (issue) => {
            const how = howResolved(issue);
            return [
              ...(issueWhere(issue) === undefined ? [] : [whereOf(issue)]),
              StageMark(h, issue.stage),
              ...(issue.count === undefined ? [] : [eventsOf(h, issue)]),
              ...(how === undefined ? [] : [how]),
            ];
          },
          sort: { by, on: (next) => IssuesMessage.Sorted({ by: sortParam(next) ?? null }) },
          empty:
            all !== undefined && all.length > 0
              ? NoMatches(h, {
                  title: text === '' ? `No ${state} ${some}` : `No ${state} ${some} match “${q.trim()}”`,
                  onClear: IssuesMessage.ClearedFilters(),
                })
              : resolved
                ? EmptyState(h, {
                    icon: 'circle-check',
                    title: 'Nothing resolved yet',
                    children: [
                      `What’s resolved, recovers or is redriven stays here for ${ISSUE_RESOLVED_DAYS} days.`,
                    ],
                  })
                : EmptyState(h, {
                    icon: 'circle-check',
                    title: 'No open issues',
                    children: [
                      'Errors, firing alert rules, dead letters and secrets nothing sets are listed here.',
                    ],
                  }),
        }),
      ],
    });
  },
});
