/**
 * The navigation's pickers: which app (any app, landing on the same page)
 * and which of its stages (the same page and filters). Both are menus of links.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { groupByOrg, isProtected, statusText, statusTone } from '#domain/status';
import { appsHref, hereOf, otherAppHref, stageOf, withStage } from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { AppPageRoute } from '../routes.ts';
import { MenuButton, type MenuEntry } from '../ui/MenuButton.ts';

const PickerMessage = UiSchema.TaggedEnum({ PickedEntry: {} });
export const PickerEvents = UiSchema.TaggedEnum({ Navigated: {} });

export const AppPicker = Html.component({
  name: 'AppPicker',
  props: Schema.Struct({ route: AppPageRoute }),
  model: Schema.Null,
  message: PickerMessage,
  events: PickerEvents,
  queries: { apps: { query: ListApps, args: () => ({}) } },
}).make({
  init: () => null,
  update: ($) => $.emit(PickerEvents.Navigated()),
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const here = hereOf(route);
    const apps = AsyncResult.isSuccess(h.queries.apps)
      ? h.queries.apps.value.toSorted((a, b) =>
          a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
        )
      : [];
    const groups = groupByOrg(apps);
    const entries: MenuEntry[] = [
      ...groups.flatMap((group) =>
        group.apps.map((a): MenuEntry => ({
          value: `app:${a.app.name}`,
          label: a.app.name,
          href: otherAppHref(route, AppName.make(a.app.name), here),
          ...(group.org === undefined ? {} : { group: group.org }),
          ...(a.app.name === app ? { selected: true } : {}),
        })),
      ),
      {
        value: 'all',
        label: 'All apps',
        href: appsHref({ time: here.time }),
        icon: 'grid-view',
        separated: true,
      },
    ];
    return MenuButton(h, {
      props: { entries, text: app, label: `App: ${app}. Switch app`, look: 'picker' },
      onEmit: { Picked: () => PickerMessage.PickedEntry() },
    });
  },
});

export const StagePicker = Html.component({
  name: 'StagePicker',
  props: Schema.Struct({ route: AppPageRoute }),
  model: Schema.Null,
  message: PickerMessage,
  events: PickerEvents,
  queries: { summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) } },
}).make({
  init: () => null,
  update: ($) => $.emit(PickerEvents.Navigated()),
  view: (h) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const stages = (summary?.stages ?? []).filter((s) => s.status !== 'destroyed');
    const current = stages.find((s) => s.stage === stage);
    const locked = isProtected(summary?.app, stage);
    const entries: MenuEntry[] = stages.map((s) => ({
      value: `stage:${s.stage}`,
      label: s.stage,
      href: withStage(route, StageName.make(s.stage)),
      detail:
        s.currentDeployment === undefined
          ? statusText(s.status)
          : s.status === 'active'
            ? 'Live'
            : statusText(s.status),
      detailTone:
        s.currentDeployment === undefined ? 'muted' : statusTone(s.status === 'active' ? 'live' : s.status),
      ...(s.preview ? { badge: 'Preview' } : {}),
      ...(isProtected(summary?.app, s.stage) ? { locked: true } : {}),
      ...(s.stage === stage ? { selected: true } : {}),
    }));
    // The trigger says how the stage is, as its entry does: Live, Deploying, Failed.
    const status =
      current === undefined
        ? undefined
        : current.currentDeployment === undefined
          ? { text: statusText(current.status), tone: 'muted' as const }
          : {
              text: current.status === 'active' ? 'Live' : statusText(current.status),
              tone: statusTone(current.status === 'active' ? 'live' : current.status),
            };
    return MenuButton(h, {
      props: {
        entries,
        text: stage,
        ...(status === undefined ? {} : { status }),
        label: `Stage: ${stage}${locked ? ' (protected)' : ''}${current?.preview ? ', preview' : ''}. Switch stage`,
        look: 'picker',
        heading: `${route.params.app} stages`,
      },
      onEmit: { Picked: () => PickerMessage.PickedEntry() },
    });
  },
});
