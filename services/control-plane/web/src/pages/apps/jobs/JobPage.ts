/**
 * One job: how it's doing over the window and the line from what starts it to what it calls, over
 * its views: its runs (a cron's schedule), its dead letters, how it's set up, and what was done to
 * it. A message is sent, an event published or a cron run from the head, whatever the view.
 */
import '../../../styles/jobs.css';
import { DEFAULT_ATTEMPTS } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ruleWatching } from '#domain/board';
import { liveOn } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { fmtDateTime, fmtMs, fmtNum, plural, relShort, relTime } from '#domain/format';
import { JOB_KINDS, jobHealth } from '#domain/jobs';
import { nextRun } from '#domain/resources';
import { aheadText } from '#domain/schedule';
import { zoomTo } from '#domain/time';
import { ItemActivity } from '../../../features/activity/ItemActivity.ts';
import { jobConfig } from '../../../features/jobs/Config.ts';
import { DeadLetters, lettersOf } from '../../../features/jobs/DeadLetters.ts';
import { configOf, payloadSchemaOf } from '../../../features/jobs/live.ts';
import { JobPath } from '../../../features/jobs/Path.ts';
import { RunCronNow } from '../../../features/jobs/RunCronNow.ts';
import { NEW_RUN } from '../../../features/jobs/RunPanel.ts';
import { Runs, runsView } from '../../../features/jobs/Runs.ts';
import { Schedule } from '../../../features/jobs/Schedule.ts';
import { type JobTarget, sendWords, whyUnsendable } from '../../../features/jobs/send.ts';
import {
  hereOf,
  issueHref,
  jobHref,
  pageHref,
  pageTitle,
  type SearchOf,
  stageOf,
  timeOf,
} from '../../../links.ts';
import { ListAlertRules } from '../../../queries/alerts.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { JobsLive, ListDeadLetters } from '../../../queries/jobs.ts';
import { ObserveLive } from '../../../queries/observe.ts';
import { ListJobStats, TracesLive } from '../../../queries/traces.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, RunOutcome } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Icon } from '../../../ui/Icon.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page, PageBody } from '../../../ui/Page.ts';
import { Status } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';
import { WhyOff } from '../../../ui/WhyOff.ts';

const JobRoute = AppRoute.subset(['Job']);

/** What its calls are counted over, whatever the page's range. */
const LAST_DAY = { range: '24h', live: 0 } as const;

const JobMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  OpenedItem: { item: Schema.NullOr(Schema.String) },
  FilteredRuns: { q: Schema.String, outcome: Schema.NullOr(RunOutcome) },
});

