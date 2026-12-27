/**
 * ⌘K: go to any page of the app (with the keys that go there), any app, org,
 * flag, collection, store or job by name, a document or a file by its key, a
 * trace or a browser session by its id, an open issue by its title; or run an
 * action: roll the stage back, compare a preview with prod, copy the page's
 * link, start an alert rule or an org, change the window or the theme. With
 * nothing typed it starts from what's open on the stage. In an app, words
 * that match nothing are searched for in its logs. Matching takes the letters
 * in order, so `lgs` finds Logs.
 */
import {
  type AppSummary,
  type DataCollections,
  type DeploymentRecord,
  JobKind,
  type IssuesResponse,
  type MeResponse,
  type OrgRecord,
  parseNodeId,
  platformNames,
  PROD_STAGE,
  SESSION_ID_PATTERN,
  stageFeatures,
  stageProtected,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Router, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Dialog, ToastProvider } from 'effect/ui/kit';
import { beforeOf, byName, forwardOf, stagesUp } from '#domain/deployments';
import type { ApiFailure } from '#domain/errors';
import { fmtNum, relTime, shortId } from '#domain/format';
import { ISSUE_KINDS, issueTitle } from '#domain/issues';
import { APP_NAV, type NavItem, type NavView, pagesOf } from '#domain/nav';
import { RANGE_PRESETS } from '#domain/time';
import {
  appsHref,
  collectionHref,
  compareHref,
  deploymentHref,
  flagHref,
  type Here,
  hereOf,
  issueHref,
  jobHref,
  logsHref,
  navHref,
  orgHref,
  orgsHref,
  pageHref,
  platformHref,
  rulesHref,
  sessionHref,
  settingsHref,
  stageOf,
  storeHref,
  traceHref,
  trafficHref,
} from '../links.ts';
import { Navigate } from '../navigate.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { ListIssues } from '../queries/changes.ts';
import { DataLive, ListCollections } from '../queries/data.ts';
import { GetDeployment, ListDeployments } from '../queries/deployments.ts';
import { ListOrgs, OrgsLive } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { type AppPageRoute, AppRoute, isAppPage, isTimed, TimedRoute } from '../routes.ts';
import { CopyText } from '../ui/clipboard.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Kbd } from '../ui/parts.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { isUnknownApp, liveArgs } from './stagePages.ts';

const isJobKind = Schema.is(JobKind);
const TRACE_ID = /^[0-9a-f]{16,64}$/i;

interface Entry {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly icon: IconName;
  /** More words it's found by. */
  readonly keywords?: ReadonlyArray<string> | undefined;
  /**
   * Its label is a sentence, which has almost any letters in order: only what's typed whole in it finds it.
   */
  readonly sentence?: boolean | undefined;
  readonly hint?: string | undefined;
  readonly mono?: boolean | undefined;
  /** The keys that do it without the palette. */
  readonly keys?: ReadonlyArray<string> | undefined;
  /**
   * When it's listed: with nothing typed too (`first`), only by a match (the default), or for
   * whatever is typed, first (a pasted id's own entry) or after every match.
   */
  readonly listed?: 'first' | 'id' | 'last' | undefined;
  readonly action:
    | { readonly _tag: 'href'; readonly href: string }
    | { readonly _tag: 'time'; readonly range: string }
    | { readonly _tag: 'scheme'; readonly scheme: 'system' | 'light' | 'dark' }
    | { readonly _tag: 'copy-link' }
    | { readonly _tag: 'help' };
}

/** What an action does rather than where it goes: listed under its own heading. */
const ACTIONS = 'Actions';
const GO_TO = 'Go to';

/**
 * Letters in order, or together alone (`whole`): how close a match is, or none. Earlier and tighter is
 * better.
 */
const score = (query: string, text: string, whole = false): number | undefined => {
  if (query === '') return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return at === 0 ? 0 : 1 + at / 100;
  if (whole) return undefined;
  let i = 0;
  let gaps = 0;
  let last = -1;
  for (const c of q) {
    const found = t.indexOf(c, i);
    if (found < 0) return undefined;
    if (last >= 0 && found > last + 1) gaps++;
    last = found;
    i = found + 1;
  }
  return 10 + gaps;
};

