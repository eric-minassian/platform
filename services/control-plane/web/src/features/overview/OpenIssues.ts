/**
 * What needs a look: the first of the open issues, firing ones on top. Prod's lists every stage's, as Issues
 * does.
 */
import { type Issue, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { fmtDateTime, relShort } from '#domain/format';
import { attentionOn, countWords, ISSUE_KINDS, issueTitle } from '#domain/issues';
import { nodeWords } from '#domain/nodes';
import { Here, issueHref, issuesHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListIssues } from '../../queries/changes.ts';
import { Icon } from '../../ui/Icon.ts';
import { QuietLink } from '../../ui/parts.ts';
import { Card, CardFailed, CardList, CardReading } from './Card.ts';

const SHOWN = 5;

export const OpenIssues = Html.component({
  name: 'OpenIssues',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    issues: { query: ListIssues, args: ({ props }) => ({ app: props.app, status: 'open' as const }) },
    // Says how many there are, usually sooner: what's under this card starts where it will stay.
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here } = h.props;
    const held = `overview-issues:${app}/${stage}`;
    const result = h.queries.issues;
    const open = AsyncResult.isSuccess(result)
      ? result.value.issues.filter(
          (issue) => issue.status !== 'muted' && (stage === PROD_STAGE || issue.stage === stage),
        )
      : undefined;
    const { summary } = h.queries;
    const expected = AsyncResult.isSuccess(summary) ? attentionOn(summary.value, stage)?.open : undefined;
    const more = open === undefined ? 0 : open.length - SHOWN;
    return Card(h, {
      part: 'issues',
      title: 'Open issues',
      count: open?.length === 0 ? null : open?.length,
      end: [QuietLink(h, issuesHref(app, here), 'Issues')],
      children: [
        open === undefined
          ? AsyncResult.isFailure(result)
            ? CardFailed(h, 'Couldn’t load the issues', result)
            : CardReading(
                h,
                held,
                expected === undefined
                  ? null
                  : { rows: Math.min(SHOWN, Math.max(1, expected)), more: expected > SHOWN },
              )
          : CardList(h, held, [
              ...open.slice(0, SHOWN).map((issue) => row(h, app, here, issue)),
              open.length === 0
                ? h.p
                    .key('none')
                    .class('ov-none')
                    .children(
                      h.span.class('ov-none-mark').children(Icon(h, 'circle-check')),
                      'No open issues',
                    )
                : null,
              more > 0
                ? h.a
                    .key('more')
                    .class('ov-more')
                    .attr('href', issuesHref(app, here))
                    .children(`${more} more`)
                : null,
            ]),
      ],
    });
  },
});

const row = (h: Html.H<never>, app: AppName, here: Here, issue: Issue) =>
  h.a
    .key(issue.id)
    .class('ov-row')
    .attrs({
      href: issueHref(app, { ...here, stage: StageName.make(issue.stage) }, issue.id),
      'data-firing': issue.status === 'firing' ? '' : undefined,
    })
    .children(
      h.span.class('ov-row-mark').children(Icon(h, ISSUE_KINDS[issue.kind].icon)),
      h.span.class('ov-row-text').children(
        h.span
          .class('ov-row-line')
          .attr('title', issueTitle(issue))
          .children(
            issue.status === 'firing' ? h.span.class('sr-only').children('Firing: ') : null,
            h.b.children(issueTitle(issue)),
          ),
        h.span.class('ov-row-sub').children(about(h, issue)),
      ),
      issue.firstSeen === undefined
        ? null
        : h.time
            .class('ov-row-age')
            .attrs({ datetime: issue.firstSeen, title: `Since ${fmtDateTime(issue.firstSeen)}` })
            .children(relShort(issue.firstSeen)),
    );

/** An error's place and how often, else what the API says of it: a rule's cause, the dead letter's error. */
const about = (h: Html.H<never>, issue: Issue) => {
  if (issue.kind !== 'error' || issue.where === undefined)
    return [issue.message ?? ISSUE_KINDS[issue.kind].label];
  const { name, what, plain } = nodeWords(issue.where);
  const count = countWords(issue);
  return [
    h.span.class(plain ? undefined : 'mono').children(name),
    what === undefined ? '' : ` ${what}`,
    count === undefined ? '' : ` · ${count}`,
  ];
};
