/**
 * ⌘K: jump to any app or org, any page of the current app (and its views),
 * a stage's flag, a time range, a trace or (with analytics) a browser session
 * by its id, or switch the colour scheme. Matching takes the letters in order,
 * so `lgs` finds Logs.
 */
import {
  type AppSummary,
  type DeploymentRecord,
  type MeResponse,
  type OrgRecord,
  SESSION_ID_PATTERN,
  stageFeatures,
} from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dialog } from 'effect/ui/kit';
import type { ApiFailure } from '#domain/errors';
import { ACCESS_ITEM, NAV_ITEMS, pagesOf, sectionOf } from '#domain/nav';
import { RANGE_PRESETS } from '#domain/time';
import {
  appsHref,
  flagHref,
  hereOf,
  orgHref,
  orgsHref,
  pageHref,
  platformHref,
  sessionHref,
  settingsHref,
  stageOf,
  traceHref,
} from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { ListOrgs } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage, isTimed, TimedRoute } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Kbd } from '../ui/parts.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';

const TRACE_ID = /^[0-9a-f]{16,64}$/i;

/** Goes to a printed URL of the console. */
export class Navigate extends Command.Service<Navigate>()('console/Navigate', {
  args: { href: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ href }: { readonly href: string }) =>
          Effect.asVoid(router.navigate(href)),
    ),
  );
}

interface Entry {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly icon: IconName;
  /** More words it's found by. */
  readonly keywords: ReadonlyArray<string>;
  readonly hint?: string | undefined;
  readonly mono?: boolean | undefined;
  /** Always listed, whatever's typed (a pasted id's own entry). */
  readonly pinned?: boolean | undefined;
  readonly action:
    | { readonly _tag: 'href'; readonly href: string }
    | { readonly _tag: 'time'; readonly range: string }
    | { readonly _tag: 'scheme'; readonly scheme: 'system' | 'light' | 'dark' };
}

/** Letters in order: how close a match is, or none. Earlier and tighter is better. */
const score = (query: string, text: string): number | undefined => {
  if (query === '') return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return at === 0 ? 0 : 1 + at / 100;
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

const CommandPaletteMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  PressedKey: { key: Schema.String },
  HoveredEntry: { index: Schema.Finite },
  ClickedEntry: { id: Schema.String },
  RequestedCloseDialog: {},
});

export const CommandPaletteEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const CommandPaletteDef = Html.component({
  name: 'CommandPalette',
  props: Schema.Struct({ open: Schema.Boolean, route: AppRoute }),
  model: Schema.Struct({ query: Schema.String, active: Schema.Finite }),
  message: CommandPaletteMessage,
  events: CommandPaletteEvents,
  reads: { prefs: ConsoleKey },
  restore: false,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    apps: { query: ListApps, args: ({ props }) => (props.open ? {} : undefined) },
    orgs: { query: ListOrgs, args: ({ props }) => (props.open ? {} : undefined) },
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!isAppPage(props.route) || !AsyncResult.isSuccess(queries.summary)) return undefined;
        const route = props.route;
        const id = queries.summary.value.stages.find((s) => s.stage === stageOf(route))?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
});

interface Reads {
  readonly me: AsyncResult.AsyncResult<MeResponse, ApiFailure>;
  readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, ApiFailure>;
  readonly orgs: AsyncResult.AsyncResult<ReadonlyArray<OrgRecord>, ApiFailure>;
  readonly summary: AsyncResult.AsyncResult<AppSummary, ApiFailure>;
  readonly live: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
}

