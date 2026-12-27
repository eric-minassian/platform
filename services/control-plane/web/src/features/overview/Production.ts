/**
 * What the stage serves now: its live deployment, where it came from and what going live did, with
 * the way back to the one before, or forward again after a rollback (prod), or to what it differs in
 * from prod (a preview). A newer deployment that's still going, or failed, is said here too, since
 * the live one would hide it.
 */
import {
  type AppSummary,
  type DeploymentImpact,
  type DeploymentRecord,
  names,
  PROD_STAGE,
  type StageRecord,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { beforeOf, forwardOf, hostsOf, liveOn, pendingOf, refName, switchesOf } from '#domain/deployments';
import { counted, fmtDateTime, fmtNum, relTime, shortId } from '#domain/format';
import { impactFigures, type ImpactFigure as Figure, noImpactReason } from '#domain/impact';
import { isProtected } from '#domain/status';
import { timeFormat } from '#domain/time';
import {
  compareHref,
  deploymentHref,
  errorHref,
  Here,
  logsHref,
  pageHref,
  settingsHref,
} from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment, GetImpact, ListDeployments } from '../../queries/deployments.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import {
  awaited,
  heldHeight,
  heldBoxes,
  heldSections,
  HoldsBoxes,
  HoldsHeights,
  HoldsSections,
  onPhone,
  sectionsOr,
  type UsualSection,
} from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, QuietLink, SkeletonText, Status } from '../../ui/parts.ts';
import { Term } from '../../ui/Term.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import { ImpactFigure } from '../deployments/ImpactFigure.ts';
import {
  actorLabel,
  actorShort,
  deploymentName,
  DeploymentStatusMark,
  inProgress,
  tookOf,
} from '../deployments/parts.ts';
import { RollbackDialog } from '../deployments/RollbackDialog.ts';
import { Card, CardFailed } from './Card.ts';

const ProductionMessage = UiSchema.TaggedEnum({
  ClickedRollback: { id: Schema.String },
  ClosedRollback: {},
});
type Msg = typeof ProductionMessage.Type;
type H = Html.H<Msg>;