/** What was typed inside a result's words, so why it's listed shows. */
const marked = <M>(h: Html.H<M>, text: string, typed: string) => {
  const at = typed === '' ? -1 : text.toLowerCase().indexOf(typed.toLowerCase());
  return at === -1
    ? text
    : [
        text.slice(0, at),
        h.mark.class('match').children(text.slice(at, at + typed.length)),
        text.slice(at + typed.length),
      ];
};

const CommandPaletteMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  PressedKey: { key: Schema.String },
  HoveredEntry: { index: Schema.Finite },
  ClickedEntry: { id: Schema.String },
  ClickedHelp: {},
  RequestedCloseDialog: {},
  Closed: {},
  CompletedCopyLink: { copied: Schema.Boolean },
});

export const CommandPaletteEvents = UiSchema.TaggedEnum({ RequestedClose: {}, RequestedHelp: {} });

const CommandPaletteDef = Html.component({
  name: 'CommandPalette',
  props: Schema.Struct({
    open: Schema.Boolean,
    /** What was typed before it was here: its query until its own field changes it. */
    typed: Schema.String,
    route: AppRoute,
    phone: Schema.Boolean,
  }),
  model: Schema.Struct({ query: Schema.NullOr(Schema.String), active: Schema.Finite }),
  message: CommandPaletteMessage,
  events: CommandPaletteEvents,
  reads: { prefs: ConsoleKey },
  restore: false,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    apps: { query: ListApps, args: ({ props }) => (props.open ? {} : undefined) },
    orgs: { query: ListOrgs, args: ({ props }) => (props.open ? {} : undefined) },
    // Another app's stages and pages aren't offered as this one's.
    summary: {
      query: GetAppSummary,
      dropPrevious: true,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    live: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props, queries }) => liveArgs(props.route, queries.summary),
    },
    issues: {
      query: ListIssues,
      args: ({ props }) =>
        props.open && isAppPage(props.route)
          ? { app: props.route.params.app, stage: stageOf(props.route), status: 'open' as const }
          : undefined,
    },
    /** Every stage's, once something's typed: a title is found wherever it's open. */
    everywhere: {
      query: ListIssues,
      dropPrevious: true,
      args: ({ props, model }) =>
        props.open && isAppPage(props.route) && (model.query ?? props.typed).trim() !== ''
          ? { app: props.route.params.app, status: 'open' as const }
          : undefined,
    },
    /** The stage's, for what it would roll back to. */
    deployments: {
      query: ListDeployments,
      dropPrevious: true,
      args: ({ props }) =>
        props.open && isAppPage(props.route)
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
    collections: {
      query: ListCollections,
      args: ({ props, queries }) =>
        props.open &&
        isAppPage(props.route) &&
        AsyncResult.isSuccess(queries.live) &&
        queries.live.value.manifest?.db === true
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
  },
});

interface Reads {
  readonly me: AsyncResult.AsyncResult<MeResponse, ApiFailure>;
  readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, ApiFailure>;
  readonly orgs: AsyncResult.AsyncResult<ReadonlyArray<OrgRecord>, ApiFailure>;
  readonly summary: AsyncResult.AsyncResult<AppSummary, ApiFailure>;
  readonly live: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
  readonly issues: AsyncResult.AsyncResult<IssuesResponse, ApiFailure>;
  readonly everywhere: AsyncResult.AsyncResult<IssuesResponse, ApiFailure>;
  readonly deployments: AsyncResult.AsyncResult<ReadonlyArray<DeploymentRecord>, ApiFailure>;
  readonly collections: AsyncResult.AsyncResult<DataCollections, ApiFailure>;
}

const valueOf = <A>(read: AsyncResult.AsyncResult<A, ApiFailure>): A | undefined =>
  AsyncResult.isSuccess(read) ? read.value : undefined;

const href = (to: string): Entry['action'] => ({ _tag: 'href', href: to });

/** How many of the open issues the palette starts with: a glance, and the page has them all. */
const SUGGESTED = 3;

