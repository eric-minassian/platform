/**
 * The right drawer: alerts (the stage's rules and their states, with a way to
 * the Alerts page) or help (the keys the console answers to, and where agents
 * start). Another drawer, such as activity, would sit beside these.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { relTime } from '#domain/format';
import { alertsHref, hereOf, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { IconButton, Kbd, Link, Skeleton, StatusChip } from '../ui/parts.ts';

const DrawerMessage = UiSchema.TaggedEnum({ ClickedClose: {}, ClickedLink: {} });
export const DrawerEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const frame = <M, C extends View.Children<M>>(h: Html.H<M>, title: string, close: M, body: C) =>
  h.aside
    .class('drawer')
    .attr('aria-label', title)
    .children(
      h.header
        .class('drawer-header')
        .children(
          h.h2.class('drawer-title').children(title),
          IconButton(h, { icon: 'close', label: `Close ${title.toLowerCase()}` }).on('click', close),
        ),
      h.div.class('drawer-body').children(body),
    );

export const AlertsDrawer = Html.component({
  name: 'AlertsDrawer',
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Null,
  message: DrawerMessage,
  events: DrawerEvents,
  queries: {
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.emit(DrawerEvents.RequestedClose()),
  view: (h) => {
    const { route } = h.props;
    if (!isAppPage(route)) {
      return frame(h, 'Alerts', DrawerMessage.ClickedClose(), [
        h.p
          .class('drawer-row t-secondary')
          .children('Alert rules belong to an app. Open one to see its rules.'),
      ]);
    }
    const stage = stageOf(route);
    const rules = h.queries.rules;
    const shown = AsyncResult.isSuccess(rules)
      ? rules.value
          .filter((r) => r.stage === stage)
          // Firing first, then by name.
          .toSorted(
            (a, b) =>
              Number(b.state === 'alarm') - Number(a.state === 'alarm') || a.name.localeCompare(b.name),
          )
      : [];
    return frame(h, 'Alerts', DrawerMessage.ClickedClose(), [
      AsyncResult.match(rules, {
        onInitial: () => h.div.class('drawer-row').children(Skeleton(h, 'h-4 w-40'), Skeleton(h, 'h-3 w-56')),
        onFailure: () =>
          h.p.class('drawer-row t-secondary').attr('role', 'alert').children("The rules couldn't be read."),
        onSuccess: () =>
          shown.length === 0
            ? h.p.class('drawer-row t-secondary').children(`No alert rules on ${stage}.`)
            : h.ul.class('grid').children(
                shown.map((rule) =>
                  h.li
                    .key(rule.id)
                    .class('drawer-row')
                    .children(
                      h.div
                        .class('flex items-center justify-between gap-2')
                        .children(
                          h.span.class('font-medium text-[var(--heading)]').children(rule.name),
                          rule.state === 'alarm'
                            ? StatusChip(h, 'warn', 'Firing')
                            : rule.state === 'ok'
                              ? StatusChip(h, 'ok', 'OK')
                              : StatusChip(h, 'muted', rule.state === 'no_data' ? 'No data' : 'Paused'),
                        ),
                      h.p
                        .class('t-small t-secondary')
                        .children(
                          rule.stateSince === undefined
                            ? ''
                            : `${rule.state === 'alarm' ? 'Since' : 'Changed'} ${relTime(rule.stateSince)}`,
                        ),
                    ),
                ),
              ),
      }),
      h.div.class('drawer-row border-0').children(
        Link(h, alertsHref(route.params.app, hereOf(route)))
          .on('click', DrawerMessage.ClickedLink())
          .children('Manage alert rules'),
      ),
    ]);
  },
});

const KEYS: ReadonlyArray<readonly [keys: ReadonlyArray<string>, what: string]> = [
  [['⌘', 'K'], 'Search pages, apps, traces and sessions'],
  [['⌘', 'B'], 'Fold or unfold the navigation'],
  [['/'], 'Search logs'],
  [['⌘', '↵'], 'Run a Logs Insights query'],
  [['↑', '↓'], 'The line before or after, in a log line’s details'],
  [['Esc'], 'Close the details'],
];

export const HelpDrawer = Html.component({
  name: 'HelpDrawer',
  model: Schema.Null,
  message: DrawerMessage,
  events: DrawerEvents,
}).make({
  init: () => null,
  update: ($) => $.emit(DrawerEvents.RequestedClose()),
  view: (h) =>
    frame(h, 'Help', DrawerMessage.ClickedClose(), [
      h.section
        .class('drawer-row')
        .attr('aria-label', 'Keyboard')
        .children(
          h.h3.class('t-heading-xs').children('Keyboard'),
          h.dl.class('grid gap-2').children(
            KEYS.map(([keys, what]) =>
              h.div
                .key(what)
                .class('flex items-start justify-between gap-4')
                .children(
                  h.dt.class('t-secondary').children(what),
                  h.dd.class('flex shrink-0 gap-1').children(keys.map((k) => Kbd(h, k))),
                ),
            ),
          ),
        ),
      h.section
        .class('drawer-row')
        .attr('aria-label', 'For agents')
        .children(
          h.h3.class('t-heading-xs').children('For agents'),
          h.p
            .class('t-secondary')
            .children(
              'Agents start from ',
              Link(h, '/llms.txt').attr('target', '_blank').children('/llms.txt'),
              ', then use the ',
              h.code.class('mono').children('plat'),
              ' CLI. Every view here has a URL they can open.',
            ),
        ),
    ]),
});
