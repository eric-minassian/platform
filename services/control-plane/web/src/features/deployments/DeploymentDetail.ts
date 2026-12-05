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
import { Command, Mount, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtDateTime, relTime, shortId } from '#domain/format';
import { isProtected } from '#domain/status';
import { timeFormat } from '#domain/time';
import { Here, logsHref, pageHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, EmptyState, ExternalLink, Flash, Panel, Skeleton, SkeletonText } from '../../ui/parts.ts';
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

/**
 * What a finished deployment's log showed, by its id (it won't change): how many events, and the
 * lines its card had room for, so its next load holds them in their words and nothing under moves.
 */
const LogShown = Schema.Struct({
  events: Schema.Finite,
  lines: Schema.Array(Schema.Struct({ msg: Schema.String, resource: Schema.optional(Schema.String) })),
});
type LogShown = typeof LogShown.Type;

const logMemory = stageMemory('deployment-log', LogShown);

/** The most lines remembered: the log scrolls past about as many (`.deploy-log`'s max-height). */
const LOG_LINES_KEPT = 16;

const RememberLog = Command.make(
  'RememberDeploymentLog',
  { args: { id: Schema.String, log: LogShown } },
  ({ id, log }) => logMemory.write(id, log),
);

const logShownOf = (d: DeploymentRecord): LogShown => ({
  events: d.events.length,
  lines: d.events
    .slice(0, LOG_LINES_KEPT)
    .map((e) => (e.resource === undefined ? { msg: e.msg } : { msg: e.msg, resource: e.resource })),
});

const DetailMessage = UiSchema.TaggedEnum({
  ClickedRollback: {},
  ClosedRollback: {},
  ReadRemembered: { log: Schema.NullOr(LogShown) },
  /** The deployment answered: a finished one's log is remembered. */
  ChangedDeployment: {},
});

/**
 * No such deployment: retrying won't find one, so it says so with the way to the list. The platform
 * keeps every deployment, so it's a wrong id, or another app's. The inspector sits beside the list.
 */
const missing = <M>(
  h: Html.H<M>,
  {
    app,
    id,
    here,
    layout,
  }: { readonly app: AppName; readonly id: string; readonly here: Here; readonly layout: 'panel' | 'page' },
) => {
  const empty = EmptyState(h, {
    icon: 'layers',
    title: `No deployment ${shortId(id)} in ${app}`,
    children: [
      'The id may be mistyped, or belong to another app. ',
      layout === 'panel'
        ? null
        : h.a
            .class('link')
            .attr('href', pageHref(app, 'Deployments', here))
            .children('All deployments'),
    ],
  });
  return layout === 'panel' ? empty : Panel(h, { label: `Deployment ${shortId(id)}`, children: [empty] });
};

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
  model: Schema.Struct({
    confirming: Schema.Boolean,
    /** The log this browser last saw of the deployment, by its id; null before it's read, or on a first visit. */
    log: Schema.NullOr(Schema.Struct({ id: Schema.String, shown: LogShown })),
  }),
  message: DetailMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    deployment: {
      query: GetDeployment,
      args: ({ props }) => ({ id: props.id }),
      onChange: () => DetailMessage.ChangedDeployment(),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
  },
  restore: () => ({ confirming: false, log: null }),
}).make({
  init: () => ({ confirming: false, log: null }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', props.id, (id) =>
      Stream.fromEffect(Effect.sync(() => DetailMessage.ReadRemembered({ log: logMemory.read(id) }))),
    ),
  ],
  update: {
    ClickedRollback: ($) => $.evolve({ confirming: true }),
    ClosedRollback: ($) => $.evolve({ confirming: false }),
    ReadRemembered: ($, { log }) =>
      log === null || $.model.log?.id === $.props.id
        ? $.model
        : $.evolve({ log: { id: $.props.id, shown: log } }),
    ChangedDeployment: ($) => {
      const result = $.queries.deployment;
      if (!AsyncResult.isSuccess(result) || inProgress.has(result.value.status)) return $.model;
      const shown = logShownOf(result.value);
      const was = $.model.log;
      return was !== null && was.id === result.value.id && JSON.stringify(was.shown) === JSON.stringify(shown)
        ? $.model
        : $.evolve({ log: { id: result.value.id, shown } }).run(
            RememberLog.make({ id: result.value.id, log: shown }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
    const result = h.queries.deployment;
    const panel = h.props.layout === 'panel';
    // The app's summary says whether this is the stage's live deployment, so whether it can be
    // rolled back to: the detail waits for it too, rather than offering Roll back and taking it away.
    if (
      AsyncResult.isInitial(result) ||
      (AsyncResult.isSuccess(result) && AsyncResult.isInitial(h.queries.summary))
    ) {
      return panel
        ? h.div
            .class('grid gap-4')
            .attr('aria-busy', 'true')
            .children(
              Skeleton(h, 'h-5 w-64 max-w-full'),
              Skeleton(h, 'h-8 w-72 max-w-full'),
              Skeleton(h, 'h-56 w-full'),
              Skeleton(h, 'h-56 w-full'),
            )
        : pageLoading(h, model.log?.id === h.props.id ? model.log.shown : null);
    }
    const failure = AsyncResult.isSuccess(result) ? undefined : failureOf(result);
    // Ids are the platform's, not the app's: another app's deployment isn't one of this app's.
    if (
      failure?.kind === 'not_found' ||
      (AsyncResult.isSuccess(result) && result.value.app !== h.props.app)
    ) {
      return missing(h, h.props);
    }
    if (!AsyncResult.isSuccess(result)) {
      const error = ErrorState(h, {
        key: 'error',
        props: {
          title: "Couldn't load the deployment",
          waiting: result.waiting,
          ...(failure === undefined ? {} : { failure: failure }),
        },
      });
      // On the page it sits in a card, as not finding it does.
      return panel ? error : Panel(h, { label: `Deployment ${shortId(h.props.id)}`, children: [error] });
    }
    const d = result.value;
    const { app, here } = h.props;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const record = summary?.stages.find((s) => s.stage === d.stage);
    const live = record?.currentDeployment;
    const stage = Option.getOrUndefined(stageNameOf(d.stage));
    const canRollBack =
      record !== undefined &&
      d.id !== live &&
      d.status === 'succeeded' &&
      stage !== undefined &&
      record.status !== 'destroyed';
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
    // Drawn closed too, only its button opens it: after a rollback this deployment is the live one,
    // which can't be rolled back to, and its question fades out all the same.
    const dialog =
      stage !== undefined && record !== undefined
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
          description: inProgress.has(d.status) ? 'Following while it runs' : eventsWords(d.events.length),
          flush: true,
          children: [log],
        }),
      ),
      dialog,
    );
  },
});