/** The stage's first open issues, or every stage's that what's typed is in. */
const issueEntries = (app: AppName, here: Here, typed: string, reads: Reads): ReadonlyArray<Entry> => {
  const stage = here.stage ?? PROD_STAGE;
  const onStage = valueOf(reads.issues)?.issues ?? [];
  const issues = typed === '' ? onStage.slice(0, SUGGESTED) : (valueOf(reads.everywhere)?.issues ?? onStage);
  return issues.map((issue) => ({
    id: `issue:${issue.stage}:${issue.id}`,
    group: typed === '' ? 'Suggested' : 'Issues',
    label: issueTitle(issue),
    sentence: true,
    hint: [
      ...(issue.stage === stage ? [] : [issue.stage]),
      issue.status === 'firing' ? 'firing' : ISSUE_KINDS[issue.kind].label,
    ].join(' · '),
    icon: ISSUE_KINDS[issue.kind].icon,
    keywords: ['issue'],
    listed: 'first',
    action: href(issueHref(app, { ...here, stage: StageName.make(issue.stage) }, issue.id)),
  }));
};

/** What's done to a deployment: each opens where it's reviewed or read, and changes nothing yet. */
const deploymentEntries = (app: AppName, here: Here, reads: Reads): ReadonlyArray<Entry> => {
  const on = here.stage ?? PROD_STAGE;
  const deployments = valueOf(reads.deployments);
  const stages = stagesUp(valueOf(reads.summary));
  const current = (stage: string) => stages.find((each) => each.stage === stage)?.currentDeployment;
  const live = deployments?.find((each) => each.id === current(on));
  const ahead = live && forwardOf(deployments!, live);
  const target = ahead ?? (live && beforeOf(deployments!, live));
  const prod = current(PROD_STAGE);
  return [
    ...(live === undefined || target === undefined
      ? []
      : [
          {
            id: 'do:rollback',
            group: ACTIONS,
            label: `${ahead === undefined ? `Roll back ${on}` : `Roll ${on} forward`} to ${shortId(target.id)}`,
            hint: relTime(target.createdAt),
            icon: ahead === undefined ? 'rotate-ccw' : 'rotate-cw',
            keywords: ['rollback', 'revert', 'undo'],
            listed: 'first',
            action: href(deploymentHref(app, here, live.id, { ask: 'rollback' })),
          } satisfies Entry,
        ]),
    ...stages.flatMap(({ stage, currentDeployment }): ReadonlyArray<Entry> =>
      stage === PROD_STAGE || currentDeployment === undefined || prod === undefined
        ? []
        : [
            {
              id: `do:compare:${stage}`,
              group: ACTIONS,
              label: `Compare ${stage} with prod`,
              icon: 'git-compare',
              keywords: ['diff', 'deployments'],
              action: href(compareHref(app, here, prod, currentDeployment)),
            },
          ],
    ),
  ];
};

/** The jobs on the stage with messages given up on, each to where they're redriven. */
const letterEntries = (app: AppName, here: Here, reads: Reads): ReadonlyArray<Entry> =>
  (valueOf(reads.issues)?.issues ?? []).flatMap((issue): ReadonlyArray<Entry> => {
    const job = issue.kind === 'dead' ? parseNodeId(issue.where ?? '') : undefined;
    return job === undefined || !isJobKind(job.kind)
      ? []
      : [
          {
            id: `do:redrive:${issue.where}`,
            group: ACTIONS,
            label: `Redrive dead letters on ${job.name}`,
            hint: issue.count === undefined ? undefined : `${fmtNum(issue.count)} waiting`,
            icon: ISSUE_KINDS.dead.icon,
            keywords: ['retry', 'queue', 'failed'],
            action: href(jobHref(app, here, job.kind, job.name, { tab: 'dead' })),
          },
        ];
  });

/** The tabs of a page that are found by name, as pages of their own are. */
const viewHref = (app: AppName, here: Here, item: NavItem, view: NavView): string => {
  if (item.tag === 'Metrics') return rulesHref(app, here);
  if (item.tag === 'Traffic') return trafficHref(app, here, { tab: 'speed' });
  return AppRoute.Events.href({
    params: { app },
    search: {
      ...here.time,
      stage: here.stage === 'prod' ? undefined : here.stage,
      tab: view.tab === 'retention' ? 'retention' : 'funnels',
    },
  });
};

