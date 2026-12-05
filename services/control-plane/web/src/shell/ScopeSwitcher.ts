/**
 * Where you are, and the way elsewhere: the app and its stage in one control.
 * It opens on two panes, the apps by org on the left and the stages of the
 * app under the pointer on the right (previews such as pr-41 among them), so
 * another app's stage is one click away. Switching stage keeps the page and
 * its filters; switching app keeps the list you're on (`scopeHref`).
 */
import type { AppSummary, StageRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import { groupByOrg, isProtected, statusText, statusTone } from '#domain/status';
import { appsHref, hereOf, otherAppHref, pageHref, scopeHref, stageOf } from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { Icon } from '../ui/Icon.ts';
import { Kbd, Skeleton } from '../ui/parts.ts';
import { Navigate } from './CommandPalette.ts';
import { isUnknownApp } from './stagePages.ts';

const ScopeMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  EditedFilter: { value: Schema.String },
  PointedApp: { app: Schema.String },
  ClickedLink: {},
  PressedFilterKey: { key: Schema.String },
  PressedOptionKey: { pane: Schema.Literals(['app', 'stage']), name: Schema.String, key: Schema.String },
});

const FilterInput = Html.ref('ScopeFilter', 'input');
/** Each app's row and each stage's, for the arrow keys to move between. */
const AppOption = Html.ref('ScopeApp', 'a');
const StageOption = Html.ref('ScopeStage', 'a');

/** The arrow keys' moves: between the rows of a pane, and across to the other pane. */
const optionKey = (pane: 'app' | 'stage', name: string) => (payload: { readonly key: string }) =>
  ['ArrowDown', 'ArrowUp', pane === 'app' ? 'ArrowRight' : 'ArrowLeft'].includes(payload.key)
    ? ScopeMessage.PressedOptionKey({ pane, name, key: payload.key })
    : undefined;

export const ScopeEvents = UiSchema.TaggedEnum({ Navigated: {} });

/** How the trigger reads: the sidebar's card, the folded rail's mark, or a phone's top bar. */
export const ScopeLook = Schema.Literals(['sidebar', 'rail', 'bar']);

/** A stage's state in a few words, as its row and the trigger say it. */
const stageState = (s: StageRecord): { readonly text: string; readonly tone: string } =>
  s.currentDeployment === undefined
    ? { text: statusText(s.status), tone: 'muted' }
    : s.status === 'active'
      ? { text: 'Live', tone: 'ok' }
      : { text: statusText(s.status), tone: statusTone(s.status) };

/** What a stage is for: prod is production; a preview stage, a branch's. */
const stageKind = (s: StageRecord): string | undefined =>
  s.stage === 'prod' ? 'Production' : s.preview ? 'Preview' : undefined;

const byName = (a: AppSummary, b: AppSummary) =>
  a.app.name.localeCompare(b.app.name, undefined, { numeric: true });

const ScopeSwitcherNoDeps = Html.component({
  name: 'ScopeSwitcher',
  props: Schema.Struct({
    route: AppRoute,
    look: ScopeLook,
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    filter: Schema.String,
    /** The app whose stages the right pane lists: the one under the pointer, else the current one. */
    peek: Schema.NullOr(Schema.String),
  }),
  message: ScopeMessage,
  events: ScopeEvents,
  queries: {
    apps: { query: ListApps, args: () => ({}) },
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
  },
  restore: (model) => ({ ...model, open: false }),
});

/** The apps the filter matches, in the order the left pane lists them. */
const matching = (apps: ReadonlyArray<AppSummary>, filter: string): ReadonlyArray<AppSummary> => {
  const needle = filter.trim().toLowerCase();
  return needle === '' ? apps : apps.filter((a) => a.app.name.toLowerCase().includes(needle));
};

const appsOf = (result: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, unknown>) =>
  AsyncResult.isSuccess(result) ? result.value.toSorted(byName) : [];

/** The apps the left pane lists, in its order. */
const listedApps = (apps: ReadonlyArray<AppSummary>, filter: string): ReadonlyArray<AppSummary> =>
  groupByOrg(matching(apps, filter)).flatMap((group) => group.apps);

/**
 * The app whose stages the right pane lists, and those stages: the current app's from its own
 * summary (fresher than the list's), another's from the list.
 */