/**
 * The page while the deployment is read, in the loaded page's frame: its buttons, then the details
 * and manifest under their names beside the event log, each value a shimmer in the shape of words
 * like it, so each row is the height it will be and nothing below moves when they land.
 */
const pageLoading = <M>(h: Html.H<M>, log: LogShown | null) => {
  const rows = (pairs: ReadonlyArray<readonly [label: string, like: string]>) =>
    h.dl.class('detail-rows').children(
      pairs.map(([label, like]) =>
        // Keyed apart from the loaded rows, which replace them rather than take over their words.
        h.div.key(`loading:${label}`).children(h.dt(label), h.dd.children(SkeletonText(h, like))),
      ),
    );
  return h.div
    .class('grid content-start gap-4')
    .attr('aria-busy', 'true')
    .children(
      // View logs and Visit.
      h.div
        .class('flex flex-wrap items-center gap-2')
        .children(Skeleton(h, 'h-(--control-height) w-28'), Skeleton(h, 'h-(--control-height) w-20')),
      h.div.class('deploy-detail').children(
        h.div.class('grid content-start gap-4').children(
          Panel(h, {
            title: 'Details',
            children: [
              rows([
                ['Status', 'Succeeded built in 1m 12s'],
                ['Stage', 'prod · Production'],
                ['Source', 'main 0a1b2c3'],
                ['Created', '3 hours ago by someone'],
                ['Build', '1m 12s'],
                ['Compute', 'Lambda'],
                ['Domain', 'app.example.dev'],
                ['SDK', '0.10.0'],
              ]),
            ],
          }),
          Panel(h, {
            title: 'Manifest',
            description: 'What this deployment declared',
            children: [
              rows([
                ['Web', 'server src/server.ts · static dist (SPA) · compute auto · 512 MB · 30s timeout'],
                ['Sign-in', 'Required'],
                ['Database', 'On'],
                ['Queues', 'refresh'],
                ['Events', 'None'],
                ['Crons', 'nightly 0 7 * * *'],
                ['Storage', 'uploads'],
                ['Secrets', 'API_TOKEN, SIGNING_KEY'],
                ['Realtime', 'Off'],
                ['Email', 'Off'],
              ]),
            ],
          }),
        ),
        // Its lines as this browser last saw them, else a deployment's usual steps.
        Panel(h, {
          title: 'Event log',
          description: log === null ? null : eventsWords(log.events),
          flush: true,
          children: [
            h.div.class('deploy-log').children(
              log?.events === 0
                ? h.p.class('t-secondary').children(SkeletonText(h, 'No events.'))
                : (log?.lines ?? STEPS_LIKE).map((line, i) =>
                    h.div
                      .key(String(i))
                      .class('deploy-log-line')
                      .children(
                        h.span.class('deploy-log-time').children(SkeletonText(h, '00:00:00')),
                        h.span.class('deploy-log-mark').attr('aria-hidden', 'true'),
                        h.span
                          .class('deploy-log-text')
                          .children(
                            h.span.children(SkeletonText(h, line.msg)),
                            line.resource === undefined
                              ? null
                              : h.span.class('deploy-log-resource').children(SkeletonText(h, line.resource)),
                          ),
                      ),
                  ),
            ),
          ],
        }),
      ),
    );
};

/** A deployment's usual steps, whose words hold the log's lines on a first visit. */
const STEPS_LIKE: LogShown['lines'] = [
  'Build started',
  'Installing dependencies',
  'Bundled the server and static files',
  'Uploaded the build',
  'Updating the stage',
  'Routing traffic to the new version',
  'Deployment succeeded',
].map((msg) => ({ msg }));

const eventsWords = (n: number) => (n === 1 ? '1 event' : `${n} events`);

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
