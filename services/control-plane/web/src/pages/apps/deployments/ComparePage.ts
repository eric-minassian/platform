/**
 * What one deployment has that another doesn't, a preview's beside prod's most often: the commits
 * each has served that the other hasn't, how their configs differ, and between two stages the
 * flags and secrets, which no deployment brings along.
 */
import '../../../styles/deployments.css';
import { type AppSummary, type DeploymentRecord, manifestChanges } from '@ericminassian/platform-core';
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Head, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { commitsApart } from '#domain/compare';
import { changeLines } from '#domain/config-changes';
import { refName, comparisonName, deploymentTitle } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { agoFormat, momentFormat, shortId } from '#domain/format';
import { DeploymentStatusMark } from '../../../features/deployments/parts.ts';
import { FlagsApart, SecretsApart } from '../../../features/deployments/StagesApart.ts';
import { deploymentHref, type Here, hereOf, pageHref, pageTitle } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment, ListDeployments } from '../../../queries/deployments.ts';
import { FlagsLive } from '../../../queries/flags.ts';
import { SecretsLive } from '../../../queries/secrets.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Diff } from '../../../ui/Diff.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { ExternalLink, Section, Skeleton, StageName as StageMark } from '../../../ui/parts.ts';

const CompareRoute = AppRoute.subset(['Compare']);

/** Commits past these are on Deployments. */
const COMMITS_SHOWN = 10;

export const ComparePage = Html.component({
  name: 'ComparePage',
  props: Schema.Struct({ route: CompareRoute }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    base: {
      query: GetDeployment,
      args: ({ props }) =>
        props.route.search.base === undefined ? undefined : { id: props.route.search.base },
    },
    head: {
      query: GetDeployment,
      args: ({ props }) =>
        props.route.search.head === undefined ? undefined : { id: props.route.search.head },
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.route.params.app }) },
  },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    head: ({ props, queries: { head, base } }) => [
      Head.title(
        pageTitle(
          AsyncResult.isSuccess(head) && AsyncResult.isSuccess(base)
            ? comparisonName(head.value, base.value)
            : 'Compare deployments',
          props.route,
        ),
      ),
    ],
    view: (h) => {
      const { route } = h.props;
      const { app } = route.params;
      const here = hereOf(route);
      const list = { href: pageHref(app, 'Deployments', here), label: 'All deployments' };
      const utc = h.reads.prefs?.utc === true;
      const { base: baseId, head: headId } = route.search;
      if (baseId === undefined || headId === undefined)
        return Page(h, {
          children: NotFound(h, {
            title: 'Two deployments to compare',
            body: 'Pick a deployment, then Compare, to see what changed between it and another.',
            action: list,
          }),
        });
      // A side the app doesn't have (another app's deployment included) leaves nothing to compare.
      const gone = (result: typeof h.queries.base, id: string) =>
        failureOf(result)?.kind === 'not_found' || (AsyncResult.isSuccess(result) && result.value.app !== app)
          ? id
          : undefined;
      const absent = gone(h.queries.base, baseId) ?? gone(h.queries.head, headId);
      if (absent !== undefined)
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'deployment', shortId(absent), `in ${app}`),
            body: 'It may have been deleted with its stage, or belong to another app.',
            action: list,
          }),
        });
      const { base: baseRead, head: headRead } = h.queries;
      const base = AsyncResult.isSuccess(baseRead) ? baseRead.value : undefined;
      const head = AsyncResult.isSuccess(headRead) ? headRead.value : undefined;
      const failure = failureOf(baseRead) ?? failureOf(headRead);
      const ready = base !== undefined && head !== undefined;
      if (!ready && failure !== undefined)
        return Page(h, {
          title: 'Compare deployments',
          children: ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the deployments', failure },
          }),
        });
      const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      const heads = h.div
        .key('sides')
        .class('compare-sides')
        .children(
          side(h, { app, here, d: head, summary, utc }),
          h.span.class('compare-arrow').children(Icon(h, 'arrow-right')),
          side(h, { app, here, d: base, summary, utc }),
        );
      if (!ready)
        return Page(h, {
          title: 'Compare deployments',
          children: [
            heads,
            ...[120, 72, 184, 144].map((height, i) =>
              h.div
                .key(String(i))
                .class('section')
                .attr('aria-busy', 'true')
                .style({ minHeight: `${height}px` })
                .children(
                  h.div.class('section-head').children(Skeleton(h, 'h-3 w-24')),
                  Skeleton(h, 'h-2.5 w-4/5'),
                  Skeleton(h, 'h-2.5 w-3/5'),
                ),
            ),
          ],
        });

      const across = head.stage !== base.stage;
      const [from, to] = across ? [head.stage, base.stage] : [shortId(head.id), shortId(base.id)];
      // A stage destroyed since keeps its deployments, not its flags and secrets.
      const standing = [head, base].every((d) => summary?.stages.some((record) => record.stage === d.stage));
      const stages = { app, head: StageName.make(head.stage), base: StageName.make(base.stage) };
      return Page(h, {
        title: comparisonName(head, base),
        children: [
          heads,
          commits(h, {
            app,
            here,
            head,
            base,
            repo: summary?.app.repo,
            all: AsyncResult.getOrElse(h.queries.deployments, () => []),
            utc,
          }),
          Section(h, {
            title: 'Config',
            note: h.span.children(
              h.span.class('mono').children('plat.config.ts'),
              ` · ${from} against ${to}`,
            ),
            children: [config(h, base, head)],
          }),
          across && standing ? FlagsApart(h, { key: 'flags', props: stages }) : null,
          across && standing ? SecretsApart(h, { key: 'secrets', props: stages }) : null,
        ],
      });
    },
  })
  .pipe(Component.provide([FlagsLive, SecretsLive]));