const peekedOf = (
  peekName: string | null,
  app: string | undefined,
  summary: AppSummary | undefined,
  apps: ReadonlyArray<AppSummary>,
) => {
  const peeked =
    peekName === null
      ? undefined
      : peekName === app && summary !== undefined
        ? summary
        : apps.find((a) => a.app.name === peekName);
  return {
    peeked,
    // Production first, then the previews as the API lists them.
    stages: (peeked?.stages ?? [])
      .filter((s) => s.status !== 'destroyed')
      .toSorted((a, b) => Number(b.stage === 'prod') - Number(a.stage === 'prod')),
  };
};

const focusOn = (ref: Parameters<typeof HtmlCommand.Focus.make>[0]['ref']) =>
  HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);

const ScopeSwitcherView = ScopeSwitcherNoDeps.make({
  init: () => ({ open: false, filter: '', peek: null }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true, filter: '', peek: null }),
    RequestedClose: ($) => $.evolve({ open: false }),
    EditedFilter: ($, { value }) => $.evolve({ filter: value, peek: null }),
    PointedApp: ($, { app }) => $.evolve({ peek: app }),
    ClickedLink: ($) => $.evolve({ open: false }).emit(ScopeEvents.Navigated()),
    // Enter goes to the first app the filter finds, as a click on it would; Down moves onto it.
    PressedFilterKey: ($, { key }) => {
      const first = listedApps(appsOf($.queries.apps), $.model.filter)[0];
      if (first === undefined) return $.model;
      if (key === 'ArrowDown') return $.run(focusOn(AppOption.at(first.app.name)));
      if (key !== 'Enter') return $.model;
      const route = $.props.route;
      const here = hereOf(route);
      const app = AppName.make(first.app.name);
      const href =
        isAppPage(route) && !isUnknownApp(route, $.queries.summary)
          ? otherAppHref(route, app, here)
          : pageHref(app, 'Overview', { time: here.time });
      return $.evolve({ open: false }).run(Navigate.make({ href })).emit(ScopeEvents.Navigated());
    },
    // Up and Down move along a pane (Up from the first app goes back to the filter), Right from an
    // app into its stages, Left from a stage back to its app. A focused app is the one peeked.
    PressedOptionKey: ($, { pane, name, key }) => {
      const apps = appsOf($.queries.apps);
      const route = $.props.route;
      const app = isAppPage(route) && !isUnknownApp(route, $.queries.summary) ? route.params.app : undefined;
      const summary = AsyncResult.isSuccess($.queries.summary) ? $.queries.summary.value : undefined;
      if (pane === 'app') {
        const names = listedApps(apps, $.model.filter).map((a) => a.app.name);
        const i = names.indexOf(name);
        if (key === 'ArrowRight') {
          const first = peekedOf(name, app, summary, apps).stages[0];
          return first === undefined ? $.model : $.run(focusOn(StageOption.at(first.stage)));
        }
        if (key === 'ArrowUp' && i <= 0) return $.run(focusOn(FilterInput));
        const next = names[key === 'ArrowUp' ? i - 1 : i + 1];
        return next === undefined ? $.model : $.run(focusOn(AppOption.at(next)));
      }
      const peekName = $.model.peek ?? app ?? null;
      if (key === 'ArrowLeft') return peekName === null ? $.model : $.run(focusOn(AppOption.at(peekName)));
      const stages = peekedOf(peekName, app, summary, apps).stages.map((s) => s.stage);
      const i = stages.indexOf(name);
      const next = stages[key === 'ArrowUp' ? i - 1 : i + 1];
      return next === undefined ? $.model : $.run(focusOn(StageOption.at(next)));
    },
  },
  view: (h, model) => {
    const { route, look } = h.props;
    const here = hereOf(route);
    const apps = appsOf(h.queries.apps);
    // An app that doesn't exist reads as no app: the switcher is the platform's.
    const inApp = isAppPage(route) && !isUnknownApp(route, h.queries.summary);
    const app = inApp && isAppPage(route) ? route.params.app : undefined;
    const stage = app !== undefined && isAppPage(route) ? stageOf(route) : undefined;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const current = summary?.stages.find((s) => s.stage === stage);
    const state = current === undefined ? undefined : stageState(current);
    // The orgs the listed apps are in: "4 apps in 2 orgs" is true whatever other orgs the viewer joined.
    const orgs = new Set(apps.map((a) => a.app.org)).size;
    const label =
      app === undefined
        ? 'Switch app'
        : `Switch app and stage: ${app}, ${stage}${isProtected(summary?.app, stage ?? 'prod') ? ' (protected)' : ''}`;
    const shown = groupByOrg(matching(apps, model.filter));
    const peekName = model.peek ?? app ?? null;
    const { peeked, stages } = peekedOf(peekName, app, summary, apps);

    const trigger = (() => {
      const element = h.button.class('scope').attrs({
        type: 'button',
        'data-look': look,
        'aria-label': label,
        title: look === 'rail' ? label : undefined,
      });
      if (look === 'rail') {
        return element.children(
          app === undefined ? h.span.class('scope-mark').children(Icon(h, 'mark')) : AppMark(h, app, 'm'),
        );
      }
      return element.children(
        app === undefined ? h.span.class('scope-mark').children(Icon(h, 'mark')) : AppMark(h, app, 'm'),
        h.span.class('scope-text').children(
          h.span.class('scope-name').children(app ?? 'Platform'),
          // The apps' count keeps its shimmer's width at least: in the phone's bar the button is as
          // wide as its words, and "4 apps in 2 orgs" landing in a wider shimmer moved the chevron.
          h.span.class(app === undefined ? 'scope-meta min-w-24' : 'scope-meta').children(
            // Until the reads land, shimmers of the words' size hold their places.
            app === undefined
              ? AsyncResult.isInitial(h.queries.apps)
                ? Skeleton(h, 'h-2.5 w-24').key('apps')
                : apps.length === 0
                  ? null
                  : `${apps.length} ${apps.length === 1 ? 'app' : 'apps'}${orgs > 1 ? ` in ${orgs} orgs` : ''}`
              : [
                  h.span.class('dot').attr('data-tone', state?.tone ?? 'muted'),
                  h.span.class('mono').children(stage ?? ''),
                  look === 'bar'
                    ? null
                    : AsyncResult.isInitial(h.queries.summary)
                      ? // Keyed apart from the apps' shimmer: an app that turns out not to exist
                        // swaps one for the other rather than stretching this one.
                        Skeleton(h, 'h-2.5 w-14').key('kind')
                      : current === undefined || stageKind(current) === undefined
                        ? null
                        : h.span.class('scope-kind').children(`· ${stageKind(current)}`),
                ],
          ),
        ),
        Icon(h, 'chevrons-up-down', 's'),
      );
    })();

    return Popover(h, {
      props: {
        open: model.open,
        side: look === 'rail' ? 'right' : 'bottom',
        align: 'start',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => ScopeMessage.RequestedOpen(),
        RequestedClose: () => ScopeMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) => {
        // Opened by touch, focus goes to the current app rather than the filter, whose focus would
        // raise the keyboard over a list that's mostly short enough to tap; a tap on it still does.
        const touch = popover.openMethod === 'touch';
        const filter = h.input.ref(FilterInput).attrs({
          type: 'text',
          placeholder: 'Find an app…',
          'aria-label': 'Find an app',
          autocomplete: 'off',
          spellcheck: 'false',
          value: model.filter,
        });
        return h.div.class('contents').children(
          popover.trigger({ element: trigger }),
          popover.portal(h.div)?.children(
            popover.positioner(h.div).children(
              popover.popup(h.div.class('pop scope-pop')).children(
                popover.title(h.h2.class('sr-only')).children('Switch app and stage'),
                h.div.class('scope-filter').children(
                  Icon(h, 'search', 's'),
                  (touch ? filter : popover.initialFocus(filter))
                    .on('input', ({ value }) => ScopeMessage.EditedFilter({ value }))
                    .on(
                      'keydown',
                      ({ key }) =>
                        key === 'Enter' || key === 'ArrowDown'
                          ? ScopeMessage.PressedFilterKey({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  Kbd(h, 'Esc'),
                ),
                h.div
                  .class('scope-panes')
                  .attr('data-single', peeked === undefined ? '' : undefined)
                  .children(
                    h.div.class('scope-pane').children(
                      shown.every((g) => g.apps.length === 0)
                        ? h.p
                            .class('scope-empty')
                            .children(
                              apps.length === 0 && !AsyncResult.isSuccess(h.queries.apps)
                                ? 'Loading apps…'
                                : 'No app matches.',
                            )
                        : shown.map((group) =>
                            h.div
                              .key(group.org ?? 'apps')
                              .attrs({ role: 'group', 'aria-label': group.org ?? 'Apps' })
                              .children(
                                h.div
                                  .class('scope-group')
                                  .attr('aria-hidden', 'true')
                                  .children(group.org ?? 'Apps'),
                                group.apps.map((a) => {
                                  const name = AppName.make(a.app.name);
                                  const selected = name === app;
                                  const firing = (a.alerts?.alarm ?? 0) > 0;
                                  const option = h.a
                                    .key(a.app.name)
                                    .ref(AppOption.at(a.app.name))
                                    .class('scope-opt')
                                    .attrs({
                                      href:
                                        inApp && isAppPage(route)
                                          ? otherAppHref(route, name, here)
                                          : pageHref(name, 'Overview', { time: here.time }),
                                      'aria-current': selected ? 'true' : undefined,
                                      'data-peeked': a.app.name === peekName ? '' : undefined,
                                    })
                                    .on('pointerenter', ScopeMessage.PointedApp({ app: a.app.name }))
                                    .on('focus', ScopeMessage.PointedApp({ app: a.app.name }))
                                    .on('keydown', optionKey('app', a.app.name), { preventDefault: true })
                                    .on('click', ScopeMessage.ClickedLink())
                                    .children(
                                      AppMark(h, a.app.name),
                                      h.span.class('scope-opt-label').children(a.app.name),
                                      firing
                                        ? h.span
                                            .class('dot')
                                            .attrs({ 'data-tone': 'bad', title: `${a.alerts?.alarm} firing` })
                                            .children(
                                              h.span.class('sr-only').children(`, ${a.alerts?.alarm} firing`),
                                            )
                                        : null,
                                      selected ? Icon(h, 'check', 's') : null,
                                    );
                                  return selected && touch ? popover.initialFocus(option) : option;
                                }),
                              ),
                          ),
                    ),
                    peeked === undefined
                      ? null
                      : h.div
                          .class('scope-pane')
                          .attrs({ role: 'group', 'aria-label': `Stages of ${peeked.app.name}` })
                          .children(
                            h.div
                              .class('scope-group')
                              .attr('aria-hidden', 'true')
                              .children(`Stages of ${peeked.app.name}`),
                            stages.length === 0
                              ? h.p.class('scope-empty').children('No stages yet.')
                              : stages.map((s) => {
                                  const st = stageState(s);
                                  const kind = stageKind(s);
                                  const selected = peeked.app.name === app && s.stage === stage;
                                  return h.a
                                    .key(s.stage)
                                    .ref(StageOption.at(s.stage))
                                    .class('scope-opt')
                                    .attrs({
                                      href: scopeHref(
                                        route,
                                        AppName.make(peeked.app.name),
                                        StageName.make(s.stage),
                                        here,
                                      ),
                                      'aria-current': selected ? 'true' : undefined,
                                      'aria-label': `${s.stage}${kind === undefined ? '' : `, ${kind.toLowerCase()}`}, ${st.text.toLowerCase()}${isProtected(peeked.app, s.stage) ? ', protected' : ''}`,
                                    })
                                    .on('keydown', optionKey('stage', s.stage), { preventDefault: true })
                                    .on('click', ScopeMessage.ClickedLink())
                                    .children(
                                      h.span.class('dot').attr('data-tone', st.tone),
                                      h.span
                                        .class('scope-opt-label')
                                        .children(
                                          h.span.class('mono').children(s.stage),
                                          kind === undefined
                                            ? null
                                            : h.span.class('scope-kind').children(kind),
                                        ),
                                      isProtected(peeked.app, s.stage) ? Icon(h, 'lock-private', 's') : null,
                                      selected ? Icon(h, 'check', 's') : null,
                                    );
                                }),
                          ),
                  ),
                h.div.class('scope-foot').children(
                  h.a
                    .class('scope-opt')
                    .attr('href', appsHref({ time: here.time }))
                    .on('click', ScopeMessage.ClickedLink())
                    .children(
                      Icon(h, 'grid-view', 's'),
                      h.span.class('scope-opt-label').children('All apps'),
                      apps.length === 0 ? null : h.span.class('scope-kind').children(String(apps.length)),
                    ),
                ),
              ),
            ),
          ),
        );
      },
    });
  },
});

export const ScopeSwitcher = ScopeSwitcherView.pipe(Component.provide(Navigate.layer));
