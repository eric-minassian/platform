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
import { Component, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import { groupByOrg, isProtected, statusText, statusTone } from '#domain/status';
import { appsHref, hereOf, otherAppHref, pageHref, scopeHref, stageOf } from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { Icon } from '../ui/Icon.ts';
import { Kbd } from '../ui/parts.ts';
import { Navigate } from './CommandPalette.ts';

const ScopeMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  EditedFilter: { value: Schema.String },
  PointedApp: { app: Schema.String },
  ClickedLink: {},
  PressedFilterKey: { key: Schema.String },
});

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

const ScopeSwitcherView = ScopeSwitcherNoDeps.make({
  init: () => ({ open: false, filter: '', peek: null }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true, filter: '', peek: null }),
    RequestedClose: ($) => $.evolve({ open: false }),
    EditedFilter: ($, { value }) => $.evolve({ filter: value, peek: null }),
    PointedApp: ($, { app }) => $.evolve({ peek: app }),
    ClickedLink: ($) => $.evolve({ open: false }).emit(ScopeEvents.Navigated()),
    // Enter goes to the first app the filter finds, as a click on it would.
    PressedFilterKey: ($, { key }) => {
      if (key !== 'Enter') return $.model;
      const first = groupByOrg(matching(appsOf($.queries.apps), $.model.filter)).flatMap((g) => g.apps)[0];
      if (first === undefined) return $.model;
      const route = $.props.route;
      const here = hereOf(route);
      const app = AppName.make(first.app.name);
      const href = isAppPage(route)
        ? otherAppHref(route, app, here)
        : pageHref(app, 'Overview', { time: here.time });
      return $.evolve({ open: false }).run(Navigate.make({ href })).emit(ScopeEvents.Navigated());
    },
  },
  view: (h, model) => {
    const { route, look } = h.props;
    const here = hereOf(route);
    const apps = appsOf(h.queries.apps);
    const inApp = isAppPage(route);
    const app = inApp ? route.params.app : undefined;
    const stage = inApp ? stageOf(route) : undefined;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const current = summary?.stages.find((s) => s.stage === stage);
    const state = current === undefined ? undefined : stageState(current);
    const orgs = new Set(apps.map((a) => a.app.org)).size;
    const label =
      app === undefined
        ? 'Switch app'
        : `Switch app and stage: ${app}, ${stage}${isProtected(summary?.app, stage ?? 'prod') ? ' (protected)' : ''}`;
    const shown = groupByOrg(matching(apps, model.filter));
    const peekName = model.peek ?? app ?? null;
    const peeked =
      peekName === null
        ? undefined
        : peekName === app && summary !== undefined
          ? summary
          : apps.find((a) => a.app.name === peekName);
    const stages = (peeked?.stages ?? []).filter((s) => s.status !== 'destroyed');

    const trigger = (() => {
      const element = h.button
        .class('scope')
        .attrs({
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
        h.span
          .class('scope-text')
          .children(
            h.span.class('scope-name').children(app ?? 'Platform'),
            h.span
              .class('scope-meta')
              .children(
                app === undefined
                  ? apps.length === 0
                    ? null
                    : `${apps.length} ${apps.length === 1 ? 'app' : 'apps'}${orgs > 1 ? ` · ${orgs} orgs` : ''}`
                  : [
                      h.span.class('dot').attr('data-tone', state?.tone ?? 'muted'),
                      h.span.class('mono').children(stage ?? ''),
                      look === 'bar' || current === undefined || stageKind(current) === undefined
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
      view: (popover) =>
        h.div.class('contents').children(
          popover.trigger({ element: trigger }),
          popover.portal(h.div)?.children(
            popover.positioner(h.div).children(
              popover.popup(h.div.class('pop scope-pop')).children(
                popover.title(h.h2.class('sr-only')).children('Switch app and stage'),
                h.div.class('scope-filter').children(
                  Icon(h, 'search', 's'),
                  popover
                    .initialFocus(
                      h.input.attrs({
                        type: 'text',
                        placeholder: 'Find an app…',
                        'aria-label': 'Find an app',
                        autocomplete: 'off',
                        spellcheck: 'false',
                        value: model.filter,
                      }),
                    )
                    .on('input', ({ value }) => ScopeMessage.EditedFilter({ value }))
                    .on('keydown', ({ key }) =>
                      key === 'Enter' ? ScopeMessage.PressedFilterKey({ key }) : undefined,
                    ),
                  Kbd(h, 'esc'),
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
                                  return h.a
                                    .key(a.app.name)
                                    .class('scope-opt')
                                    .attrs({
                                      href: inApp
                                        ? otherAppHref(route, name, here)
                                        : pageHref(name, 'Overview', { time: here.time }),
                                      'aria-current': selected ? 'true' : undefined,
                                      'data-peeked': a.app.name === peekName ? '' : undefined,
                                    })
                                    .on('pointerenter', ScopeMessage.PointedApp({ app: a.app.name }))
                                    .on('focus', ScopeMessage.PointedApp({ app: a.app.name }))
                                    .on('click', ScopeMessage.ClickedLink())
                                    .children(
                                      AppMark(h, a.app.name),
                                      h.span.class('scope-opt-label').children(a.app.name),
                                      firing
                                        ? h.span
                                            .class('dot')
                                            .attrs({ 'data-tone': 'bad', title: `${a.alerts?.alarm} firing` })
                                            .children(
                                              h.span
                                                .class('sr-only')
                                                .children(`, ${a.alerts?.alarm} alerts firing`),
                                            )
                                        : null,
                                      selected ? Icon(h, 'check', 's') : null,
                                    );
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
        ),
    });
  },
});

export const ScopeSwitcher = ScopeSwitcherView.pipe(Component.provide(Navigate.layer));