const createdOf = (h: Html.H<never>, d: DeploymentRecord, utc: boolean) =>
  h.time
    .attrs({ datetime: d.createdAt, title: momentFormat(utc)(d.createdAt) })
    .children(agoFormat(utc)(d.createdAt));

/** One of the two: its stage, what it is and where it came from. */
const side = (
  h: Html.H<never>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly d: DeploymentRecord | undefined;
    readonly summary: AppSummary | undefined;
    readonly utc: boolean;
  },
) => {
  const { app, here, d, summary, utc } = options;
  if (d === undefined)
    return h.div
      .class('compare-side')
      .attr('aria-busy', 'true')
      .children(
        h.div.class('compare-line').children(Skeleton(h, 'h-2.5 w-20')),
        h.div.class('compare-title').children(Skeleton(h, 'h-3 w-56 max-w-full')),
        h.div.class('compare-line').children(Skeleton(h, 'h-2.5 w-44')),
      );
  const current = summary?.stages.find((record) => record.stage === d.stage)?.currentDeployment === d.id;
  const facts = [
    h.span.class('mono').children(shortId(d.id)),
    d.commit === undefined ? null : h.span.class('mono').children(d.commit.slice(0, 7)),
    refName(d) ?? null,
    createdOf(h, d, utc),
  ].filter((fact) => fact !== null);
  return h.section
    .class('compare-side')
    .attr('aria-label', `${shortId(d.id)} on ${d.stage}`)
    .children(
      h.div
        .class('compare-line')
        .children(
          StageMark(h, d.stage),
          current ? h.span.class('t-secondary').children('current') : DeploymentStatusMark(h, d),
        ),
      h.h2
        .class('compare-title')
        .children(h.a.attr('href', deploymentHref(app, here, d.id)).children(deploymentTitle(d))),
      h.div
        .class('compare-line t-secondary')
        .children(facts.map((fact, i) => h.span.key(String(i)).children(i === 0 ? null : '· ', fact))),
    );
};

const commits = (
  h: Html.H<never>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly head: DeploymentRecord;
    readonly base: DeploymentRecord;
    readonly repo: string | undefined;
    readonly all: ReadonlyArray<DeploymentRecord>;
    readonly utc: boolean;
  },
) => {
  const { app, here, head, base, repo, all, utc } = options;
  const [from, to] = [refName(head), refName(base)];
  const words = (...children: ReadonlyArray<View.Input<never>>) =>
    Section(h, { title: 'Commits', children: [h.p.class('t-secondary').children(...children)] });
  if (head.commit === undefined || base.commit === undefined)
    return words(
      head.commit === base.commit
        ? 'Neither was deployed from a commit.'
        : `${shortId((head.commit === undefined ? head : base).id)} wasn’t deployed from a commit.`,
    );
  if (head.commit === base.commit)
    return words('Both are ', h.span.class('mono').children(head.commit.slice(0, 7)), '.');
  const apart = commitsApart(all, head, base);
  const shown = apart.slice(0, COMMITS_SHOWN);
  return Section(h, {
    title: 'Commits',
    note: from !== undefined && to !== undefined && from !== to ? `${from} against ${to}` : undefined,
    end:
      repo === undefined
        ? undefined
        : [
            ExternalLink(
              h,
              `https://github.com/${repo}/compare/${base.commit}...${head.commit}`,
              'Diff on GitHub',
            ),
          ],
    children: [
      h.ul.class('commits').children(
        shown.map(({ side: which, deployment: d }) =>
          h.li
            .key(`${which}:${d.id}`)
            .class('commit')
            .children(
              h.span.class('commit-side').children(which === 'ahead' ? 'Ahead' : 'Behind'),
              h.span.class('mono').children((d.commit ?? '').slice(0, 7)),
              h.span.class('commit-message').children(deploymentTitle(d)),
              h.span.class('commit-where').children(
                `on ${d.stage} as `,
                h.a
                  .class('mono')
                  .attr('href', deploymentHref(app, here, d.id))
                  .children(shortId(d.id)),
                ' · ',
                createdOf(h, d, utc),
              ),
            ),
        ),
        apart.length > shown.length
          ? h.li
              .key('more')
              .class('commit t-secondary')
              .children(h.span.class('commit-more').children(`${apart.length - shown.length} more`))
          : null,
      ),
    ],
  });
};

/** What `head`'s config takes away from `base`'s and what it adds. */
const config = (h: Html.H<never>, base: DeploymentRecord, head: DeploymentRecord) => {
  if (base.manifest === undefined || head.manifest === undefined)
    return h.p
      .class('t-secondary')
      .children(`The config of ${shortId((head.manifest === undefined ? head : base).id)} wasn’t kept.`);
  const changes = manifestChanges(base.manifest, head.manifest);
  return changes.length === 0
    ? h.p.class('t-secondary').children('Their configs are the same.')
    : Diff(h, { lines: changeLines(changes) });
};
