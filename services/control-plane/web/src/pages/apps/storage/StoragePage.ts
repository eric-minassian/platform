/**
 * A read-only look at an app stage's file stores: a store's files under a
 * prefix, a page at a time, with their sizes and dates and a short-lived
 * download link for each. Listings are flat (no folders on the server), so the
 * prefix is how you browse: the folders in a key narrow to that folder. The
 * store and prefix are in the URL, so a view can be linked to.
 */
import type { StoredObjectInfo } from '@ericminassian/platform-core';
import { absurd, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtBytes, fmtDateTime, fmtNum, relTime } from '#domain/format';
import { pageTitle, stageOf } from '../../../links.ts';
import { GetObjectUrl, ListObjects, ListStores, OpenUrl } from '../../../queries/data.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  Ghost,
  HeldRoom,
  IconButton,
  PageHeader,
  Panel,
  SkeletonText,
  StatusChip,
} from '../../../ui/parts.ts';
import { SearchForm } from '../../../ui/SearchForm.ts';

const StorageRoute = AppRoute.subset(['Storage']);
type StorageRoute = typeof StorageRoute.Type;

/**
 * What the file list showed last time, by stage, store and prefix: its files and whether Load more
 * was under them. Its next load draws as many rows, up to a few screens' (past those they're only
 * work, and nothing is under the list).
 */
const Listed = Schema.Struct({ rows: Schema.Finite, more: Schema.Boolean });
type Listed = typeof Listed.Type;
const listedMemory = stageMemory('files', Listed);
// The store and prefix the URL names (none: the first store), so the key is the same before and
// after the stores are read.
const listedKey = (route: StorageRoute) =>
  `${route.params.app}/${stageOf(route)}/${route.search.store ?? ''}/${route.search.prefix ?? ''}`;
const MOST_ROWS_LOADING = 40;