/** An app's pages and what's in them: its stage's collections, stores, jobs and flags by name. */
const appEntries = (page: AppPageRoute, typed: string, reads: Reads): ReadonlyArray<Entry> => {
  const app = page.params.app;
  const here = hereOf(page);
  const stage = stageOf(page);
  const manifest = valueOf(reads.live)?.manifest;
  const features =
    manifest === undefined ? valueOf(reads.summary)?.features?.[stage] : stageFeatures(manifest);
  const shown = features === undefined ? undefined : pagesOf(features);
  const out: Entry[] = [...issueEntries(app, here, typed, reads)];
  if (TRACE_ID.test(typed)) {
    out.push({
      id: `trace:${typed}`,
      group: 'Trace',
      label: typed.toLowerCase(),
      icon: 'chart-gantt',
      mono: true,
      listed: 'id',
      action: href(traceHref(app, here, typed.toLowerCase())),
    });
  }
  if (manifest?.analytics !== undefined && SESSION_ID_PATTERN.test(typed.toLowerCase())) {
    out.push({
      id: `session:${typed}`,
      group: 'Session',
      label: typed.toLowerCase(),
      icon: 'circle-play',
      mono: true,
      listed: 'id',
      action: href(sessionHref(app, here, typed.toLowerCase())),
    });
  }
  for (const section of APP_NAV) {
    for (const item of section.items) {
      if (item.feature !== undefined && shown?.includes(item.tag) !== true) continue;
      // Settings' pages read with it: "General" alone could be anyone's.
      const within = item.tab === undefined ? undefined : section.label;
      out.push({
        id: `page:${item.tag}:${item.tab ?? ''}`,
        group: GO_TO,
        label: item.label,
        hint: within,
        icon: item.icon,
        keywords: [...(within === undefined ? [] : [within]), ...(item.keywords ?? [])],
        keys: item.key === undefined ? undefined : ['G', item.key],
        listed: 'first',
        action: href(navHref(app, here, item)),
      });
      for (const view of item.views ?? []) {
        out.push({
          id: `view:${item.tag}:${view.tab}`,
          group: GO_TO,
          label: view.label,
          hint: item.label,
          icon: item.icon,
          keywords: [item.label, ...(view.keywords ?? [])],
          action: href(viewHref(app, here, item, view)),
        });
      }
    }
  }
  const collections = valueOf(reads.collections)?.collections ?? [];
  const named = (group: string, icon: IconName, name: string, to: string, keywords: string[]) =>
    out.push({ id: `${group}:${name}`, group, label: name, icon, mono: true, keywords, action: href(to) });
  for (const { name } of collections)
    named('Collections', 'database', name, collectionHref(app, here, name), ['collection']);
  if (manifest !== undefined) {
    for (const name of manifest.storage)
      named('Stores', 'hard-drive', name, storeHref(app, here, name), ['store', 'files']);
    for (const name of Object.keys(manifest.queues))
      named('Jobs', 'list-checks', name, jobHref(app, here, 'queue', name), ['queue', 'job']);
    for (const name of manifest.events)
      named('Jobs', 'list-checks', name, jobHref(app, here, 'event', name), ['event', 'job']);
    for (const name of Object.keys(manifest.crons))
      named('Jobs', 'list-checks', name, jobHref(app, here, 'cron', name), ['cron', 'job']);
    for (const name of Object.keys(manifest.flags).toSorted())
      named('Flags', 'flag', name, flagHref(app, here, name), ['flag']);
  }
  // A key names one document or file, which only its page can say is there.
  if (/^\S{3,}$/.test(typed)) {
    for (const { name } of collections) {
      out.push({
        id: `document:${name}`,
        group: 'Documents',
        label: `${name}/${typed}`,
        hint: 'by key',
        icon: 'database',
        mono: true,
        listed: 'last',
        action: href(collectionHref(app, here, name, { item: typed })),
      });
    }
    for (const name of manifest?.storage ?? []) {
      out.push({
        id: `file:${name}`,
        group: 'Files',
        label: `${name}/${typed}`,
        hint: 'by key',
        icon: 'file',
        mono: true,
        listed: 'last',
        action: href(storeHref(app, here, name, { item: typed })),
      });
    }
  }
  out.push({
    id: 'do:search-logs',
    group: 'Logs',
    label: `Search logs for “${typed}”`,
    icon: 'text-search',
    listed: 'last',
    action: href(logsHref(app, here, { view: 'lines', q: typed })),
  });
  return out;
};

