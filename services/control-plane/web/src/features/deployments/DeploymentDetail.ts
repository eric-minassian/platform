/**
 * One deployment in full: what it ran and where it came from, its event log
 * (followed every two seconds while it runs, the newest line kept in view) and
 * the manifest it deployed, with its logs, a visit and a rollback to it when
 * it isn't live. The deployment's page shows it, and so does the inspector
 * beside the Deployments list.
 */
import type { DeploymentRecord, ResolvedManifest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime, shortId } from '#domain/format';
import { isProtected } from '#domain/status';
import { timeFormat } from '#domain/time';
import { Here, logsHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, ExternalLink, Flash, Panel, Skeleton } from '../../ui/parts.ts';
import { actorLabel, COMPUTE_LABEL, DeploymentSource, DeploymentState, inProgress, tookOf } from './parts.ts';
import { RollbackDialog } from './RollbackDialog.ts';

/** Keeps the log's newest line in view while it grows, as long as the deployment runs. */
const FollowEnd = Mount.make(
  'FollowEnd',
  { args: { lines: Schema.Finite, running: Schema.Boolean } },
  (log: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const follow = (args: { readonly running: boolean }) => {
        if (args.running) log.scrollTop = log.scrollHeight;
      };
      follow(initial);
      yield* Stream.runForEach(changes, (args) => Effect.sync(() => follow(args)));
      return yield* Effect.never;
    }),
);

/** A record's stage as the API's name for it (always one: the API wrote it). */
const stageNameOf = Schema.decodeOption(StageName);

const DetailMessage = UiSchema.TaggedEnum({ ClickedRollback: {}, ClosedRollback: {} });

/** Pairs of a name and its value, a pair to a line: the inspector's and the page's details. */
const Rows = <M>(h: Html.H<M>, pairs: ReadonlyArray<readonly [label: string, value: View.Input<M>]>) =>
  h.dl
    .class('detail-rows')
    .children(
      pairs
        .filter(([, value]) => value !== null && value !== undefined && value !== false)
        .map(([label, value]) => h.div.key(label).children(h.dt(label), h.dd.children(value))),
    );