const RememberListed = Command.make(
  'RememberFiles',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

const StorageMessage = UiSchema.TaggedEnum({
  PickedStore: { store: Schema.String },
  AppliedPrefix: { prefix: Schema.String },
  ClickedMore: {},
  ClickedDownload: { key: Schema.String },
  GotUrl: { url: Schema.String },
  FailedUrl: { reason: Schema.String },
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedObjects: {},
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
  model: Schema.Struct({
    /** What this browser remembers the list showing (`key`: its stage, store and prefix). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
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
      onChange: () => StorageMessage.ChangedObjects(),
    },
  },
}).make({
  // What the list showed last time, read before the first paint so its loading rows are as many.
  init: ({ props }) => {
    const key = listedKey(props.route);
    const listed = listedMemory.read(key);
    return { remembered: listed === null ? null : { key, listed } };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', listedKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => StorageMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
  ],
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
      case 'ReadRemembered':
        return message.listed === null || $.model.remembered?.key === message.key
          ? $.model
          : $.evolve({ remembered: { key: message.key, listed: message.listed } });
      // A load's first page: how many files it lists, and whether Load more is under them.
      case 'ChangedObjects': {
        const objects = $.queries.objects;
        if (!AsyncResult.isSuccess(objects) || objects.waiting) return $.model;
        const key = listedKey(route);
        const listed = { rows: objects.value.items.length, more: objects.value.more._tag !== 'End' };
        const was = $.model.remembered;
        return was?.key === key && was.listed.rows === listed.rows && was.listed.more === listed.more
          ? $.model
          : $.evolve({ remembered: { key, listed } }).run(
              RememberListed.make({ key, listed }).pipe(Command.asNoop),
            );
      }
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Storage', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const remembered = model.remembered?.key === listedKey(route) ? model.remembered.listed : null;
    const header = PageHeader(h, {
      title: 'Storage',
      description: `Read-only view of ${stage}'s file stores.`,
    });
    const result = h.queries.stores;
    const prefix = route.search.prefix ?? '';
    if (AsyncResult.isInitial(result)) {
      // The store's card as it will be, its name and count still to come.
      return Page(h, {
        children: [
          header,
          Panel(h, {
            title: null,
            label: 'Storage',
            description: null,
            flush: true,
            actions: [prefixField(h, route)],
            children: [
              prefix === '' ? null : prefixPath(h, route, prefix),
              filesLoading(h, remembered, prefix),
            ],
          }),
        ],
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
              ErrorState(h, {
                key: 'error',
                props: { title: "Couldn't load the stores", ...(failure === undefined ? {} : { failure }) },
              }),
            ],
          }).key('failed'),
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
                icon: 'folder',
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
          }).key('empty'),
        ],
      });
    }
    const store = stores.includes(route.search.store ?? '') ? route.search.store! : stores[0]!;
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
            ? null
            : // A failed read has no count: its line, blank, so the card keeps its height.
              AsyncResult.isFailure(objects)
              ? '\u200b'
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
            prefixField(h, route),
          ],
          children: [
            prefix === '' ? null : prefixPath(h, route, prefix),
            AsyncResult.isInitial(objects)
              ? filesLoading(h, remembered, prefix)
              : // A list that couldn't be read isn't known to be empty: its failure, in the room it
                // took while it was read, not its empty state.
                AsyncResult.isFailure(objects)
                ? HeldRoom(
                    h,
                    [filesLoading(h, remembered, prefix)],
                    [
                      ErrorState(h, {
                        key: 'error:objects',
                        props: {
                          title: "Couldn't load the files",
                          inline: true,
                          ...(failureOf(objects) === undefined ? {} : { failure: failureOf(objects)! }),
                        },
                      }),
                    ],
                  )
                : listed.length === 0
                  ? EmptyState(h, {
                      icon: 'folder',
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
                  more?._tag === 'Failed'
                    ? // As tall as Load more, so the footer keeps its height.
                      h.div.class('flex min-h-7 items-center').children(
                        ErrorState(h, {
                          key: 'error:more',
                          props: {
                            title: "Couldn't load more files",
                            inline: true,
                            flush: true,
                            own: true,
                            failure: more.error,
                          },
                          onEmit: { Retried: () => StorageMessage.ClickedMore() },
                        }),
                      )
                    : Button(h, { size: 's', disabled: more?._tag === 'Loading' })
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

/**
 * The key prefix to list under. Keyed by the store the URL names (none for the first), not the one
 * shown, so the field is the same one before and after the stores are read.
 */
const prefixField = (h: Html.H<Msg>, route: StorageRoute) => {
  const prefix = route.search.prefix ?? '';
  return h.div.class('w-64 max-sm:w-full').children(
    SearchForm(h, {
      key: `prefix:${route.search.store ?? ''}:${prefix}`,
      props: {
        value: prefix,
        label: 'Key prefix',
        noun: 'prefix',
        placeholder: 'Key prefix, e.g. uploads/',
        mono: true,
      },
      onEmit: { Applied: ({ value }) => StorageMessage.AppliedPrefix({ prefix: value }) },
    }),
  );
};

/**
 * The files' columns, set by their headings (`table-fixed`): a size, a "23h ago" and Download each
 * fit theirs, and the key takes the rest, cut short where it must. The table is as wide as its card
 * and its columns the same, loading or loaded, whatever the keys.
 */
const FILES_TABLE = 'tbl table-fixed';
const KEY_COLUMN = 'overflow-hidden';
const SIZE_COLUMN = 'w-[4.5rem]';
const MODIFIED_COLUMN = 'w-20';
const DOWNLOAD_COLUMN = 'w-14';

const LOADING_KEYS = ['uploads/avatar.png', 'exports/2026-12.csv', 'uploads/cover.jpg', 'notes.txt'];

/**
 * The files while they're read: their table, headings and all, with rows in the elements loaded
 * ones draw (shimmers for their words, Download unseen under its own), as many as the list showed
 * last time, and Load more's bar when there was more. An empty list last time: its state's room.
 */
const filesLoading = (h: Html.H<Msg>, listed: Listed | null, prefix: string) =>
  listed?.rows === 0
    ? EmptyLoading(h, { body: prefix !== '' })
    : h.div
        .attr('aria-busy', 'true')
        .children(
          h.table
            .class(FILES_TABLE)
            .children(
              h.thead.children(
                h.tr.children(
                  h.th.attr('scope', 'col').children('Key'),
                  h.th.class(SIZE_COLUMN).attrs({ scope: 'col', 'data-numeric': '' }).children('Size'),
                  h.th
                    .class(MODIFIED_COLUMN)
                    .attrs({ scope: 'col', 'data-numeric': '' })
                    .children('Modified'),
                  h.th
                    .class(DOWNLOAD_COLUMN)
                    .attr('scope', 'col')
                    .children(h.span.class('sr-only').children('Download')),
                ),
              ),
              h.tbody.children(
                Array.from({ length: Math.min(listed?.rows ?? 6, MOST_ROWS_LOADING) }, (_, i) =>
                  h.tr
                    .key(String(i))
                    .children(
                      h.td
                        .class(KEY_COLUMN)
                        .children(
                          h.span
                            .class('mono flex min-w-0 items-baseline')
                            .children(
                              h.span
                                .class('truncate')
                                .children(SkeletonText(h, LOADING_KEYS[i % LOADING_KEYS.length]!)),
                            ),
                        ),
                      h.td.attr('data-numeric', '').children(SkeletonText(h, '12.4 KB')),
                      h.td.attr('data-numeric', '').children(SkeletonText(h, '3d ago')),
                      h.td
                        .class('py-0 text-right')
                        .children(
                          Ghost(h, 'rounded-(--radius-control)', [
                            IconButton(h, { icon: 'download', label: 'Download', size: 's' }),
                          ]),
                        ),
                    ),
                ),
              ),
            ),
          listed?.more === true
            ? h.div
                .class('border-t border-[var(--divider-2)] px-4 py-2.5')
                .children(
                  Ghost(h, 'rounded-(--radius-control)', [Button(h, { size: 's' }).children('Load more')]),
                )
            : null,
        );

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
    .class(FILES_TABLE)
    .attr('aria-label', 'Files')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Key'),
          h.th.class(SIZE_COLUMN).attrs({ scope: 'col', 'data-numeric': '' }).children('Size'),
          h.th.class(MODIFIED_COLUMN).attrs({ scope: 'col', 'data-numeric': '' }).children('Modified'),
          h.th
            .class(DOWNLOAD_COLUMN)
            .attr('scope', 'col')
            .children(h.span.class('sr-only').children('Download')),
        ),
      ),
      h.tbody.children(
        objects.map((o) =>
          h.tr.key(o.key).children(
            h.td.class(KEY_COLUMN).children(keyPath(h, route, o.key, prefix)),
            h.td.class('whitespace-nowrap').attr('data-numeric', '').children(fmtBytes(o.size)),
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
              .class('py-0 text-right')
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
