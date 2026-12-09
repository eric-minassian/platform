/**
 * The right drawers: alerts (the stage's rules and their states, with a way to
 * the Alerts page) or help (the keys the console answers to, and where agents
 * start). Each is a glass sheet over the page's right side, under the top bar
 * whose buttons toggle it, so the page never reflows: Escape or a press
 * outside closes it, focus moves into it as it opens and back to its button
 * as it closes, and Tab runs through it as if it sat after its button.
 * Another drawer, such as activity, would sit beside these.
 */
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dismissal, Drawer } from 'effect/ui/kit';
import { STATE, stateRank } from '#domain/alerts';
import { failureOf } from '#domain/errors';
import { relTime } from '#domain/format';
import { alertsHref, hereOf, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { Icon } from '../ui/Icon.ts';
import { Kbd, Link, Skeleton, StatusChip } from '../ui/parts.ts';
import { MOD } from '../ui/shortcut.ts';
import { tabbablesIn } from './focus.ts';

/**
 * Keeps Tab in the page's order while a drawer is open, as if the drawer sat right after its
 * button: Tab on the button enters it, Shift+Tab from its first item goes back to the button, and
 * Tab from its last goes on to the control after the button (or round to its first item, when the
 * button is the page's last). The drawer is drawn in the top layer at the end of the document, so
 * the browser's own order would leave its last item for `<body>`.
 */
const trackTabOrder = (node: HTMLElement, trigger: string): Stream.Stream<never> =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const document = node.ownerDocument;
        const onKeyDown = (event: KeyboardEvent) => {
          if (
            event.key !== 'Tab' ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          ) {
            return;
          }
          const opener = document.querySelector<HTMLElement>(trigger);
          const inside = tabbablesIn(node);
          const first = inside[0];
          const target = event.target instanceof Node ? event.target : null;
          let to: HTMLElement | undefined;
          if (opener !== null && target === opener) {
            if (!event.shiftKey) to = first;
          } else if (target !== null && node.contains(target)) {
            if (event.shiftKey) {
              if (target === first) to = opener ?? undefined;
            } else if (target === inside.at(-1)) {
              const after =
                opener === null
                  ? undefined
                  : tabbablesIn(document.body).find(
                      (el) =>
                        !node.contains(el) &&
                        (opener.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
                    );
              to = after ?? first;
            }
          }
          if (to === undefined) return;
          event.preventDefault();
          to.focus();
        };
        document.addEventListener('keydown', onKeyDown, { capture: true });
        return onKeyDown;
      }),
      (onKeyDown) =>
        Effect.sync(() => node.ownerDocument.removeEventListener('keydown', onKeyDown, { capture: true })),
    ),
  );

/**
 * A drawer's own dismissal, on top of the kit's: any press outside it closes it, heard in the
 * capture phase. The kit's non-modal dialog leaves out a press on what the page drew since it
 * opened, and a chart draws its crosshair under the pointer, so a press on a chart would otherwise
 * leave the drawer open. Its button counts as inside, so pressing it still toggles the drawer.
 */
const DrawerLayer = Mount.makeStream(
  'DrawerLayer',
  { args: { popupId: Schema.String } },
  (node: HTMLElement, { popupId }) => {
    const trigger = `[aria-controls="${CSS.escape(popupId)}"]`;
    return Stream.merge(
      Dismissal.trackDismissal(node, { insideSelector: trigger, reasons: ['outside-press'] }),
      trackTabOrder(node, trigger),
    );
  },
);

const DrawerMessage = UiSchema.TaggedEnum({ RequestedClose: {}, ClickedLink: {} });
export const DrawerEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

/** The `id` a drawer's popup has, which its toolbar button names (`DialogTrigger`'s `popupId`). */
export const drawerId = (drawer: 'alerts' | 'help') => `drawer-${drawer}`;