/** What's done in the app's settings, by name: each goes to where it's done, and changes nothing yet. */
const settingEntries = (app: AppName, here: Here, summary: AppSummary | undefined): ReadonlyArray<Entry> => {
  const protect = summary?.app.access?.protect;
  // The console signs its own visitors in, so it has no keys to give out.
  const keys =
    app !== platformNames.controlPlaneApp &&
    stagesUp(summary).some((stage) => stageProtected(protect, stage.stage));
  const unset = summary?.issues?.secrets ?? 0;
  const entry = (
    id: string,
    label: string,
    icon: IconName,
    hint: string | undefined,
    keywords: ReadonlyArray<string>,
    to: string,
  ): Entry => ({ id: `do:${id}`, group: ACTIONS, label, icon, hint, keywords, action: href(to) });
  return [
    ...(unset === 0
      ? []
      : [
          entry(
            'set-secret',
            'Set a missing secret',
            'key-round',
            `${unset} missing`,
            ['env', 'settings'],
            settingsHref(app, here, 'secrets'),
          ),
        ]),
    ...(keys
      ? [
          entry(
            'mint',
            'Mint an access token',
            'key-round',
            'for a script that can’t sign in',
            ['cookie', 'preview', 'settings'],
            settingsHref(app, here, 'access', 'mint'),
          ),
          entry(
            'rotate',
            'Rotate access keys',
            'refresh-cw',
            'ends every token and sign-in',
            ['tokens', 'sign out', 'settings'],
            settingsHref(app, here, 'access', 'rotate'),
          ),
        ]
      : []),
    entry(
      'access',
      `Who can open ${app}`,
      'lock',
      'stage protection',
      ['access', 'protect', 'share', 'settings'],
      settingsHref(app, here, 'access'),
    ),
  ];
};