export const Production = Html.component({
  name: 'Production',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Struct({
    /** The deployment asked about, kept as the question closes so it fades out with its words. */
    rollback: Schema.NullOr(Schema.Struct({ id: Schema.String, open: Schema.Boolean })),
  }),
  message: ProductionMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    // Once another is live, neither the last one nor what it did is told of it.
    live: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props, queries }) => liveOn(queries.summary, props.stage),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
    },
    impact: {
      query: GetImpact,
      dropPrevious: true,
      args: ({ props, queries }) => liveOn(queries.summary, props.stage),
    },
  },
  restore: () => ({ rollback: null }),
}).make({
  init: () => ({ rollback: null }),
  update: {
    ClickedRollback: ($, { id }) => $.evolve({ rollback: () => ({ id, open: true }) }),
    ClosedRollback: ($) =>
      $.evolve({ rollback: (asked) => (asked === null ? null : { ...asked, open: false }) }),
  },
  view: (h, model) => {
    const { app, stage, here } = h.props;
    const { summary, live, deployments, impact } = h.queries;
    const held = `overview-live:${app}/${stage}`;
    const record = AsyncResult.isSuccess(summary) ? recordOf(summary.value, stage) : undefined;
    const listed = AsyncResult.isSuccess(deployments) ? deployments.value : undefined;
    // The list, read alongside the app, has the live one too: it needn't wait for its own read.
    const d = AsyncResult.isSuccess(live)
      ? live.value
      : listed?.find((each) => each.id === record?.currentDeployment);
    // Prod that was rolled back goes forward again from here: the one before it may be what broke it.
    const ahead = d === undefined || listed === undefined ? undefined : forwardOf(listed, d);
    const target = ahead ?? (d === undefined || listed === undefined ? undefined : beforeOf(listed, d));
    const asked = listed?.find((each) => each.id === model.rollback?.id);
    const prod = AsyncResult.isSuccess(summary)
      ? recordOf(summary.value, PROD_STAGE)?.currentDeployment
      : undefined;
    const title = `${stage === PROD_STAGE ? 'Production' : (record?.preview ?? /^pr-\d+$/.test(stage)) ? 'Preview' : stage} deployment`;
    const card = <C extends View.Children<Msg>>(body: C, action: View.Content<Msg> | null = null) =>
      Card(h, {
        part: 'live',
        title,
        end: [
          action,
          h.span
            .class('ov-live-more')
            .children(QuietLink(h, pageHref(app, 'Deployments', here), 'Deployments')),
        ],
        children: body,
      });
    if (record === undefined || (d === undefined && record.currentDeployment !== undefined)) {
      const failed = AsyncResult.isFailure(summary)
        ? summary
        : AsyncResult.isFailure(live)
          ? live
          : undefined;
      return card(
        failed === undefined
          ? [reading(h, held)]
          : [CardFailed(h, 'Couldn’t load the live deployment', failed)],
      );
    }
    const pending = pendingOf(listed ?? [], stage, d);
    if (d === undefined)
      return card([
        h.div
          .key('nothing')
          .class('ov-live')
          .children(
            h.p.class('ov-live-none').children(`Nothing is live on ${stage} yet.`),
            pending === undefined
              ? null
              : h.dl.class('ov-facts').children(pendingFact(h, app, here, pending)),
          ),
      ]);
    const waiting = awaited(impact, deployments, live);
    const facts = (at: 0 | 1 | 2) =>
      h.dl.class('ov-facts').onMount(HoldsSections({ key: `${held}:${at}`, reading: waiting }));
    return h.div.class('contents').children(
      card(
        [
          h.div
            .key('live')
            .class('ov-live')
            // As tall as last time until what going live did is read: its lines are as many as there's to
            // say.
            .style({ height: waiting ? heldHeight(held) : undefined })
            .attr('aria-busy', waiting ? 'true' : undefined)
            .onMount(HoldsHeights({ key: held }))
            .children(
              facts(0).children(
                fact(
                  h,
                  'Deployment',
                  h.a
                    .class('ov-id mono')
                    .attrs({ href: deploymentHref(app, here, d.id), 'data-hit': '' })
                    .children(deploymentName(d)),
                  Status(h, 'ok', 'Live'),
                ),
                domains(h, AsyncResult.isSuccess(summary) ? summary.value : undefined, record),
                record.compute === undefined
                  ? null
                  : fact(h, 'Compute', Term(h, { key: 'compute', props: { term: record.compute } })),
              ),
              facts(1).children(
                fact(h, 'Created', created(h, d, h.reads.prefs.utc)),
                switchedFact(h, app, here, d, h.reads.prefs.utc),
                sinceFact(h, app, here, d, impact, held),
                accessFact(h, app, here, AsyncResult.isSuccess(summary) ? summary.value : undefined, stage),
                stage === PROD_STAGE
                  ? null
                  : awaited(live)
                    ? dataReading(h, `${held}:1`)
                    : dataFact(h, app, stage, d),
              ),
              facts(2)
                .class('ov-facts ov-facts-wide')
                .children(
                  fact(
                    h,
                    'Source',
                    source(h, d, AsyncResult.isSuccess(summary) ? summary.value.app.repo : undefined),
                  ),
                  pending === undefined ? null : pendingFact(h, app, here, pending),
                ),
            ),
        ],
        stage === PROD_STAGE
          ? AsyncResult.isFailure(deployments)
            ? // What it would go back to wasn't read: the action stays, off, and says why.
              WhyOff(h, {
                key: 'rollback-off',
                props: {
                  label: 'Instant rollback',
                  why: 'Couldn’t load the deployments to roll back to',
                  icon: 'rotate-ccw',
                },
              })
            : target === undefined
              ? null
              : Button(h, { size: 's', icon: ahead === undefined ? 'rotate-ccw' : 'rotate-cw' })
                  .id(h.id('rollback'))
                  .attr(
                    'title',
                    `${ahead === undefined ? 'Back' : 'Forward'} to ${deploymentName(target)}, without a new build`,
                  )
                  .on('click', ProductionMessage.ClickedRollback({ id: target.id }))
                  .children(ahead === undefined ? 'Instant rollback' : 'Roll forward')
          : prod === undefined
            ? null
            : h.a
                .class('btn')
                .attrs({ 'data-size': 's', href: compareHref(app, here, prod, d.id) })
                .children(Icon(h, 'git-compare'), 'Compare with prod'),
      ),
      asked === undefined
        ? null
        : RollbackDialog(h, {
            key: `rollback:${asked.id}`,
            props: {
              app,
              stage,
              deployment: asked,
              open: model.rollback?.open === true,
              returnTo: h.id('rollback'),
            },
            onEmit: { Closed: () => ProductionMessage.ClosedRollback() },
          }),
    );
  },
});