export const JobPage = Html.component({
  name: 'JobPage',
  props: Schema.Struct({ route: JobRoute }),
  model: Schema.Null,
  message: JobMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    letters: {
      query: ListDeadLetters,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    uses: {
      query: GetUses,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: LAST_DAY,
        node: `${props.route.params.kind}:${props.route.params.name}`,
      }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
})
  .make({
    init: () => null,
    update: {
      ZoomedChart: ($, { from, to }) =>
        $.run(
          Router.patchSearch(JobRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
            Command.asNoop,
          ),
        ),
      OpenedItem: ($, { item }) =>
        $.run(
          Router.patchSearch(
            JobRoute,
            $.props.route,
            { item: item ?? undefined },
            { history: 'replace' },
          ).pipe(Command.asNoop),
        ),
      FilteredRuns: ($, { q, outcome }) =>
        $.run(
          Router.patchSearch(
            JobRoute,
            $.props.route,
            { q: q === '' ? undefined : q, outcome: outcome ?? undefined },
            { history: 'replace' },
          ).pipe(Command.asNoop),
        ),
    },
    head: ({ props }) => [Head.title(pageTitle(props.route.params.name, props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app, kind, name } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const tab = route.search.tab ?? 'runs';
      const item = route.search.item ?? null;
      const { jobs: result, summary, live } = h.queries;
      const cron = kind === 'cron';
      const job = AsyncResult.isSuccess(result)
        ? result.value.jobs.find((each) => each.kind === kind && each.name === name)
        : undefined;
      const letters = lettersOf(h.queries.letters, `${kind}:${name}`);
      const manifest = AsyncResult.isSuccess(live) ? live.value.manifest : undefined;
      const config = configOf(manifest, kind, name);
      // The config is read once the summary says which deployment is live; a stage without one has none.
      const deployed =
        !AsyncResult.isSuccess(summary) ||
        summary.value.stages.some((s) => s.stage === stage && s.currentDeployment !== undefined);
      const reading =
        deployed &&
        !AsyncResult.isSuccess(live) &&
        !AsyncResult.isFailure(live) &&
        !AsyncResult.isFailure(summary);
      // A handler of a kind the config doesn't name can still have run: it's shown by its runs.
      const known = config !== undefined && kind !== 'invoke';
      if (AsyncResult.isSuccess(result) && !reading && job === undefined && !known && letters.length === 0)
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, JOB_KINDS[kind].label.toLowerCase(), name, `on ${stage}`),
            body: 'Nothing by that name is declared there, and none ran in this range.',
            action: { href: pageHref(app, 'Jobs', here), label: 'All jobs' },
          }),
          // Drawn anew: patched, what stood under the header would jump to the top.
        }).key('missing');
      const target: JobTarget = {
        kind,
        name,
        declared: config !== undefined || manifest === undefined,
        logged: config?.logged ?? true,
        ...(kind === 'invoke'
          ? { attempts: 1 }
          : reading
            ? {}
            : { attempts: config?.maxAttempts ?? DEFAULT_ATTEMPTS[kind] }),
        ...(payloadSchemaOf(manifest, kind, name) === undefined
          ? {}
          : { schema: payloadSchemaOf(manifest, kind, name) }),
      };
      const settled = AsyncResult.isSuccess(result) && (job !== undefined || !reading);
      const link = (search: SearchOf<'Job'>) => jobHref(app, here, kind, name, search);
      const time = timeOf(route);
      const rule = AsyncResult.isSuccess(h.queries.rules)
        ? ruleWatching(runsView(`${kind}:${name}`), h.queries.rules.value)
        : undefined;
      const firingSince =
        rule?.state === 'alarm'
          ? rule.stateSince === undefined
            ? Date.now()
            : Date.parse(rule.stateSince)
          : null;
      const figures = {
        ok: job?.ok ?? 0,
        error: job?.error ?? 0,
        dead: letters.length,
        firing: firingSince !== null,
      };
      const asking = AsyncResult.isInitial(result);
      const counting = AsyncResult.isInitial(h.queries.letters);
      const watching = AsyncResult.isInitial(h.queries.rules);
      // How it stands takes all three: said before the last of them, it could change as that lands.
      const health = settled && !counting && !watching ? jobHealth(figures) : undefined;
      const words = sendWords(kind);
      const trouble = [
        ...(figures.error > 0 ? [`${fmtNum(figures.error)} failed`] : []),
        ...(figures.dead > 0 ? [plural(figures.dead, 'dead letter')] : []),
      ].join(' · ');
      const now = Date.now();
      const ahead =
        config?.schedule === undefined ? undefined : nextRun(config.schedule, config.timezone, now);
      const composing = tab === 'runs' && item === NEW_RUN;
      const off = whyUnsendable(app, stage, target);
      return Page(h, {
        head: [
          ItemHeader(h, {
            title: name,
            noun: JOB_KINDS[kind].label,
            held: `${app}/${stage}/jobs/${kind}/${name}`,
            facts: [
              health === undefined
                ? failureOf(result) === undefined
                  ? undefined
                  : null
                : Status(h, health.tone, health.text),
              JOB_KINDS[kind].label,
              ahead === undefined
                ? cron && reading
                  ? undefined
                  : null
                : h.time
                    .attrs({ datetime: new Date(ahead).toISOString(), title: fmtDateTime(ahead) })
                    .children(`Next ${aheadText(ahead, now)}`),
              asking || counting ? undefined : trouble === '' ? null : trouble,
              asking ? undefined : job === undefined || job.p95 === null ? null : `p95 ${fmtMs(job.p95)}`,
              asking
                ? undefined
                : job?.lastRun === undefined
                  ? null
                  : h.time
                      .attrs({ datetime: job.lastRun, title: fmtDateTime(job.lastRun) })
                      .children(`last run ${relTime(job.lastRun)}`),
              watching
                ? undefined
                : firingSince === null || rule === undefined
                  ? null
                  : h.a
                      .class('job-alert')
                      .attrs({ href: issueHref(app, here, `alert:${rule.id}`), title: rule.name })
                      .children(
                        Icon(h, 'bell', 's'),
                        rule.stateSince === undefined
                          ? 'Alert firing'
                          : `Alert firing for ${relShort(rule.stateSince)}`,
                      ),
            ],
            usual: [56, 36, 80, 0, 56, 96, 0],
            actions: [
              cron
                ? RunCronNow(h, {
                    key: name,
                    props: { app, stage, name, window: windowArgs(time, h.reads.prefs.refreshMs) },
                  })
                : off === undefined
                  ? h.a
                      .class('btn')
                      .attrs({
                        href: composing ? link({}) : link({ item: NEW_RUN }),
                        'data-size': 's',
                        'data-on': composing ? '' : undefined,
                      })
                      .children(h.span.class('inline-flex').children(Icon(h, words.icon)), words.start)
                  : WhyOff(h, {
                      key: 'send-off',
                      props: {
                        label: words.start,
                        icon: words.icon,
                        why: off,
                      },
                    }),
            ],
          }),
          JobPath(h, {
            app,
            here,
            kind,
            name,
            uses: h.queries.uses,
            reading: cron && reading,
            schedule:
              config?.schedule === undefined
                ? undefined
                : { schedule: config.schedule, timezone: config.timezone },
          }),
        ],
        subbar: Subbar(h, {
          label: `${name} views`,
          tabs: [
            {
              label: cron ? 'Schedule' : 'Runs',
              href: link({}),
              current: tab === 'runs',
              count: cron || job === undefined ? undefined : job.ok + job.error,
              reading: !cron && asking,
            },
            // What an invoke handler fails at isn't kept: whoever called it hears.
            ...(kind === 'invoke'
              ? []
              : [
                  {
                    label: 'Dead letters',
                    href: link({ tab: 'dead' }),
                    current: tab === 'dead',
                    count: letters.length,
                    reading: counting,
                    tone: letters.length > 0 ? ('bad' as const) : undefined,
                  },
                ]),
            {
              label: cron || kind === 'invoke' ? 'Config' : 'Schema',
              href: link({ tab: 'config' }),
              current: tab === 'config',
            },
            { label: 'Activity', href: link({ tab: 'activity' }), current: tab === 'activity' },
          ],
        }),
        body:
          tab === 'dead'
            ? DeadLetters(h, {
                key: 'dead',
                props: {
                  app,
                  stage,
                  here,
                  job: `${kind}:${name}`,
                  name,
                  item,
                  ...(target.attempts === undefined ? {} : { attempts: target.attempts }),
                },
                slots: { before: null },
                onEmit: { Opened: ({ item: opened }) => JobMessage.OpenedItem({ item: opened }) },
              })
            : tab === 'activity'
              ? PageBody(h, {
                  children: ItemActivity(h, {
                    key: 'activity',
                    props: {
                      app,
                      stage,
                      here,
                      target: name,
                      empty: cron
                        ? 'Runs started from here, redrives and discards are listed here.'
                        : 'Messages sent from here, redrives and discards are listed here.',
                    },
                  }),
                })
              : tab === 'config'
                ? PageBody(h, { children: jobConfig(h, { app, stage, here, kind, name }, live) })
                : cron && config?.schedule !== undefined
                  ? Schedule(h, {
                      key: 'schedule',
                      props: {
                        app,
                        stage,
                        here,
                        job: target,
                        schedule: config.schedule,
                        ...(config.timezone === undefined ? {} : { timezone: config.timezone }),
                        item,
                      },
                      onEmit: { Opened: ({ item: opened }) => JobMessage.OpenedItem({ item: opened }) },
                    })
                  : cron && reading
                    ? PageBody(h, { children: jobConfig(h, { app, stage, here, kind, name }, live) })
                    : Runs(h, {
                        key: 'runs',
                        props: {
                          app,
                          stage,
                          here,
                          time,
                          job: target,
                          reading,
                          q: route.search.q ?? '',
                          outcome: route.search.outcome ?? null,
                          item,
                          total: job === undefined ? null : job.ok + job.error,
                          firingSince,
                        },
                        onEmit: {
                          Opened: ({ item: opened }) => JobMessage.OpenedItem({ item: opened }),
                          Filtered: ({ q, outcome }) => JobMessage.FilteredRuns({ q, outcome }),
                          Zoomed: ({ from, to }) => JobMessage.ZoomedChart({ from, to }),
                        },
                      }),
      });
    },
  })
  .pipe(Component.provide([JobsLive, ObserveLive, TracesLive, UsesLive]));
