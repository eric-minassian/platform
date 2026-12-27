/**
 * One deployment: what it changed on the map and in the config, what going live did to the
 * stage, how it was built, and the manifest it runs. Its stage can be rolled back to it, or
 * forward again; while it's live, back to the one before, or forward to the one it replaced. A
 * preview's is compared with what prod runs.
 */
import '../../../styles/deployments.css';
import { type DeploymentRecord, PROD_STAGE, wentLive } from '@ericminassian/platform-core';
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { changeLines } from '#domain/config-changes';
import { beforeOf, deploymentTitle, forwardOf, isForward, switchesOf } from '#domain/deployments';
import { type ApiFailure, failureOf } from '#domain/errors';
import { agoFormat, fmtBytes, momentFormat, shortId } from '#domain/format';
import { isProtected } from '#domain/status';
import { Changed, CHANGED } from '../../../features/deployments/Changed.ts';
import { DeploymentCommandsLive } from '../../../features/deployments/commands.ts';
import { Impact } from '../../../features/deployments/Impact.ts';
import {
  ActorName,
  deploymentName,
  DeploymentStatusMark,
  inProgress,
  RefMark,
  tookOf,
} from '../../../features/deployments/parts.ts';
import { RollbackDialog } from '../../../features/deployments/RollbackDialog.ts';
import { deploymentPart, deploymentRoom } from '../../../features/deployments/room.ts';
import { sentence, Steps } from '../../../features/deployments/Steps.ts';
import {
  compareHref,
  deploymentHref,
  type Here,
  hereOf,
  logsHref,
  pageHref,
  pageTitle,
} from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment, GetImpact, ListDeployments } from '../../../queries/deployments.ts';
import { ObserveLive } from '../../../queries/observe.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Json } from '../../../ui/Code.ts';
import { Diff } from '../../../ui/Diff.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { awaited, HoldsSections } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Icon } from '../../../ui/Icon.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  ExternalLink,
  Flash,
  KeyValues,
  Section,
  SectionFrames,
  StageName as StageMark,
} from '../../../ui/parts.ts';
import { Term } from '../../../ui/Term.ts';

const DeploymentRoute = AppRoute.subset(['Deployment']);

const DeploymentMessage = UiSchema.TaggedEnum({
  ClickedRollback: { id: Schema.String },
  ClosedRollback: { id: Schema.String },
  ToggledManifest: {},
});
type Msg = typeof DeploymentMessage.Type;

