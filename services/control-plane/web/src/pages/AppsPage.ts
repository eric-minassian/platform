/**
 * Every app you can open, by org: what's live on its prod, its traffic and what needs attention.
 * The filter, the order, the look (cards or rows) and the org it's narrowed to (`?org=`) are in the
 * address; the look picked last is how the next visit opens.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { AppList, AppSort } from '../features/apps/AppList.ts';
import { NewApp } from '../features/apps/NewApp.ts';
import { ListApps } from '../queries/apps.ts';
import { DataLive } from '../queries/data.ts';
import { ObserveLive } from '../queries/observe.ts';
import { stageMemory } from '../queries/remembered.ts';
import { SecretsLive } from '../queries/secrets.ts';
import { SettingsLive } from '../queries/settings.ts';
import { AppRoute } from '../routes.ts';
import { FilterChip, FilterField, Segments } from '../ui/Filters.ts';
import { IndexTools } from '../ui/IndexTable.ts';
import { MenuButton } from '../ui/MenuButton.ts';
import { Page } from '../ui/Page.ts';

const AppsRoute = AppRoute.subset(['Apps']);

const Look = Schema.Literals(['grid', 'list']);
type Look = typeof Look.Type;

const lookMemory = stageMemory('apps-look', Look);
const RememberLook = Command.make('RememberAppsLook', { args: { look: Look } }, ({ look }) =>
  lookMemory.write('', look),
);

const SORT_LABEL: Readonly<Record<AppSort, string>> = {
  deployed: 'Last deployed',
  name: 'Name',
  cost: 'Cost',
};

const AppsMessage = UiSchema.TaggedEnum({
  EditedFilter: { value: Schema.String },
  PickedSort: { sort: AppSort },
  PickedLook: { look: Look },
  ClearedOrg: {},
  ClearedFilters: {},
  ClosedNew: {},
});

export const AppsPage = Html.component({
  name: 'AppsPage',
  props: Schema.Struct({ route: AppsRoute }),
  model: Schema.Struct({ look: Look }),
  message: AppsMessage,
  queries: { apps: { query: ListApps, args: () => ({}) } },
})
  .make({
    init: () => ({ look: lookMemory.read('') ?? 'grid' }),
    update: ($, message) => {
      const { route } = $.props;
      const patch = (search: Partial<typeof route.search>) =>
        Router.patchSearch(AppsRoute, route, search, { history: 'replace' }).pipe(Command.asNoop);
      return AppsMessage.match(message, {
        EditedFilter: ({ value }) => $.run(patch({ q: value === '' ? undefined : value })),
        PickedSort: ({ sort }) => $.run(patch({ sort: sort === 'deployed' ? undefined : sort })),
        PickedLook: ({ look }) =>
          $.evolve({ look }).run(
            patch({ view: undefined }),
            RememberLook.make({ look }).pipe(Command.asNoop),
          ),
        ClearedOrg: () => $.run(patch({ org: undefined })),
        ClearedFilters: () => $.run(patch({ q: undefined, org: undefined })),
        ClosedNew: () => (route.search.new === undefined ? $.model : $.run(patch({ new: undefined }))),
      });
    },
    head: () => [Head.title('Apps')],
    view: (h, model) => {
      const { route } = h.props;
      const { org, q = '', sort = 'deployed', view = model.look } = route.search;
      const { apps } = h.queries;
      // Nothing to narrow or order: the list's own empty state has the one thing to do.
      const none = AsyncResult.isSuccess(apps) && apps.value.length === 0;
      return Page(h, {
        title: 'Apps',
        children: [
          none
            ? null
            : IndexTools(h, {
                children: [
                  FilterField(h, {
                    label: 'Filter apps',
                    value: q,
                    onInput: (value) => AppsMessage.EditedFilter({ value }),
                  }),
                  org === undefined
                    ? null
                    : FilterChip(h, { field: 'Org', value: org, onRemove: AppsMessage.ClearedOrg() }),
                  MenuButton(h, {
                    key: 'sort',
                    props: {
                      look: 'button',
                      size: 's',
                      icon: 'arrow-down-wide-narrow',
                      text: SORT_LABEL[sort],
                      label: `Sort by: ${SORT_LABEL[sort]}`,
                      heading: 'Sort by',
                      entries: AppSort.literals.map((value) => ({
                        value,
                        label: SORT_LABEL[value],
                        selected: value === sort,
                      })),
                    },
                    onEmit: {
                      Picked: ({ value }) => AppsMessage.PickedSort({ sort: AppSort.make(value as AppSort) }),
                    },
                  }),
                ],
                end: [
                  Segments(h, {
                    label: 'View',
                    value: view,
                    choices: [
                      { value: 'grid', label: 'Cards', icon: 'layout-grid', bare: true },
                      { value: 'list', label: 'List', icon: 'layout-list', bare: true },
                    ],
                    onPick: (look) => AppsMessage.PickedLook({ look }),
                  }),
                  NewApp(h, {
                    key: 'new',
                    props: { primary: true, asked: route.search.new === true },
                    onEmit: { Closed: () => AppsMessage.ClosedNew() },
                  }),
                ],
              }).class('apps-tools'),
          AppList(h, {
            key: 'list',
            props: { route, ...(org === undefined ? {} : { org }), q, sort, view, grouped: true },
            onEmit: { RequestedClear: () => AppsMessage.ClearedFilters() },
          }),
        ],
      });
    },
  })
  .pipe(Component.provide([DataLive, ObserveLive, SecretsLive, SettingsLive]));