const entriesOf = (
  route: AppRoute,
  query: string,
  reads: Reads,
  scheme: 'system' | 'light' | 'dark',
): ReadonlyArray<Entry> => {
  const here = hereOf(route);
  const typed = query.trim();
  const page = isAppPage(route) && !isUnknownApp(route, reads.summary) ? route : undefined;
  const out: Entry[] = page === undefined ? [] : [...appEntries(page, typed, reads)];
  const outside = page === undefined ? ('first' as const) : undefined;
  const platform = page === undefined ? GO_TO : 'Platform';
  out.push(
    {
      id: 'go:apps',
      group: platform,
      label: page === undefined ? 'Apps' : 'All apps',
      icon: 'layout-grid',
      listed: outside,
      action: href(appsHref(here)),
    },
    {
      id: 'go:orgs',
      group: platform,
      label: 'Orgs',
      icon: 'users',
      keywords: ['members', 'teams'],
      listed: outside,
      action: href(orgsHref(here)),
    },
  );
  if (valueOf(reads.me)?.role === 'admin') {
    out.push({
      id: 'go:platform',
      group: platform,
      label: 'Platform',
      icon: 'shield',
      keywords: ['members', 'cost', 'edge'],
      listed: outside,
      action: href(platformHref(here)),
    });
  }
  const apps = (valueOf(reads.apps) ?? []).toSorted(byName);
  for (const { app } of apps) {
    // Matched by name only: a description matched letter by letter makes noise ("dep" finds atlas).
    out.push({
      id: `app:${app.name}`,
      group: 'Apps',
      label: app.name,
      hint: app.description,
      icon: 'box',
      listed: outside,
      action: href(pageHref(AppName.make(app.name), 'Overview', { time: here.time })),
    });
  }
  for (const org of valueOf(reads.orgs) ?? []) {
    out.push({
      id: `org:${org.name}`,
      group: 'Orgs',
      label: org.name,
      icon: 'users',
      keywords: ['org'],
      action: href(orgHref(here, org.name)),
    });
  }
  if (page !== undefined) {
    out.push(
      ...deploymentEntries(page.params.app, here, reads),
      ...letterEntries(page.params.app, here, reads),
    );
    out.push({
      id: 'do:new-rule',
      group: ACTIONS,
      label: 'New alert rule',
      icon: 'bell',
      keywords: ['create', 'alert', 'alarm', 'threshold'],
      listed: 'first',
      action: href(rulesHref(page.params.app, here, { new: true })),
    });
    out.push(...settingEntries(page.params.app, here, valueOf(reads.summary)));
  }
  out.push(
    {
      id: 'do:new-app',
      group: ACTIONS,
      label: 'New app',
      icon: 'plus',
      keywords: ['create', 'init', 'scaffold', 'register'],
      listed: outside,
      action: href(AppRoute.Apps.href({ search: { ...here.time, new: true } })),
    },
    {
      id: 'do:new-org',
      group: ACTIONS,
      label: 'New org',
      icon: 'plus',
      keywords: ['create', 'team'],
      listed: outside,
      action: href(AppRoute.Orgs.href({ search: { ...here.time, new: true } })),
    },
    {
      id: 'do:copy-link',
      group: ACTIONS,
      label: 'Copy link to this page',
      icon: 'link',
      keywords: ['url', 'share', 'address'],
      listed: 'first',
      action: { _tag: 'copy-link' },
    },
    {
      id: 'do:help',
      group: ACTIONS,
      label: 'Help',
      icon: 'circle-question-mark',
      keywords: ['keyboard', 'shortcuts', 'keys', '?'],
      keys: ['?'],
      listed: 'first',
      action: { _tag: 'help' },
    },
  );
  for (const [value, label, icon] of [
    ['light', 'Light theme', 'sun'],
    ['dark', 'Dark theme', 'moon'],
    ['system', 'System theme', 'monitor'],
  ] as const) {
    out.push({
      id: `scheme:${value}`,
      group: ACTIONS,
      label,
      hint: value === scheme ? 'Current' : undefined,
      icon,
      keywords: ['theme', 'appearance', 'mode', 'colour', 'color'],
      action: { _tag: 'scheme', scheme: value },
    });
  }
  if (isTimed(route)) {
    for (const p of RANGE_PRESETS) {
      out.push({
        id: `time:${p.value}`,
        group: 'Time range',
        label: p.label,
        hint: p.value,
        icon: 'calendar',
        keywords: ['time', p.value],
        action: { _tag: 'time', range: p.value },
      });
    }
  }
  if (typed === '') return out.filter((entry) => entry.listed === 'first');
  return grouped(
    out.flatMap((entry) => {
      const close =
        entry.listed === 'id'
          ? -1
          : entry.listed === 'last'
            ? Number.MAX_SAFE_INTEGER
            : Math.min(
                score(typed, entry.label, entry.sentence) ?? Infinity,
                // A word that isn't shown counts only as typed: by its letters alone, why it's listed
                // couldn't be told.
                ...(entry.keywords ?? [])
                  .filter((word) => word.toLowerCase().includes(typed.toLowerCase()))
                  .map((word) => (score(typed, word) ?? Infinity) + 0.5),
              );
      return close === Infinity ? [] : [{ entry, close }];
    }),
  );
};

/** The closest first, under one heading for each group: the group of the closest match leads. */
const grouped = (
  matches: ReadonlyArray<{ readonly entry: Entry; readonly close: number }>,
): ReadonlyArray<Entry> => {
  // Stable within a score, so what's alike keeps its order.
  const groups = Map.groupBy(
    matches.toSorted((a, b) => a.close - b.close),
    (match) => match.entry.group,
  );
  return [...groups.values()].flatMap((group) => group.map((match) => match.entry));
};

/** An entry's row, to scroll it into view as the arrows reach it. */
const PaletteOption = Html.ref('PaletteOption', 'div');