export const DeploymentPage = Html.component({
  name: 'DeploymentPage',
  props: Schema.Struct({ route: DeploymentRoute }),
  model: Schema.Struct({
    /** The deployment a rollback is asked about, kept as its review closes so it fades with its words. */
    rollback: Schema.NullOr(Schema.Struct({ id: Schema.String, open: Schema.Boolean })),
    manifest: Schema.Boolean,
  }),
  message: DeploymentMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    deployment: { query: GetDeployment, args: ({ props }) => ({ id: props.route.params.deployment }) },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    /** The app's, as the breadcrumb has them: its name and facts before it's read itself. */
    listed: { query: ListDeployments, args: ({ props }) => ({ app: props.route.params.app }) },
    /** Its stage's: what was live before it, and what it would roll back to. */
    siblings: {
      query: ListDeployments,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.deployment) && queries.deployment.value.app === props.route.params.app
          ? {
              app: props.route.params.app,
              stage: StageName.make(queries.deployment.value.stage),
            }
          : undefined,
    },
    impact: {
      query: GetImpact,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.deployment) && wentLive(queries.deployment.value)
          ? { id: props.route.params.deployment }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, rollback: null }),
})
  .make({
    init: () => ({ rollback: null, manifest: false }),
    update: {
      ClickedRollback: ($, { id }) => $.evolve({ rollback: { id, open: true } }),
      ClosedRollback: ($, { id }) => {
        const { route } = $.props;
        const closed = $.evolve({ rollback: { id, open: false } });
        return route.search.ask === undefined
          ? closed
          : closed.run(
              Router.patchSearch(DeploymentRoute, route, { ask: undefined }, { history: 'replace' }).pipe(
                Command.asNoop,
              ),
            );
      },
      ToggledManifest: ($) => $.evolve({ manifest: (open) => !open }),
    },
    head: ({ props, queries }) => {
      const { route } = props;
      const result = queries.deployment;
      const name = AsyncResult.isSuccess(result)
        ? deploymentTitle(result.value)
        : `Deployment ${shortId(route.params.deployment)}`;
      return [Head.title(pageTitle(isMissing(route, result) ? 'Not found' : name, route))];
    },
    view: (h, model) => {
      const { route } = h.props;
      const { app, deployment: id } = route.params;
      const utc = h.reads.prefs?.utc === true;
      const result = h.queries.deployment;
      // The platform keeps every deployment, so an id it doesn't know is mistyped, or another app's.
      if (isMissing(route, result))
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'deployment', id, `in ${app}`),
            body: 'The id may be mistyped, or belong to another app.',
            action: { href: pageHref(app, 'Deployments', hereOf(route)), label: 'All deployments' },
          }),
        });
      const held = `${app}/deployments/${id}`;
      const room = deploymentRoom(app, id);
      const listed = AsyncResult.isSuccess(h.queries.listed) ? h.queries.listed.value : undefined;
      const known = AsyncResult.isSuccess(result) ? result.value : listed?.find((each) => each.id === id);
      if (AsyncResult.isFailure(result) && known === undefined)
        return Page(h, {
          children: [
            ItemHeader(h, { title: shortId(id), noun: 'Deployment', facts: [] }),
            ErrorState(h, {
              key: 'failed',
              props: {
                title: 'Couldn’t load the deployment',
                waiting: result.waiting,
                failure: failureOf(result),
              },
            }),
          ],
        });

      const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      const record = summary?.stages.find((each) => each.stage === known?.stage);
      // Where it stands takes the app's stages; its links and its rollback, the deployments beside it.
      const placing = awaited(h.queries.summary);
      const live = record?.currentDeployment;
      const current = live === id;
      const gone = !placing && (record === undefined || record.status === 'destroyed');
      const prod = summary?.stages.find((each) => each.stage === PROD_STAGE)?.currentDeployment;
      const siblings = AsyncResult.isSuccess(h.queries.siblings)
        ? h.queries.siblings.value
        : listed?.filter((each) => each.stage === known?.stage);
      const repo = summary?.app.repo;
      const { impact: impactRead } = h.queries;
      const impact = AsyncResult.isSuccess(impactRead) ? impactRead.value : undefined;
      if (known === undefined)
        return Page(h, {
          children: [
            ItemHeader(h, {
              title: undefined,
              noun: 'Deployment',
              held,
              beside: [h.span.class('dep-key mono').attr('title', id).children(shortId(id))],
              facts: [undefined, undefined, undefined, undefined, undefined, undefined],
              usual: [48, 72, 64, 0, 90, 56],
              actions: [undefined, undefined, undefined, undefined],
              // Most often it's production's own that's opened, with nothing to compare it with.
              likely: LIKELY.with(2, null),
            }),
            reading(h, room, undefined),
          ],
        });
      const d = known;
      const stage = StageName.make(d.stage);
      const here: Here = { ...hereOf(route), stage };
      const before = siblings && beforeOf(siblings, d);
      const serving = siblings?.find((each) => each.id === live);
      // The live one goes forward to the one it replaced, once rolled back to, else back to the one
      // before it. Any other that was live can be served again.
      const target = gone
        ? undefined
        : current
          ? ((siblings && forwardOf(siblings, d)) ?? before)
          : wentLive(d)
            ? d
            : undefined;
      const ahead = target !== undefined && isForward(target, current ? d : serving);
      const factsAside = aside(h, {
        app,
        here,
        d,
        room,
        before,
        placing: placing || (siblings === undefined && awaited(h.queries.siblings)),
        live,
        ahead,
        siblings,
        repo,
        protected: isProtected(summary?.app, d.stage),
        gone,
        utc,
      });
      const asking = route.search.ask === 'rollback' && !placing;
      const asked = asking ? target : [d, ...(siblings ?? [])].find((each) => each.id === model.rollback?.id);
      return Page(h, {
        children: [
          ItemHeader(h, {
            title: deploymentTitle(d),
            noun: 'Deployment',
            held,
            beside: [h.span.class('dep-key mono').attr('title', d.id).children(deploymentName(d))],
            facts: [
              DeploymentStatusMark(h, d),
              placing
                ? undefined
                : current
                  ? h.span.class('dep-current').children('Current on', StageMark(h, d.stage))
                  : StageMark(h, d.stage),
              d.commit === undefined
                ? null
                : h.span.class('dep-commit').children(
                    Icon(h, 'git-commit-horizontal', 's'),
                    repo === undefined
                      ? h.span.class('mono').children(d.commit.slice(0, 7))
                      : h.a
                          .class('link mono')
                          .attrs({
                            href: `https://github.com/${repo}/commit/${d.commit}`,
                            target: '_blank',
                            rel: 'noreferrer',
                          })
                          .children(d.commit.slice(0, 7)),
                  ),
              d.ref === undefined ? null : RefMark(h, d),
              ActorName(h, d.actor, 'head'),
              h.time
                .attrs({ datetime: d.createdAt, title: momentFormat(utc)(d.createdAt) })
                .children(agoFormat(utc)(d.createdAt)),
            ],
            usual: [48, 72],
            actions: [
              placing && d.url !== undefined
                ? undefined
                : d.url === undefined || gone
                  ? null
                  : h.a
                      .class('btn')
                      .attrs({ 'data-size': 's', href: d.url, target: '_blank', rel: 'noreferrer' })
                      .children(Icon(h, 'arrow-up-right'), 'Visit'),
              h.a
                .class('btn')
                .attrs({ 'data-size': 's', href: logsHref(app, here, { f: { revs: [d.id] } }) })
                .children(Icon(h, 'logs'), 'Logs'),
              d.stage === PROD_STAGE || !wentLive(d)
                ? null
                : placing
                  ? undefined
                  : prod === undefined
                    ? null
                    : h.a
                        .class('btn')
                        .attrs({ 'data-size': 's', href: compareHref(app, here, prod, d.id) })
                        .children(Icon(h, 'git-compare'), 'Compare with prod'),
              placing || (current && siblings === undefined && awaited(h.queries.siblings))
                ? undefined
                : target === undefined
                  ? null
                  : Button(h, { size: 's', icon: ahead ? 'rotate-cw' : 'rotate-ccw' })
                      .id(h.id('rollback'))
                      .on('click', DeploymentMessage.ClickedRollback({ id: target.id }))
                      .children(
                        `Roll ${ahead ? 'forward' : 'back'}`,
                        current && !ahead ? '' : ` to ${deploymentName(target)}`,
                      ),
            ],
            likely: LIKELY,
          }),
          d.error === undefined
            ? null
            : Flash(h, { tone: 'bad', title: 'The deployment failed', children: [sentence(d.error)] }),
          AsyncResult.isSuccess(result)
            ? columns(
                h,
                room,
                false,
                [
                  Changed(h, { app, here, deployment: d, impact })?.style(
                    deploymentPart(app, id, CHANGED, awaited(impactRead)),
                  ) ?? null,
                  d.changes === undefined || d.changes.length === 0
                    ? null
                    : Section(h, {
                        title: 'Config',
                        note: h.span.class('mono').children('plat.config.ts'),
                        children: [Diff(h, { lines: changeLines(d.changes) })],
                      }),
                  wentLive(d)
                    ? Impact(h, {
                        key: 'impact',
                        props: { app, stage, deployment: d },
                      })
                    : null,
                  Steps(h, d, utc),
                  d.manifest === undefined ? null : manifest(h, d.manifest, model.manifest),
                ],
                factsAside,
              )
            : reading(h, room, factsAside),
          // Drawn closed too, only its button or ⌘K opens it: after a rollback the live one has changed, and
          // its question fades out all the same.
          asked === undefined
            ? null
            : RollbackDialog(h, {
                key: `rollback:${asked.id}`,
                props: {
                  app,
                  stage,
                  deployment: asked,
                  open: asking || model.rollback?.open === true,
                  returnTo: h.id('rollback'),
                },
                onEmit: { Closed: () => DeploymentMessage.ClosedRollback({ id: asked.id }) },
              }),
        ],
      });
    },
  })
  .pipe(Component.provide([DeploymentCommandsLive, ObserveLive]));