export const DeploymentDetail = Html.component({
  name: 'DeploymentDetail',
  props: Schema.Struct({
    app: AppName,
    id: Schema.String,
    /** What links keep: the window and the stage. */
    here: Here,
    /**
     * `panel`: in the inspector beside a list, everything in one column under its message. `page`:
     * on its own page, whose header has the message; the details and manifest beside the log.
     */
    layout: Schema.Literals(['panel', 'page']),
  }),
  model: Schema.Struct({ confirming: Schema.Boolean }),
  message: DetailMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    deployment: { query: GetDeployment, args: ({ props }) => ({ id: props.id }) },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
  },
  restore: () => ({ confirming: false }),
}).make({
  init: () => ({ confirming: false }),
  update: ($, message) => $.evolve({ confirming: message._tag === 'ClickedRollback' }),
  view: (h, model) => {
    const result = h.queries.deployment;
    const panel = h.props.layout === 'panel';
    if (AsyncResult.isInitial(result)) {
      return h.div
        .class(panel ? 'grid gap-4' : 'deploy-detail')
        .attr('aria-busy', 'true')
        .children(
          panel ? Skeleton(h, 'h-5 w-64 max-w-full') : null,
          Skeleton(h, 'h-8 w-72 max-w-full'),
          Skeleton(h, 'h-56 w-full'),
          Skeleton(h, 'h-56 w-full'),
        );
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return h.p
        .class('t-secondary')
        .attr('role', 'alert')
        .children(failure === undefined ? "The deployment couldn't be read." : failureMessage(failure));
    }
    const d = result.value;
    const { app, here } = h.props;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const record = summary?.stages.find((s) => s.stage === d.stage);
    const live = record?.currentDeployment;
    const stage = Option.getOrUndefined(stageNameOf(d.stage));
    const canRollBack =
      d.id !== live && d.status === 'succeeded' && stage !== undefined && record?.status !== 'destroyed';
    const actions = h.div.class('flex flex-wrap items-center gap-2').children(
      h.a
        .class('btn')
        .attrs({
          href: logsHref(app, { ...here, stage: stage ?? here.stage }, { f: { revs: [d.id] } }),
          'data-size': panel ? 's' : undefined,
        })
        .children(Icon(h, 'script'), 'View logs'),
      canRollBack
        ? Button(h, { icon: 'undo', size: panel ? 's' : undefined })
            .on('click', DetailMessage.ClickedRollback())
            .children(`Roll ${d.stage} back to this`)
        : null,
      d.url === undefined || record?.status === 'destroyed'
        ? null
        : h.a
            .class('btn')
            .attrs({
              href: d.url,
              target: '_blank',
              rel: 'noreferrer',
              'aria-label': 'Visit',
              'data-size': panel ? 's' : undefined,
            })
            .children('Visit', Icon(h, 'external')),
    );
    const details = Rows(h, [
      ['Status', DeploymentState(h, d)],
      [
        'Stage',
        h.span.children(
          h.span.class('mono').children(d.stage),
          h.span
            .class('t-secondary')
            .children(record?.preview ? ' · Preview' : d.stage === 'prod' ? ' · Production' : ''),
        ),
      ],
      ['Source', DeploymentSource(h, d, { repo: summary?.app.repo, message: false })],
      [
        'Created',
        h.span.children(
          h.span.class('tabular').attr('title', fmtDateTime(d.createdAt)).children(relTime(d.createdAt)),
          h.span.class('t-secondary').children(` by ${actorLabel(d.actor)}`),
        ),
      ],
      ['Build', tookOf(d) ?? (inProgress.has(d.status) ? 'still running' : '—')],
      [
        'Compute',
        h.span.children(
          d.compute === undefined ? '—' : COMPUTE_LABEL[d.compute],
          d.computeSwitchOf === undefined
            ? null
            : h.span
                .class('t-small t-secondary block')
                .children(
                  'A switch by the platform: runs the build of ',
                  h.span.class('mono').children(shortId(d.computeSwitchOf)),
                  ' again.',
                ),
        ),
      ],
      [
        'Domain',
        d.url === undefined
          ? null
          : h.span.class('flex min-w-0 items-center gap-1.5').children(
              record?.status === 'destroyed'
                ? h.span.class('truncate').children(d.url.replace(/^https?:\/\//, ''))
                : ExternalLink(h, d.url, d.url.replace(/^https?:\/\//, '')),
              isProtected(summary?.app, d.stage)
                ? h.span
                    .class('inline-flex t-secondary')
                    .attr('title', 'Protected')
                    .children(Icon(h, 'lock-private', 's'), h.span.class('sr-only').children('Protected'))
                : null,
            ),
      ],
      ['SDK', d.sdk === undefined ? 'before 0.4.0' : h.span.class('mono').children(d.sdk)],
    ]);
    const failed =
      d.error === undefined
        ? null
        : Flash(h, { tone: 'bad', title: 'The deployment failed', children: [d.error] });
    const log = eventLog(h, d, h.reads.prefs.utc);
    const manifest = d.manifest === undefined ? null : manifestSection(h, d.manifest, panel);
    const dialog =
      canRollBack && stage !== undefined
        ? RollbackDialog(h, {
            key: `rollback:${d.id}`,
            props: { app, stage, deployment: d, open: model.confirming },
            onEmit: { Closed: () => DetailMessage.ClosedRollback() },
          })
        : null;
    if (panel) {
      return h.div
        .class('grid content-start gap-5')
        .children(
          h.div
            .class('grid gap-3')
            .children(
              h.p
                .class('t-heading-s break-words')
                .children(d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`),
              actions,
            ),
          failed,
          h.section
            .class('grid gap-1')
            .attr('aria-label', 'Details')
            .children(h.h3.class('detail-heading').children('Details'), details),
          h.section.class('grid gap-1').children(h.h3.class('detail-heading').children('Event log'), log),
          manifest,
          dialog,
        );
    }
    return h.div.class('grid content-start gap-4').children(
      actions,
      failed,
      h.div.class('deploy-detail').children(
        h.div
          .class('grid content-start gap-4')
          .children(Panel(h, { title: 'Details', children: [details] }), manifest),
        Panel(h, {
          title: 'Event log',
          description: inProgress.has(d.status) ? 'Following while it runs' : `${d.events.length} events`,
          flush: true,
          children: [log],
        }),
      ),
      dialog,
    );
  },
});

/** A step's mark on the log's line: done, a warning, or an error. */
const LEVEL_TONE = { info: 'ok', warn: 'warn', error: 'bad' } as const;

/** What the deployment did, step by step, on a line down the time: followed while it runs. */
const eventLog = <M>(h: Html.H<M>, d: DeploymentRecord, utc: boolean) => {
  const at = timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const running = inProgress.has(d.status);
  const lines = d.events.length;
  return h.div
    .class('deploy-log')
    .attrs({
      role: 'log',
      'aria-label': 'Event log',
      tabindex: '0',
      'data-running': running ? '' : undefined,
    })
    .onMount(FollowEnd({ lines, running }))
    .children(
      lines === 0
        ? h.p.class('t-secondary').children(running ? 'Waiting for the first step…' : 'No events.')
        : d.events.map((e, i) =>
            h.div
              .key(`${e.ts}:${i}`)
              .class('deploy-log-line')
              .attr('data-tone', LEVEL_TONE[e.level])
              .children(
                h.span.class('deploy-log-time').children(at(e.ts)),
                h.span.class('deploy-log-mark').attr('aria-hidden', 'true'),
                h.span
                  .class('deploy-log-text')
                  .children(
                    h.span.children(e.msg),
                    e.resource === undefined
                      ? null
                      : h.span.class('deploy-log-resource').children(e.resource),
                  ),
              ),
          ),
    );
};

/** A part the deployment doesn't have: muted, so what it does have stands out. */
const off = <M>(h: Html.H<M>, text = 'Off') => h.span.class('t-secondary').children(text);

const names = <M>(h: Html.H<M>, list: ReadonlyArray<string>) =>
  list.length === 0 ? off(h, 'None') : h.span.class('mono').children(list.join(', '));

const manifestSection = <M>(h: Html.H<M>, m: ResolvedManifest, panel: boolean) => {
  const crons = Object.entries(m.crons);
  const rows = Rows(h, [
    [
      'Web',
      m.web === undefined
        ? off(h, 'None')
        : h.span.children(
            m.web.server === undefined
              ? null
              : h.span.children('server ', h.span.class('mono').children(m.web.server), ' · '),
            m.web.static === undefined
              ? null
              : h.span.children(
                  'static ',
                  h.span.class('mono').children(m.web.static),
                  m.web.spa ? ' (SPA)' : '',
                  ' · ',
                ),
            `compute ${m.web.compute} · ${m.web.memoryMb} MB · ${m.web.timeoutSeconds}s timeout`,
          ),
    ],
    ['Sign-in', m.auth.enabled ? (m.auth.required ? 'Required' : 'Optional') : off(h)],
    ['Database', m.db ? 'On' : off(h)],
    ['Queues', names(h, Object.keys(m.queues))],
    ['Events', names(h, m.events)],
    [
      'Crons',
      crons.length === 0
        ? off(h, 'None')
        : h.span
            .class('grid')
            .children(
              crons.map(([name, c]) =>
                h.span
                  .key(name)
                  .children(
                    h.span.class('mono').children(name),
                    ' ',
                    h.span.class('mono t-secondary').children(c.schedule),
                  ),
              ),
            ),
    ],
    ['Storage', names(h, m.storage)],
    ['Secrets', names(h, m.secrets)],
    [
      'Realtime',
      m.realtime === undefined
        ? off(h)
        : h.span.children(
            names(h, m.realtime.channels),
            ` · ${m.realtime.subscribe === 'signed-in' ? 'signed-in' : 'public'}`,
          ),
    ],
    [
      'Email',
      m.email === undefined ? off(h) : `${m.email.name ?? 'On'} · ${m.email.dailyLimit} recipients a day`,
    ],
  ]);
  return panel
    ? h.section.class('grid gap-1').children(h.h3.class('detail-heading').children('Manifest'), rows)
    : Panel(h, { title: 'Manifest', description: 'What this deployment declared', children: [rows] });
};