const recordOf = (summary: AppSummary, stage: string): StageRecord | undefined =>
  summary.stages.find((each) => each.stage === stage);

const fact = <M, C extends View.Children<M>>(h: Html.H<M>, name: string, ...value: C) =>
  h.div.key(name).children(h.dt.children(name), h.dd.children(value));

/** Every host it answers at, each opening it. */
const domains = (h: H, summary: AppSummary | undefined, record: StageRecord) => {
  const hosts = hostsOf(summary, record);
  return fact(
    h,
    hosts.length === 1 ? 'Domain' : 'Domains',
    h.span.class('ov-domains').children(
      hosts.map((host) =>
        h.a
          .key(host)
          .class('ov-domain')
          .attrs({
            href: host === record.host ? record.url : `https://${host}`,
            target: '_blank',
            rel: 'noreferrer',
          })
          .children(
            host,
            h.span.class('sr-only').children(' (opens in a new tab)'),
            Icon(h, 'arrow-up-right', 's'),
          ),
      ),
    ),
  );
};

const clock = (utc: boolean) => timeFormat(utc, { hour: '2-digit', minute: '2-digit' });

/** "3h ago by CI · 12:40 · built in 1m 20s", breaking between its parts only. */
const created = (h: H, d: DeploymentRecord, utc: boolean) => {
  const at = d.createdAt;
  const took = tookOf(d);
  return h.span
    .class('ov-created dotted')
    .children(
      h.span.children(
        h.time.attrs({ datetime: at, title: fmtDateTime(at) }).children(h.b.children(relTime(at))),
        ' ',
        h.span.attr('title', actorLabel(d.actor)).children(`by ${actorShort(d.actor)}`),
      ),
      h.span.children(`${clock(utc)(at)}${utc ? ' UTC' : ''}`),
      took === undefined ? null : h.span.children(`built in ${took}`),
    );
};

/** "Rolled back 2 min ago by demo · 19:32 · from tasgq7dp": how it came to be live again. */
const switchedFact = (h: H, app: AppName, here: Here, d: DeploymentRecord, utc: boolean) => {
  const last = switchesOf(d).at(-1);
  return last === undefined
    ? null
    : fact(
        h,
        last.forward ? 'Rolled forward' : 'Rolled back',
        h.span.class('ov-created dotted').children(
          h.span.children(
            h.time
              .attrs({ datetime: last.at, title: fmtDateTime(last.at) })
              .children(h.b.children(relTime(last.at))),
            last.by === undefined ? '' : ` by ${last.by}`,
          ),
          h.span.children(`${clock(utc)(last.at)}${utc ? ' UTC' : ''}`),
          h.span.children(
            'from ',
            h.a
              .class('link mono')
              .attr('href', deploymentHref(app, here, last.from))
              .children(shortId(last.from)),
          ),
        ),
      );
};

/** Errors named among the figures before the rest are left to the deployment's page. */
const ERRORS = 1;

/** What going live did while it's read: a line for each it had, the last what it's compared with. */
const sinceReading = (h: H, held: string) => {
  const row = onPhone() ? 32 : 22;
  const lines = heldBoxes(`${held}:since`) ?? [
    [150, row],
    [150, row],
    [180, 18],
  ];
  return h.span
    .class('ov-since')
    .attr('aria-busy', 'true')
    .children(
      lines.map(([width, height], at) =>
        h.span
          .key(String(at))
          .class(at === lines.length - 1 ? 'ov-since-note' : 'ov-since-row')
          .style({ width: `${width}px`, height: `${height}px` })
          .children(
            SkeletonText(h, at === lines.length - 1 ? 'first hour vs the hour before' : '5xx  0.06% → 0.80%'),
          ),
      ),
    );
};