/** No such deployment in the app: another app's isn't shown here either. */
const isMissing = (
  route: typeof DeploymentRoute.Type,
  result: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>,
): boolean =>
  AsyncResult.isSuccess(result)
    ? result.value.app !== route.params.app
    : failureOf(result)?.kind === 'not_found';

/** The rollback, or the roll forward, that made it live again, or that replaced it: its latest. */
const movedOf = (
  d: DeploymentRecord,
  live: string | undefined,
  siblings: ReadonlyArray<DeploymentRecord> | undefined,
) => {
  if (live === d.id) {
    const last = switchesOf(d).at(-1);
    return (
      last && { ...last, word: last.forward ? 'Rolled forward' : 'Rolled back', to: false, other: last.from }
    );
  }
  // One served again since was replaced by a deployment.
  const since = switchesOf(d).at(-1)?.at ?? '';
  const [left] = (siblings ?? [])
    .flatMap((to) =>
      switchesOf(to).flatMap((each) => (each.from === d.id && each.at > since ? [{ ...each, to }] : [])),
    )
    .toSorted((a, b) => b.at.localeCompare(a.at));
  return (
    left && { ...left, word: left.forward ? 'Rolled forward' : 'Rolled back', to: true, other: left.to.id }
  );
};

/** What it runs on, and where it stands among its stage's. */
const aside = (
  h: Html.H<Msg>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly d: DeploymentRecord;
    readonly room: Room;
    readonly before: DeploymentRecord | undefined;
    /** The app's stages, or the deployments beside it, are still read. */
    readonly placing: boolean;
    readonly live: string | undefined;
    /** Serving it again would be rolling forward. */
    readonly ahead: boolean;
    /** Its stage's, which say when it was rolled back from. */
    readonly siblings: ReadonlyArray<DeploymentRecord> | undefined;
    readonly repo: string | undefined;
    readonly protected: boolean;
    readonly gone: boolean;
    readonly utc: boolean;
  },
) => {
  const { app, here, d, room, before, live, siblings, repo, utc } = options;
  const moment = momentFormat(utc);
  const host = d.url?.replace(/^https?:\/\//, '');
  const moved = movedOf(d, live, siblings);
  return h.aside
    .class('item-aside')
    .attr('aria-label', 'Facts')
    .children(
      KeyValues(
        h,
        [
          [
            'Files',
            repo === undefined || before?.commit === undefined || d.commit === undefined
              ? options.placing && d.commit !== undefined
                ? undefined
                : null
              : before.commit === d.commit
                ? 'None since the one before'
                : ExternalLink(
                    h,
                    `https://github.com/${repo}/compare/${before.commit}...${d.commit}`,
                    `${before.commit.slice(0, 7)}…${d.commit.slice(0, 7)}`,
                  ),
          ],
          [
            'Before it',
            before === undefined
              ? options.placing
                ? undefined
                : null
              : h.span.class('dep-before').children(
                  h.a
                    .class('link mono')
                    .attr('href', deploymentHref(app, here, before.id))
                    .children(deploymentName(before)),
                  h.a
                    .class('link')
                    .attr('href', compareHref(app, here, before.id, d.id))
                    .children('Compare'),
                ),
          ],
          [
            'Domain',
            host === undefined
              ? null
              : h.span.class('dep-domain').children(
                  options.gone ? h.span.class('truncate').children(host) : ExternalLink(h, d.url!, host),
                  options.protected
                    ? h.span
                        .class('t-secondary')
                        .attr('title', 'Protected: visitors sign in with an access token')
                        .children(Icon(h, 'lock', 's'), h.span.class('sr-only').children('Protected'))
                    : null,
                ),
          ],
          [
            'Compute',
            d.compute === undefined ? null : Term(h, { key: 'compute', props: { term: d.compute } }),
          ],
          ['SDK', d.sdk === undefined ? 'Before 0.4.0' : h.span.class('mono').children(d.sdk)],
          [
            inProgress.has(d.status) || d.status === 'failed' ? 'Started' : 'Deployed',
            h.time
              .attrs({ datetime: d.createdAt })
              .children(
                `${moment(d.createdAt)}${tookOf(d) === undefined ? '' : `, ${d.status === 'failed' ? 'failed after' : 'in'} ${tookOf(d)}`}`,
              ),
          ],
          ...(moved === undefined
            ? []
            : [
                [
                  moved.word,
                  h.span.class('dep-moved').children(
                    h.time
                      .attrs({ datetime: moved.at })
                      .children(`${moment(moved.at)}${moved.by === undefined ? '' : ` by ${moved.by}`}`),
                    h.span.children(
                      `${moved.to ? 'to' : 'from'} `,
                      h.a
                        .class('link mono')
                        .attr('href', deploymentHref(app, here, moved.other))
                        .children(shortId(moved.other)),
                    ),
                  ),
                ] as const,
              ]),
        ],
        { stacked: true, held: { key: room.key, like: room.like } },
      ),
      d.computeSwitchOf === undefined
        ? null
        : h.p.class('dep-aside-note').children(
            'A switch by the platform: it runs the build of ',
            h.a
              .class('link mono')
              .attr('href', deploymentHref(app, here, d.computeSwitchOf))
              .children(shortId(d.computeSwitchOf)),
            ' again.',
          ),
      live === undefined || live === d.id || !wentLive(d) || options.gone
        ? null
        : h.p.class('dep-aside-note').children(
            h.a
              .class('link mono')
              .attr('href', deploymentHref(app, here, live))
              .children(shortId(live)),
            ` is current on ${d.stage}. Rolling ${options.ahead ? 'forward' : 'back'} serves `,
            h.span.class('mono').children(deploymentName(d)),
            ` again, built ${agoFormat(utc)(d.createdAt)}.`,
          ),
    );
};

/** What the platform provisioned, folded: it's long, and the config says most of it. */
const manifest = (h: Html.H<Msg>, value: NonNullable<DeploymentRecord['manifest']>, open: boolean) =>
  h.section
    .class('section')
    .attr('aria-label', 'Manifest')
    .children(
      h.header.class('section-head').children(
        h.h2.class('section-title').children(
          h.button
            .class('fold')
            .attrs({ type: 'button', 'aria-expanded': open ? 'true' : 'false' })
            .on('click', DeploymentMessage.ToggledManifest())
            .children(Icon(h, 'chevron-right', 's'), 'Manifest'),
        ),
        h.span.class('section-note').children(fmtBytes(new Blob([JSON.stringify(value)]).size)),
        HelpTip(h, {
          key: 'manifest-help',
          props: {
            label: 'About the manifest',
            text: 'What the platform provisioned from plat.config.ts.',
          },
        }),
      ),
      open ? h.div.class('dep-manifest').children(Json(h, value, { label: 'Manifest' })) : null,
    );

/** Visit, Logs, Compare with prod and Roll back, the first time one is opened. */
const LIKELY: ReadonlyArray<string | null> = ['Visit', 'Logs', 'Compare with prod', 'Roll back'];

type Room = ReturnType<typeof deploymentRoom>;

/** Its story and the facts beside it. */
const columns = <C extends View.Children<Msg>, A extends View.Input<Msg, unknown>>(
  h: Html.H<Msg>,
  room: Room,
  busy: boolean,
  story: C,
  facts: A,
) =>
  h.div
    .key('deployment')
    .class('item-cols')
    .attrs({ 'data-after': '', 'aria-busy': busy ? 'true' : undefined })
    .children(
      h.div
        .class('item-body')
        .onMount(HoldsSections({ key: room.key, like: room.like, reading: busy }))
        .children(story),
      facts,
    );

/** The same while it's read: the sections it had, or a deployment usually has. */
const reading = <A extends View.Input<Msg, unknown>>(h: Html.H<Msg>, room: Room, facts: A) =>
  columns(
    h,
    room,
    true,
    SectionFrames(h, room),
    facts === undefined
      ? h.aside.class('item-aside').children(
          KeyValues(
            h,
            ['Files', 'Before it', 'Domain', 'Compute', 'SDK', 'Deployed'].map(
              (label) => [label, undefined] as const,
            ),
            { stacked: true, held: { key: room.key, like: room.like } },
          ),
        )
      : facts,
  );
