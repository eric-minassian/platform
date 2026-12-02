/**
 * One deployment in full: what it ran and where it came from, its event log
 * (followed every two seconds while it runs, the newest line kept in view) and
 * the manifest it deployed, with its logs, a visit and a rollback to it when
 * it isn't live. The deployment's page shows it, and so does the split panel
 * under the Deployments list.
 */
import type { DeploymentRecord, ResolvedManifest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, shortId } from '#domain/format';
import { isProtected } from '#domain/status';
import { timeFormat } from '#domain/time';
import { Here, logsHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, ExternalLink, Flash, KeyValues, Panel, Skeleton } from '../../ui/parts.ts';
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

export const DeploymentDetail = Html.component({
  name: 'DeploymentDetail',
  props: Schema.Struct({
    app: AppName,
    id: Schema.String,
    /** What links keep: the window and the stage. */
    here: Here,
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
    if (AsyncResult.isInitial(result)) {
      return h.div
        .class('grid gap-4')
        .attr('aria-busy', 'true')
        .children(Skeleton(h, 'h-8 w-72'), Skeleton(h, 'h-40 w-full'), Skeleton(h, 'h-56 w-full'));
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
    const live = summary?.stages.find((s) => s.stage === d.stage)?.currentDeployment;
    const stage = Option.getOrUndefined(stageNameOf(d.stage));
    const canRollBack = d.id !== live && d.status === 'succeeded' && stage !== undefined;
    return h.div.class('grid content-start gap-4').children(
      h.div.class('flex flex-wrap items-center gap-2').children(
        h.a
          .class('btn')
          .attr('href', logsHref(app, { ...here, stage: stage ?? here.stage }, { f: { revs: [d.id] } }))
          .children(Icon(h, 'script'), 'View logs'),
        canRollBack
          ? Button(h, { icon: 'undo' })
              .on('click', DetailMessage.ClickedRollback())
              .children(`Roll ${d.stage} back to this`)
          : null,
        d.url === undefined
          ? null
          : h.a
              .class('btn')
              .attrs({ href: d.url, target: '_blank', rel: 'noreferrer', 'aria-label': 'Visit' })
              .children('Visit', Icon(h, 'external')),
      ),
      d.error === undefined
        ? null
        : Flash(h, { tone: 'bad', title: 'The deployment failed', children: [d.error] }),
      Panel(h, {
        label: 'Details',
        children: [
          KeyValues(h, [
            ['Status', DeploymentState(h, d, { buildTime: false })],
            ['Stage', h.span.class('mono').children(d.stage)],
            [
              'Created',
              h.span.children(
                h.span.class('block tabular').children(fmtDateTime(d.createdAt)),
                h.span.class('t-small t-secondary block truncate').children(`by ${actorLabel(d.actor)}`),
              ),
            ],
            ['Build time', tookOf(d) ?? (inProgress.has(d.status) ? 'still running' : '—')],
            ['Source', DeploymentSource(h, d, { repo: summary?.app.repo })],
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
            ['SDK', d.sdk === undefined ? 'before 0.4.0' : h.span.class('mono').children(d.sdk)],
            [
              'URL',
              d.url === undefined
                ? null
                : h.span
                    .class('flex min-w-0 items-center gap-1.5')
                    .children(
                      ExternalLink(h, d.url, d.url.replace(/^https?:\/\//, '')),
                      isProtected(summary?.app, d.stage)
                        ? h.span
                            .attr('title', 'Protected')
                            .children(
                              Icon(h, 'lock-private', 's'),
                              h.span.class('sr-only').children('Protected'),
                            )
                        : null,
                    ),
            ],
          ]),
        ],
      }),
      eventLog(h, d, h.reads.prefs.utc),
      d.manifest === undefined ? null : manifestPanel(h, d.manifest),
      canRollBack && stage !== undefined
        ? RollbackDialog(h, {
            key: `rollback:${d.id}`,
            props: { app, stage, deployment: d, open: model.confirming },
            onEmit: { Closed: () => DetailMessage.ClosedRollback() },
          })
        : null,
    );
  },
});

const LEVEL_CLASS = { info: '', warn: 'deploy-log-warn', error: 'deploy-log-error' } as const;

const eventLog = <M>(h: Html.H<M>, d: DeploymentRecord, utc: boolean) => {
  const at = timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const running = inProgress.has(d.status);
  const lines = d.events.length;
  return Panel(h, {
    title: 'Event log',
    description: running ? 'Following while it runs' : `${lines} events`,
    flush: true,
    children: [
      h.div
        .class('deploy-log')
        .attrs({ role: 'log', 'aria-label': 'Event log', tabindex: '0' })
        .onMount(FollowEnd({ lines, running }))
        .children(
          lines === 0
            ? h.span.class('t-secondary').children(running ? 'Waiting for the first step…' : 'No events.')
            : d.events.map((e, i) =>
                h.div
                  .key(`${e.ts}:${i}`)
                  .class('deploy-log-line')
                  .children(
                    h.span.class('deploy-log-time').children(at(e.ts)),
                    h.span
                      .class(LEVEL_CLASS[e.level])
                      .children(
                        e.msg,
                        e.resource === undefined
                          ? null
                          : h.span.class('t-secondary').children(` · ${e.resource}`),
                      ),
                  ),
              ),
        ),
    ],
  });
};

/** A part the deployment doesn't have: muted, so what it does have stands out. */
const off = <M>(h: Html.H<M>, text = 'Off') => h.span.class('t-secondary').children(text);

const names = <M>(h: Html.H<M>, list: ReadonlyArray<string>) =>
  list.length === 0 ? off(h, 'None') : h.span.class('mono').children(list.join(', '));

const manifestPanel = <M>(h: Html.H<M>, m: ResolvedManifest) => {
  const crons = Object.entries(m.crons);
  return Panel(h, {
    title: 'Manifest',
    description: 'What this deployment declared',
    children: [
      KeyValues(h, [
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
      ]),
    ],
  });
};