const entriesOf = (route: AppRoute, query: string, queries: Reads): ReadonlyArray<Entry> => {
  const here = hereOf(route);
  const typed = query.trim();
  const out: Entry[] = [];
  const page = isAppPage(route) ? route : undefined;
  const app = page?.params.app;
  const manifest = AsyncResult.isSuccess(queries.live) ? queries.live.value.manifest : undefined;
  const summary = AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined;
  if (page !== undefined && app !== undefined) {
    if (TRACE_ID.test(typed)) {
      out.push({
        id: `trace:${typed}`,
        group: 'Trace',
        label: `Open trace ${typed.toLowerCase()}`,
        icon: 'waterfall',
        keywords: [typed],
        mono: true,
        pinned: true,
        action: { _tag: 'href', href: traceHref(app, here, typed.toLowerCase()) },
      });
    }
    if (manifest?.analytics !== undefined && SESSION_ID_PATTERN.test(typed.toLowerCase())) {
      out.push({
        id: `session:${typed}`,
        group: 'Session',
        label: `Open session ${typed.toLowerCase()}`,
        icon: 'play',
        keywords: [typed, 'session'],
        mono: true,
        pinned: true,
        action: { _tag: 'href', href: sessionHref(app, here, typed.toLowerCase()) },
      });
    }
    const stage = stageOf(page);
    const features = manifest === undefined ? summary?.features?.[stage] : stageFeatures(manifest);
    const shown = features === undefined ? undefined : pagesOf(features);
    for (const item of NAV_ITEMS) {
      if (item.feature !== undefined && !shown?.includes(item.tag)) continue;
      // A page of a section reads with it: Traffic in Analytics, General in Settings.
      const section = sectionOf(item.tag);
      const within = section !== undefined && section.label !== item.label ? section.label : undefined;
      out.push({
        id: `page:${item.tag}`,
        group: app,
        label: item.label,
        hint: within,
        icon: item.icon,
        keywords: [app, ...(within === undefined ? [] : [within]), ...(item.keywords ?? [])],
        action: { _tag: 'href', href: pageHref(app, item.tag, here) },
      });
      if (item.tag === 'Settings') {
        out.push({
          id: 'page:Settings:access',
          group: app,
          label: ACCESS_ITEM.label,
          hint: within,
          icon: ACCESS_ITEM.icon,
          keywords: [app, 'settings', ...ACCESS_ITEM.keywords],
          action: { _tag: 'href', href: settingsHref(app, here, 'access') },
        });
      }
      for (const view of item.views ?? []) {
        out.push({
          id: `view:${item.tag}:${view.tab}`,
          group: app,
          label: view.label,
          hint: item.label,
          icon: item.icon,
          keywords: [app, item.label, ...(view.keywords ?? [])],
          action: {
            _tag: 'href',
            href: AppRoute.Events.href({
              params: { app },
              search: { ...here.time, stage: stage === 'prod' ? undefined : stage, tab: view.tab },
            }),
          },
        });
      }
    }
    // The stage's declared flags, by name: a flag is a place to go, like a page.
    for (const name of Object.keys(manifest?.flags ?? {}).toSorted()) {
      out.push({
        id: `flag:${name}`,
        group: 'Flags',
        label: name,
        icon: 'flag',
        keywords: ['flag'],
        mono: true,
        action: { _tag: 'href', href: flagHref(app, here, name) },
      });
    }
  }
  const apps = AsyncResult.isSuccess(queries.apps)
    ? queries.apps.value.toSorted((a, b) =>
        a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
      )
    : [];
  for (const a of apps) {
    // Matched by name only: a description matched letter by letter makes noise ("dep" finds atlas).
    out.push({
      id: `app:${a.app.name}`,
      group: 'Apps',
      label: a.app.name,
      hint: a.app.description,
      icon: 'grid-view',
      keywords: [],
      action: { _tag: 'href', href: pageHref(AppName.make(a.app.name), 'Overview', { time: here.time }) },
    });
  }
  const orgs = AsyncResult.isSuccess(queries.orgs) ? queries.orgs.value : [];
  for (const org of orgs) {
    out.push({
      id: `org:${org.name}`,
      group: 'Orgs',
      label: org.name,
      icon: 'group',
      keywords: ['org'],
      action: { _tag: 'href', href: orgHref(here, org.name) },
    });
  }
  const admin = AsyncResult.isSuccess(queries.me) && queries.me.value.role === 'admin';
  out.push(
    {
      id: 'go:apps',
      group: 'Platform',
      label: 'All apps',
      icon: 'grid-view',
      keywords: [],
      action: { _tag: 'href', href: appsHref(here) },
    },
    {
      id: 'go:orgs',
      group: 'Platform',
      label: 'Orgs',
      icon: 'group',
      keywords: ['members', 'teams'],
      action: { _tag: 'href', href: orgsHref(here) },
    },
  );
  if (admin) {
    out.push({
      id: 'go:platform',
      group: 'Platform',
      label: 'Platform',
      icon: 'security',
      keywords: ['members', 'cost', 'edge'],
      action: { _tag: 'href', href: platformHref(here) },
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
  for (const [scheme, label] of [
    ['system', 'Use system theme'],
    ['light', 'Use light theme'],
    ['dark', 'Use dark theme'],
  ] as const) {
    out.push({
      id: `scheme:${scheme}`,
      group: 'Theme',
      label,
      icon: 'light-dark',
      keywords: ['theme', 'appearance', 'mode'],
      action: { _tag: 'scheme', scheme },
    });
  }
  if (typed === '') return out.filter((e) => !e.pinned);
  return (
    out
      .map((entry) => ({
        entry,
        score: entry.pinned
          ? -1
          : Math.min(
              score(typed, entry.label) ?? Infinity,
              ...entry.keywords.map((k) => (score(typed, k) ?? Infinity) + 0.5),
            ),
      }))
      .filter((m) => m.score !== Infinity)
      // Stable within a score, so groups keep their order.
      .toSorted((a, b) => a.score - b.score)
      .map((m) => m.entry)
  );
};

export const CommandPaletteNoDeps = CommandPaletteDef.make({
  init: () => ({ query: '', active: 0 }),
  update: ($, message) => {
    /** Runs an entry: goes there, sets the window, or switches the scheme, and closes. */
    const run = (entry: Entry) => {
      const closed = $.set({ query: '', active: 0 }).emit(CommandPaletteEvents.RequestedClose());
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
        const entries = entriesOf($.props.route, $.model.query, $.queries);
        if (message.key === 'ArrowDown')
          return $.evolve({ active: (i) => Math.min(i + 1, Math.max(entries.length - 1, 0)) });
        if (message.key === 'ArrowUp') return $.evolve({ active: (i) => Math.max(i - 1, 0) });
        const entry = entries[$.model.active];
        return message.key === 'Enter' && entry !== undefined ? run(entry) : $.model;
      }
      case 'ClickedEntry': {
        const entry = entriesOf($.props.route, $.model.query, $.queries).find((e) => e.id === message.id);
        return entry === undefined ? $.model : run(entry);
      }
      // The query is cleared as the palette opens again, not as it closes: cleared on the way out,
      // the whole list would fill the palette while it fades.
      case 'RequestedCloseDialog':
        return $.emit(CommandPaletteEvents.RequestedClose());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const entries = h.props.open ? entriesOf(h.props.route, model.query, h.queries) : [];
    const listId = h.id('results');
    const optionId = (i: number) => h.id('result', i);
    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => CommandPaletteMessage.RequestedCloseDialog(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dlg-backdrop')),
            dialog.viewport(h.div.class('dlg-viewport items-start pt-[12dvh]')).children(
              dialog.popup(h.div.class('dlg palette')).children(
                dialog.title(h.h2.class('sr-only')).children('Search'),
                h.div.class('palette-input').children(
                  Icon(h, 'search'),
                  h.input
                    .class('min-w-0 flex-1 bg-transparent outline-none')
                    .attrs({
                      type: 'text',
                      role: 'combobox',
                      'aria-label': 'Search pages, apps, traces and sessions',
                      'aria-expanded': 'true',
                      'aria-controls': listId,
                      'aria-activedescendant': entries.length > 0 ? optionId(model.active) : undefined,
                      placeholder: 'Search pages, apps, a time range, or paste a trace or session id…',
                      autocomplete: 'off',
                      spellcheck: 'false',
                    })
                    .value(model.query)
                    .on('input', ({ value }) => CommandPaletteMessage.UpdatedQuery({ query: value }))
                    .on(
                      'keydown',
                      ({ key }) =>
                        key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter'
                          ? CommandPaletteMessage.PressedKey({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  Kbd(h, 'Esc'),
                ),
                entries.length === 0
                  ? h.p.class('empty').children('Nothing matches.')
                  : h.div
                      .id(listId)
                      .class('palette-list')
                      .attrs({ role: 'listbox', 'aria-label': 'Results' })
                      .children(
                        entries.flatMap((entry, i) => [
                          i === 0 || entries[i - 1]?.group !== entry.group
                            ? h.div
                                .key(`group:${entry.group}:${i}`)
                                .class('menu-label')
                                .attr('role', 'presentation')
                                .children(entry.group)
                            : null,
                          h.div
                            .key(entry.id)
                            .id(optionId(i))
                            .class('menu-item')
                            .attrs({
                              role: 'option',
                              'aria-selected': i === model.active ? 'true' : 'false',
                              'data-highlighted': i === model.active ? '' : undefined,
                            })
                            .on('pointermove', CommandPaletteMessage.HoveredEntry({ index: i }))
                            .on('click', CommandPaletteMessage.ClickedEntry({ id: entry.id }))
                            .children(
                              Icon(h, entry.icon),
                              h.span.class(entry.mono ? 'mono truncate' : 'truncate').children(entry.label),
                              entry.hint === undefined
                                ? null
                                : h.span.class('menu-item-end truncate t-small').children(entry.hint),
                            ),
                        ]),
                      ),
              ),
            ),
          ),
        ),
    });
  },
});

export const CommandPalette = CommandPaletteNoDeps.pipe(Component.provide(Navigate.layer));
