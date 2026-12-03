/**
 * A read-only look at an app stage's file stores: a store's files under a
 * prefix, a page at a time, with their sizes and dates and a short-lived
 * download link for each. Listings are flat (no folders on the server), so the
 * prefix is how you browse: the folders in a key narrow to that folder. The
 * store and prefix are in the URL, so a view can be linked to.
 */
import type { StoredObjectInfo } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtBytes, fmtDateTime, fmtNum, relTime } from '#domain/format';
import { pageTitle, stageOf } from '../../../links.ts';
import { GetObjectUrl, ListObjects, ListStores, OpenUrl } from '../../../queries/data.ts';
import { AppRoute } from '../../../routes.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyState,
  IconButton,
  PageHeader,
  Panel,
  Skeleton,
  StatusChip,
} from '../../../ui/parts.ts';
import { SearchForm } from '../../../ui/SearchForm.ts';

const StorageRoute = AppRoute.subset(['Storage']);
type StorageRoute = typeof StorageRoute.Type;

const StorageMessage = UiSchema.TaggedEnum({
  PickedStore: { store: Schema.String },
  AppliedPrefix: { prefix: Schema.String },
  ClickedMore: {},
  ClickedDownload: { key: Schema.String },
  GotUrl: { url: Schema.String },
  FailedUrl: { reason: Schema.String },
});
type Msg = typeof StorageMessage.Type;

/** A link to the listing under `prefix`, keeping the store and the rest of the URL. */
const prefixHref = (route: StorageRoute, prefix: string) =>
  AppRoute.Storage.href({
    params: route.params,
    search: { ...route.search, prefix: prefix === '' ? undefined : prefix },
  });

export const StoragePage = Html.component({
  name: 'StoragePage',
  props: Schema.Struct({ route: StorageRoute }),
  model: Schema.Null,
  message: StorageMessage,
  queries: {
    stores: {
      query: ListStores,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    objects: {
      query: ListObjects,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.stores)) return undefined;
        const stores = queries.stores.value.stores;
        const store = stores.includes(props.route.search.store ?? '') ? props.route.search.store : stores[0];
        const prefix = props.route.search.prefix;
        return store === undefined
          ? undefined
          : {
              app: props.route.params.app,
              stage: stageOf(props.route),
              store,
              ...(prefix === undefined || prefix === '' ? {} : { prefix }),
            };
      },
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const route = $.props.route;
    switch (message._tag) {
      case 'PickedStore':
        return $.run(
          Router.patchSearch(
            StorageRoute,
            route,
            { store: message.store, prefix: undefined },
            { history: 'push' },
          ).pipe(Command.asNoop),
        );
      case 'AppliedPrefix':
        return $.run(
          Router.patchSearch(
            StorageRoute,
            route,
            { prefix: message.prefix === '' ? undefined : message.prefix },
            { history: 'push' },
          ).pipe(Command.asNoop),
        );
      case 'ClickedMore':
        return $.loadMore('objects');
      case 'ClickedDownload': {
        const stores = AsyncResult.isSuccess($.queries.stores) ? $.queries.stores.value.stores : [];
        const store = stores.includes(route.search.store ?? '') ? route.search.store : stores[0];
        if (store === undefined) return $.model;
        return $.run(
          GetObjectUrl.make({ app: route.params.app, stage: stageOf(route), store, key: message.key }).pipe(
            Command.match({
              onSuccess: ({ url }) => StorageMessage.GotUrl({ url }),
              onFailure: (failure) => StorageMessage.FailedUrl({ reason: failureMessage(failure) }),
            }),
          ),
        );
      }
      case 'GotUrl':
        return $.run(OpenUrl.make({ url: message.url }).pipe(Command.asNoop));
      case 'FailedUrl':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: 'download', title: message.reason, type: 'error' },
        });
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Storage', props.route))],
  view: (h) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const header = PageHeader(h, {
      title: 'Storage',
      description: `Read-only view of ${stage}'s file stores.`,
    });
    const result = h.queries.stores;
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [header, Panel(h, { label: 'Storage', children: [Skeleton(h, 'h-40 w-full')] })],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Storage',
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "The stores couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    const { stores, public: served } = result.value;
    if (stores.length === 0) {
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Storage',
            children: [
              EmptyState(h, {
                title: `No storage on ${stage}`,
                children: [
                  'Declare a store under ',
                  h.code.class('mono').children('storage'),
                  ' in ',
                  h.code.class('mono').children('plat.config.ts'),
                  ' to keep files.',
                ],
              }),
            ],
          }),
        ],
      });
    }
    const store = stores.includes(route.search.store ?? '') ? route.search.store! : stores[0]!;
    const prefix = route.search.prefix ?? '';
    const objects = h.queries.objects;
    const listed = AsyncResult.isSuccess(objects) ? objects.value.items : [];
    const more = AsyncResult.isSuccess(objects) ? objects.value.more : undefined;
    const hasMore = more !== undefined && more._tag !== 'End';
    const bytes = listed.reduce((n, o) => n + o.size, 0);
    return Page(h, {
      children: [
        header,
        Panel(h, {
          title: store,
          description: AsyncResult.isInitial(objects)
            ? undefined
            : `${hasMore ? 'First ' : ''}${fmtNum(listed.length)} ${listed.length === 1 ? 'file' : 'files'}, ${fmtBytes(bytes)}`,
          flush: true,
          dimmed: AsyncResult.isSuccess(objects) && objects.waiting && !hasMore,
          actions: [
            // The edge serves these to anyone with the URL.
            served.includes(store) ? StatusChip(h, 'info', 'Public') : null,
            stores.length > 1
              ? MenuButton(h, {
                  key: 'store',
                  props: {
                    entries: stores.map((s) => ({
                      value: s,
                      label: s,
                      selected: s === store,
                      ...(served.includes(s) ? { detail: 'public' } : {}),
                    })),
                    text: store,
                    label: 'Store',
                    look: 'picker',
                    align: 'end',
                  },
                  onEmit: { Picked: ({ value }) => StorageMessage.PickedStore({ store: value }) },
                })
              : null,
            h.div.class('w-64 max-sm:w-full').children(
              SearchForm(h, {
                key: `prefix:${store}:${prefix}`,
                props: {
                  value: prefix,
                  label: 'Key prefix',
                  noun: 'prefix',
                  placeholder: 'Key prefix, e.g. uploads/',
                  mono: true,
                },
                onEmit: { Applied: ({ value }) => StorageMessage.AppliedPrefix({ prefix: value }) },
              }),
            ),
          ],
          children: [
            prefix === '' ? null : prefixPath(h, route, prefix),
            AsyncResult.isFailure(objects) && listed.length === 0
              ? h.p
                  .class('t-secondary px-4 pb-4')
                  .attr('role', 'alert')
                  .children(
                    failureOf(objects) === undefined
                      ? "The files couldn't be read."
                      : failureMessage(failureOf(objects)!),
                  )
              : null,
            AsyncResult.isInitial(objects)
              ? h.div
                  .class('grid gap-3 p-4')
                  .attr('aria-busy', 'true')
                  .children(Array.from({ length: 6 }, (_, i) => Skeleton(h, 'h-5 w-full').key(String(i))))
              : listed.length === 0
                ? EmptyState(h, {
                    title: prefix === '' ? 'No files yet' : 'No files under this prefix',
                    children:
                      prefix === ''
                        ? []
                        : [
                            'Nothing in ',
                            h.code.class('mono').children(store),
                            ' starts with ',
                            h.code.class('mono').children(prefix),
                            '.',
                          ],
                  })
                : objectsTable(h, route, prefix, listed),
            hasMore
              ? h.div.class('border-t border-[var(--divider-2)] px-4 py-2.5').children(
                  Button(h, { size: 's', disabled: more?._tag === 'Loading' })
                    .on('click', StorageMessage.ClickedMore())
                    .children(more?._tag === 'Loading' ? 'Loading…' : 'Load more'),
                )
              : null,
          ],
        }),
      ],
    });
  },
});