export const CommandPalette = CommandPaletteDef.make({
  init: () => ({ query: null, active: 0 }),
  update: ($, message) => {
    const query = $.model.query ?? $.props.typed;
    /** Runs an entry: goes there, sets the window, or switches the scheme, and closes. */
    const run = (entry: Entry) => {
      const closed = $.emit(CommandPaletteEvents.RequestedClose());
      switch (entry.action._tag) {
        case 'href':
          return closed.run(Navigate.make({ href: entry.action.href }));
        case 'time': {
          const route = $.props.route;
          return isTimed(route)
            ? closed.run(
                Router.patchSearch(TimedRoute, route, {
                  range: entry.action.range,
                  from: undefined,
                  to: undefined,
                }).pipe(Command.asNoop),
              )
            : closed;
        }
        case 'scheme':
          return closed.send(
            ConsoleKey,
            ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, scheme: entry.action.scheme } }),
          );
        // The address as it is now, filters and window included, written while the key or click
        // still counts as the viewer's (the clipboard asks for that).
        case 'copy-link':
          return closed.run(
            CopyText.make({ text: globalThis.location?.href ?? '' }).pipe(
              Command.map((copied) => CommandPaletteMessage.CompletedCopyLink({ copied })),
            ),
          );
        case 'help':
          return closed.emit(CommandPaletteEvents.RequestedHelp());
        default:
          return absurd<never>(entry.action);
      }
    };
    switch (message._tag) {
      case 'UpdatedQuery':
        return $.evolve({ query: message.query, active: 0 });
      case 'HoveredEntry':
        return $.evolve({ active: message.index });
      case 'PressedKey': {
        const entries = entriesOf($.props.route, query, $.queries, $.reads.prefs.scheme);
        const at = Math.min($.model.active, entries.length - 1);
        const entry = entries[at];
        if (entry === undefined) return $.model;
        if (message.key === 'Enter') return run(entry);
        const active = Math.min(Math.max(at + (message.key === 'ArrowDown' ? 1 : -1), 0), entries.length - 1);
        return $.evolve({ active }).run(
          HtmlCommand.ScrollIntoView.make({
            ref: PaletteOption.at(entries[active]?.id ?? entry.id),
            options: { block: 'nearest' },
          }).pipe(Command.asNoop),
        );
      }
      case 'ClickedEntry': {
        const entry = entriesOf($.props.route, query, $.queries, $.reads.prefs.scheme).find(
          (e) => e.id === message.id,
        );
        return entry === undefined ? $.model : run(entry);
      }
      case 'ClickedHelp':
        return $.emit(CommandPaletteEvents.RequestedClose()).emit(CommandPaletteEvents.RequestedHelp());
      // The query is cleared once the palette has gone: cleared on the way out, the whole list would
      // fill it while it fades.
      case 'RequestedCloseDialog':
        return $.emit(CommandPaletteEvents.RequestedClose());
      case 'Closed':
        return $.set({ query: null, active: 0 });
      case 'CompletedCopyLink':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: message.copied
            ? { id: 'copied-link', title: 'Copied the link to this page', type: 'success' }
            : { id: 'copied-link', title: 'Couldn’t copy to the clipboard', type: 'error' },
        });
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { open, route, phone } = h.props;
    const query = model.query ?? h.props.typed;
    const typed = query.trim();
    const entries = open ? entriesOf(route, query, h.queries, h.reads.prefs.scheme) : [];
    // What's listed can shrink under the arrows as a read answers.
    const active = Math.min(model.active, entries.length - 1);
    const listId = h.id('results');
    const optionId = (i: number) => h.id('result', i);
    return Dialog(h, {
      props: { open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => CommandPaletteMessage.RequestedCloseDialog(),
        Settled: (settled) => (settled.open ? undefined : CommandPaletteMessage.Closed()),
      },
      view: (dialog) =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dlg-backdrop palette-backdrop')),
            dialog.viewport(h.div.class('dlg-viewport palette-viewport')).children(
              dialog.popup(h.div.class('palette')).children(
                dialog.title(h.h2.class('sr-only')).children('Search or run'),
                h.div.class('palette-input').children(
                  Icon(h, 'search'),
                  h.input
                    .attrs({
                      type: 'text',
                      role: 'combobox',
                      'aria-label': 'Search or run',
                      'aria-expanded': 'true',
                      'aria-controls': listId,
                      'aria-activedescendant': active >= 0 ? optionId(active) : undefined,
                      placeholder: phone
                        ? 'Search or run…'
                        : isAppPage(route)
                          ? 'Search pages, documents by key, files, or run an action…'
                          : 'Search apps, orgs and pages, or run an action…',
                      autocomplete: 'off',
                      spellcheck: 'false',
                      enterkeyhint: 'go',
                    })
                    .value(query)
                    .on('input', ({ value }) => CommandPaletteMessage.UpdatedQuery({ query: value }))
                    .on(
                      'keydown',
                      ({ key, composing }) =>
                        !composing && (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter')
                          ? CommandPaletteMessage.PressedKey({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  Kbd(h, 'esc'),
                ),
                h.div
                  .id(listId)
                  .class('palette-list')
                  .attrs({ role: 'listbox', 'aria-label': 'Results' })
                  .children(
                    entries.length === 0
                      ? h.p.class('palette-empty').children(`Nothing matches “${typed}”`)
                      : // Each heading names a group of options, so a screen reader says "Actions" as it enters them.
                        runsOf(entries).map(({ group, start, items }) =>
                          h.div
                            .key(`group:${group}:${start}`)
                            .attrs({ role: 'group', 'aria-labelledby': `${listId}-group-${start}` })
                            .children(
                              h.div.id(`${listId}-group-${start}`).class('menu-label').children(group),
                              items.map((entry, j) =>
                                option(h, entry, typed, {
                                  id: optionId(start + j),
                                  index: start + j,
                                  active: start + j === active,
                                }),
                              ),
                            ),
                        ),
                  ),
                h.div
                  .class('palette-foot')
                  .children(
                    h.span.children(Kbd(h, '↑'), Kbd(h, '↓'), 'to move'),
                    h.span.children(Kbd(h, '↵'), 'to open or run'),
                    h.button
                      .class('palette-help')
                      .attr('type', 'button')
                      .on('click', CommandPaletteMessage.ClickedHelp())
                      .children(Kbd(h, '?'), 'shortcuts'),
                  ),
              ),
            ),
          ),
        ),
    });
  },
}).pipe(Component.provide([DataLive, OrgsLive]));