/** What going live did, figure by figure, each opening what it was told from. */
const sinceFact = (
  h: H,
  app: AppName,
  here: Here,
  d: DeploymentRecord,
  result: AsyncResult.AsyncResult<DeploymentImpact, unknown>,
  held: string,
) => {
  const impact = AsyncResult.isSuccess(result) ? result.value : undefined;
  if (impact === undefined)
    return fact(
      h,
      'Since deploy',
      AsyncResult.isFailure(result)
        ? h.a
            .class('ov-since-none')
            .attr('href', deploymentHref(app, here, d.id))
            .children('Couldn’t load what it did')
        : sinceReading(h, held),
    );
  const figures = impactFigures(impact);
  const span = impact.minutes === 60 ? 'hour' : `${impact.minutes} minutes`;
  const mine: Here = { ...here, time: {} };
  const line = (key: string, name: string, href: string, figure: Figure | Omit<Figure, 'key'>) =>
    h.a
      .key(key)
      .class('ov-since-row')
      .attr('href', href)
      .children(h.span.children(name), ImpactFigure(h, { key: '5xx', ...figure }));
  return fact(
    h,
    'Since deploy',
    h.span
      .class('ov-since')
      .onMount(HoldsBoxes({ key: `${held}:since` }))
      .children(
        ...(figures ?? []).map((figure) =>
          line(
            figure.key,
            figure.key,
            figure.key === '5xx'
              ? logsHref(app, mine, { f: { status: ['5xx'], revs: [d.id] } })
              : deploymentHref(app, here, d.id),
            figure,
          ),
        ),
        ...impact.newErrors.slice(0, ERRORS).map((error) =>
          line(error.fingerprint, error.name, errorHref(app, here, error.fingerprint), {
            before: '0',
            after: fmtNum(error.count),
            change: `+${fmtNum(error.count)}`,
            worse: true,
          }),
        ),
        h.span
          .key('note')
          .class('ov-since-note')
          .children(
            figures === undefined
              ? noImpactReason(impact)
              : impact.before === null
                ? `the first ${span}`
                : `first ${span} vs the ${span} before`,
            impact.newErrors.length > ERRORS
              ? ` · ${impact.newErrors.length - ERRORS} more new ${impact.newErrors.length - ERRORS === 1 ? 'error' : 'errors'}`
              : '',
          ),
      ),
  );
};

/** Who gets in, for a stage that isn't open to anyone. */
const accessFact = (h: H, app: AppName, here: Here, summary: AppSummary | undefined, stage: string) => {
  if (!isProtected(summary?.app, stage)) return null;
  const access = summary?.app.access;
  const people = (access?.members.length ?? 0) + (access?.emails.length ?? 0);
  return fact(
    h,
    'Access',
    h.a
      .class('ov-access')
      .attr('href', settingsHref(app, here, 'access'))
      .children(
        Icon(h, 'lock', 's'),
        `Protected · ${people === 0 ? `members of ${summary?.app.org ?? 'its org'} only` : `${counted(people, 'person', 'people')} let in`}`,
      ),
  );
};

/** What a preview keeps apart from prod: nothing it writes reaches prod's data. */
const dataFact = (h: H, app: AppName, stage: StageName, d: DeploymentRecord) => {
  const table = d.manifest?.db === true ? names.table(app, stage) : undefined;
  const files = (d.manifest?.storage.length ?? 0) > 0 ? names.storagePrefix(app, stage) : undefined;
  if (table === undefined && files === undefined) return null;
  return fact(
    h,
    'Data',
    'Its own ',
    ...(table === undefined ? [] : ['table ', h.span.class('mono').children(table)]),
    table !== undefined && files !== undefined ? ' and ' : '',
    ...(files === undefined ? [] : ['store prefix ', h.span.class('mono').children(files)]),
  );
};