/** The prefix as a path: each folder in it narrows back out to that folder. */
const prefixPath = (h: Html.H<Msg>, route: StorageRoute, prefix: string) => {
  const parts = prefix.split('/');
  return h.nav
    .class('prefix-path')
    .attr('aria-label', 'Prefix')
    .children(
      h.a
        .class('link')
        .attrs({ href: prefixHref(route, ''), 'data-plain': '' })
        .children('all files'),
      parts.flatMap((part, i) => {
        if (part === '' && i === parts.length - 1) return [];
        const to = `${parts.slice(0, i + 1).join('/')}${i < parts.length - 1 ? '/' : ''}`;
        const current = i >= parts.length - 2 && to === prefix;
        return [
          h.span.key(`sep:${to}`).class('t-secondary').children('/'),
          current
            ? h.span.key(to).attr('aria-current', 'location').children(part)
            : h.a
                .key(to)
                .class('link')
                .attrs({ href: prefixHref(route, to), 'data-plain': '' })
                .children(part),
        ];
      }),
    );
};

/** A key below the prefix, its folders links that narrow the listing to them. */
const keyPath = (h: Html.H<Msg>, route: StorageRoute, key: string, prefix: string) => {
  const rest = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  const base = key.startsWith(prefix) ? prefix : '';
  const parts = rest.split('/');
  const name = parts.pop() ?? '';
  return h.span.class('mono flex min-w-0 items-baseline').children(
    parts.flatMap((folder, i) => {
      const to = `${base}${parts.slice(0, i + 1).join('/')}/`;
      return [
        h.a
          .key(to)
          .class('link shrink-0')
          .attrs({ href: prefixHref(route, to), 'data-plain': '' })
          .children(folder),
        h.span.key(`sep:${to}`).class('t-secondary').children('/'),
      ];
    }),
    h.span.class('truncate').children(name),
  );
};

const objectsTable = (
  h: Html.H<Msg>,
  route: StorageRoute,
  prefix: string,
  objects: ReadonlyArray<StoredObjectInfo>,
) =>
  h.table
    .class('tbl')
    .attr('aria-label', 'Files')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Key'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Size'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Modified'),
          h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Download')),
        ),
      ),
      h.tbody.children(
        objects.map((o) =>
          h.tr.key(o.key).children(
            h.td.class('max-w-[40rem]').children(keyPath(h, route, o.key, prefix)),
            h.td.attr('data-numeric', '').children(fmtBytes(o.size)),
            h.td.attr('data-numeric', '').children(
              o.lastModified === undefined
                ? '—'
                : h.time
                    .class('whitespace-nowrap')
                    .attrs({
                      datetime: o.lastModified,
                      title: `${fmtDateTime(o.lastModified)} (${o.lastModified})`,
                    })
                    .children(relTime(o.lastModified)),
            ),
            h.td
              .class('w-0 py-0 text-right')
              .children(
                IconButton(h, { icon: 'download', label: `Download ${o.key}`, size: 's' }).on(
                  'click',
                  StorageMessage.ClickedDownload({ key: o.key }),
                ),
              ),
          ),
        ),
      ),
    );