const frame = <C extends View.Children<typeof DrawerMessage.Type>>(
  h: Html.H<typeof DrawerMessage.Type>,
  options: { readonly id: string; readonly title: string; readonly open: boolean; readonly body: C },
) =>
  Drawer(h, {
    props: { open: options.open, modal: false, swipeDirection: 'right', id: options.id },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => DrawerMessage.RequestedClose(),
      Settled: () => undefined,
      Snapped: () => undefined,
    },
    view: (drawer) =>
      h.div.class('contents').children(
        drawer.portal(h.div)?.children(
          drawer.popup(h.div.class('drawer')).children(
            h.div
              .class('contents')
              .onMount(
                DrawerLayer({ popupId: options.id }).pipe(Mount.map(() => DrawerMessage.RequestedClose())),
              )
              .children(
                h.header.class('drawer-header').children(
                  drawer.title(h.h2.class('drawer-title')).children(options.title),
                  drawer
                    .close(
                      h.button.class('btn').attrs({
                        'data-variant': 'icon',
                        'aria-label': `Close ${options.title.toLowerCase()}`,
                        title: `Close ${options.title.toLowerCase()} (Esc)`,
                      }),
                    )
                    .children(Icon(h, 'close')),
                ),
                h.div.class('drawer-body').children(options.body),
              ),
          ),
        ),
      ),
  });

export const AlertsDrawer = Html.component({
  name: 'AlertsDrawer',
  props: Schema.Struct({ route: AppRoute, open: Schema.Boolean }),
  model: Schema.Null,
  message: DrawerMessage,
  events: DrawerEvents,
  queries: {
    rules: {
      query: ListAlertRules,
      // Read on every app page, not only while open: the toolbar's bell reads the same rules, and a
      // closing drawer keeps showing them as it slides out instead of falling back to a skeleton.
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.emit(DrawerEvents.RequestedClose()),
  view: (h) => {
    const { route, open } = h.props;
    const id = drawerId('alerts');
    const rules = h.queries.rules;
    // An app that doesn't exist (`/apps/nope`) has no rules to read, as a platform page doesn't.
    const noApp = AsyncResult.isFailure(rules) && failureOf(rules)?.kind === 'not_found';
    if (!isAppPage(route) || noApp) {
      return frame(h, {
        id,
        title: 'Alerts',
        open,
        body: [
          h.p
            .class('drawer-row t-secondary')
            .children('Alert rules belong to an app. Open one to see its rules.'),
        ],
      });
    }
    const stage = stageOf(route);
    const shown = AsyncResult.isSuccess(rules)
      ? rules.value
          .filter((r) => r.stage === stage)
          // As the Alerts page orders them: firing, no data, OK, paused; then by name.
          .toSorted((a, b) => stateRank(a) - stateRank(b) || a.name.localeCompare(b.name))
      : [];
    return frame(h, {
      id,
      title: 'Alerts',
      open,
      body: [
        AsyncResult.match(rules, {
          onInitial: () =>
            h.div.class('drawer-row').children(Skeleton(h, 'h-4 w-40'), Skeleton(h, 'h-3 w-56')),
          onFailure: () =>
            ErrorState(h, {
              key: 'rules-failed',
              props: { title: "Couldn't load the alert rules", failure: failureOf(rules), inline: true },
            }),
          onSuccess: () =>
            shown.length === 0
              ? h.p.class('drawer-row t-secondary').children(`No alert rules on ${stage}.`)
              : h.ul.class('grid').children(
                  shown.map((rule) =>
                    h.li
                      .key(rule.id)
                      .class('drawer-row')
                      .children(
                        h.div.class('flex items-center justify-between gap-2').children(
                          h.span.class('font-medium text-[var(--heading)]').children(rule.name),
                          // In the words and tones the Alerts page and the bell use.
                          rule.enabled
                            ? StatusChip(h, STATE[rule.state].tone, STATE[rule.state].label)
                            : StatusChip(h, 'muted', 'Paused'),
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
      ],
    });
  },
});

const KEYS: ReadonlyArray<readonly [keys: ReadonlyArray<string>, what: string]> = [
  [[MOD, 'K'], 'Search pages, apps and actions'],
  [[MOD, 'B'], 'Fold or unfold the navigation'],
  [['/'], 'Search logs'],
  [[MOD, '↵'], 'Run a Logs Insights query'],
  [['↑', '↓'], 'Open the previous or next log line'],
  [['Esc'], 'Close details, a dialog or this drawer'],
];

export const HelpDrawer = Html.component({
  name: 'HelpDrawer',
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Null,
  message: DrawerMessage,
  events: DrawerEvents,
}).make({
  init: () => null,
  update: ($) => $.emit(DrawerEvents.RequestedClose()),
  view: (h) =>
    frame(h, {
      id: drawerId('help'),
      title: 'Help',
      open: h.props.open,
      body: [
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
                Link(h, '/llms.txt', { server: true }).attr('target', '_blank').children('/llms.txt'),
                ', then use the ',
                h.code.class('mono').children('plat'),
                ' CLI. Every view here has a URL they can open.',
              ),
          ),
      ],
    }),
});