/** Its place while the live deployment's manifest is read: the list, which draws the rest, has none. */
const dataReading = (h: H, held: string) => {
  const had = heldSections(held)?.find(({ title }) => title === 'Data');
  return had === undefined && heldSections(held) !== null
    ? null
    : fact(h, 'Data', SkeletonText(h, 'Its own table and store prefix')).style({
        minHeight: had === undefined ? undefined : `${had.height}px`,
      });
};

const source = (h: H, d: DeploymentRecord, repo: string | undefined) => {
  const ref = refName(d);
  const pr = ref?.startsWith('#') ? ref.slice(1) : undefined;
  const at = (path: string) => (repo === undefined ? undefined : `https://github.com/${repo}/${path}`);
  const outside = (href: string | undefined, words: string, mono: boolean) =>
    href === undefined
      ? h.span.class(mono ? 'mono' : undefined).children(words)
      : h.a
          .class(mono ? 'ov-out mono' : 'ov-out')
          .attrs({ href, target: '_blank', rel: 'noreferrer', title: 'On GitHub' })
          .children(words);
  return h.span.class('ov-source').children(
    ref === undefined
      ? null
      : h.span
          .class('ov-source-ref')
          .children(
            Icon(h, pr === undefined ? 'git-branch' : 'git-pull-request', 's'),
            outside(
              pr === undefined ? at(`tree/${ref}`) : at(`pull/${pr}`),
              pr === undefined ? ref : `Pull request #${pr}`,
              pr === undefined,
            ),
          ),
    h.span.class('ov-source-commit').children(
      ...(d.commit === undefined
        ? []
        : [
            Icon(h, 'git-commit-horizontal', 's'),
            outside(at(`commit/${d.commit}`), d.commit.slice(0, 7), true),
          ]),
      h.span
        .class('ov-source-message')
        .attr('title', d.message)
        .children(d.message?.split('\n')[0] ?? ''),
    ),
  );
};

/** The newest deployment, when it isn't the live one: it's on its way, or didn't make it. */
const pendingFact = (h: H, app: AppName, here: Here, d: DeploymentRecord) =>
  fact(
    h,
    inProgress.has(d.status) ? 'Deploying' : 'Last deploy',
    h.span.class('ov-pending').children(
      h.a
        .class('ov-id mono')
        .attrs({ href: deploymentHref(app, here, d.id), 'data-hit': '' })
        .children(deploymentName(d)),
      DeploymentStatusMark(h, d),
      h.span
        .class('ov-source-message')
        .attr('title', d.error ?? d.message)
        .children(`${relTime(d.createdAt)}${d.error === undefined ? '' : ` · ${d.error.split('\n')[0]}`}`),
    ),
  );

/** Its facts before it was ever drawn here, by the column they're in. */
const USUAL = [
  [
    { title: 'Deployment', height: 22, phone: 22 },
    { title: 'Domain', height: 22, phone: 22 },
    { title: 'Compute', height: 22, phone: 22 },
  ],
  [
    { title: 'Created', height: 22, phone: 22 },
    { title: 'Since deploy', height: 42, phone: 77 },
  ],
  [{ title: 'Source', height: 22, phone: 54 }],
] satisfies ReadonlyArray<ReadonlyArray<UsualSection>>;

const LIKE: Readonly<Record<string, string>> = {
  Deployment: 'tasgq7dp Live',
  Created: '3h ago by CI · 12:40',
  Source: 'main 4f2c1a9 What it changed',
};

/** The card while its deployment is read: the facts it had, each where it was. */
const reading = (h: H, held: string) =>
  h.div
    .key('reading')
    .class('ov-live')
    .style({ height: heldHeight(held) })
    .attr('aria-busy', 'true')
    .children(
      USUAL.map((usual, at) =>
        h.dl
          .key(String(at))
          .class('ov-facts', at === 2 && 'ov-facts-wide')
          .children(
            sectionsOr(usual, `${held}:${at}`).map(({ title, height }) =>
              fact(
                h,
                title,
                title === 'Since deploy'
                  ? sinceReading(h, held)
                  : h.span.class('ov-line').children(SkeletonText(h, LIKE[title] ?? 'app.example.com')),
              ).style({ minHeight: `${height}px` }),
            ),
          ),
      ),
    );