const option = (
  h: Html.H<typeof CommandPaletteMessage.Type>,
  entry: Entry,
  typed: string,
  at: { readonly id: string; readonly index: number; readonly active: boolean },
) =>
  h.div
    .key(entry.id)
    .ref(PaletteOption.at(entry.id))
    .id(at.id)
    .class('menu-item palette-item')
    .attrs({
      role: 'option',
      'aria-selected': at.active ? 'true' : 'false',
      'data-highlighted': at.active ? '' : undefined,
    })
    .on('pointermove', () =>
      at.active ? undefined : CommandPaletteMessage.HoveredEntry({ index: at.index }),
    )
    .on('click', CommandPaletteMessage.ClickedEntry({ id: entry.id }))
    .children(
      Icon(h, entry.icon),
      h.span.class(entry.mono ? 'mono palette-name' : 'palette-name').children(marked(h, entry.label, typed)),
      entry.hint === undefined ? null : h.span.class('palette-hint').children(marked(h, entry.hint, typed)),
      entry.keys === undefined
        ? null
        : h.span
            .class('palette-keys')
            .attr('aria-hidden', 'true')
            .children(entry.keys.map((key) => Kbd(h, key).key(key))),
    );

/** The entries in runs of one group each, with the index the run starts at. */
const runsOf = (entries: readonly Entry[]) =>
  entries.reduce<Array<{ group: string; start: number; items: Entry[] }>>((runs, entry, i) => {
    const last = runs.at(-1);
    if (last?.group === entry.group) last.items.push(entry);
    else runs.push({ group: entry.group, start: i, items: [entry] });
    return runs;
  }, []);
