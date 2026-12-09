/**
 * A read-only look at an app stage's table: its collections with sampled item
 * counts, and a collection's items a page at a time, optionally within one
 * partition. An item opens in the split panel with its key and whole record,
 * either copied with a press. The collection and partition are in the URL, so
 * a view can be linked to.
 */
import { isEnvelope } from '@ericminassian/platform-core';
import { absurd, Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Mount, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureOf } from '#domain/errors';
import { fmtNum, momentFormat } from '#domain/format';
import { pageTitle, stageOf } from '../../../links.ts';
import { type Item, itemKey, ListCollections, ListItems } from '../../../queries/data.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Badge,
  Button,
  EmptyLoading,
  EmptyState,
  Ghost,
  HeldRoom,
  IconButton,
  KeyValues,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
} from '../../../ui/parts.ts';
import { Row } from '../../../ui/rows.ts';
import { SearchForm } from '../../../ui/SearchForm.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';

const DatabaseRoute = AppRoute.subset(['Database']);
type DatabaseRoute = typeof DatabaseRoute.Type;

/** Columns shown in the table; the split panel shows the rest. */
const MAX_COLUMNS = 6;

/** The first fields in the order items have them, up to `MAX_COLUMNS`. */
const fieldsOf = (rows: ReadonlyArray<Item>): ReadonlyArray<string> => {
  const fields: Array<string> = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (key === '_key' || fields.includes(key)) continue;
      fields.push(key);
      if (fields.length === MAX_COLUMNS) return fields;
    }
  }
  return fields;
};

/** A moment with its time, as JSON and DynamoDB items hold one: `2026-11-28T16:17:00.000Z`. */
const ISO_MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
/** An identifier rather than words: `src_12`, `user-7f3a`, a UUID or a ULID. */
const IDENTIFIER = /^[A-Za-z0-9]+([_:.-][A-Za-z0-9]+)+$|^[0-9A-HJKMNP-TV-Z]{26}$/;
const KEY_FIELD = /^(id|pk|sk|key)$|(_id|Id|_key|Key)$/;

/** How a column's values read: keys in mono, moments as dates, the rest as they are. */
type FieldKind = 'key' | 'moment' | 'value';

const kindOf = (field: string, present: ReadonlyArray<unknown>): FieldKind => {
  if (present.length > 0 && present.every((v) => typeof v === 'string' && ISO_MOMENT.test(v)))
    return 'moment';
  if (KEY_FIELD.test(field)) return 'key';
  if (present.length > 0 && present.every((v) => typeof v === 'string' && IDENTIFIER.test(v))) return 'key';
  return 'value';
};

/**
 * A value an `e2ee` app's browsers sealed (core `isEnvelope`): ciphertext only the user's key opens,
 * which says nothing to anyone here.
 */
const isSealed = (v: unknown): v is string => typeof v === 'string' && isEnvelope(v);

/** What names an item: its value of the table's first field, the way the table shows it. */
const nameOf = (item: Item, field: string | undefined): string => {
  const first = field === undefined ? undefined : item[field];
  if (isSealed(first)) return 'sealed item';
  if (typeof first === 'string' || typeof first === 'number' || typeof first === 'boolean')
    return String(first);
  return first === undefined || first === null ? 'item' : JSON.stringify(first);
};

/** An item's own record: everything but `_key`, which the API adds. */
const recordOf = (item: Item): Item => Object.fromEntries(Object.entries(item).filter(([k]) => k !== '_key'));

/**
 * The items' columns as they were drawn: each one's width (the last is Open's), and the width of
 * the scroller they were drawn in. A field's values set its column, so only this can say how wide
 * it will be.
 */
const Drawn = Schema.Struct({ room: Schema.Finite, widths: Schema.Array(Schema.Finite) });
type Drawn = typeof Drawn.Type;

/**
 * What the page showed last time, by stage, collection and partition: the collections, the items
 * and their columns, and whether Load more was under them. Its next load draws as many, the items
 * up to a few screens' (past those they're only work, and nothing is under them), and the columns
 * as they were drawn when its scroller is as wide.
 */
const Listed = Schema.Struct({
  collections: Schema.Finite,
  rows: Schema.Finite,
  columns: Schema.Finite,
  more: Schema.Boolean,
  drawn: Schema.optional(Drawn),
});
type Listed = typeof Listed.Type;
const listedMemory = stageMemory('items', Listed);
// The collection and partition the URL names (none: the first collection), so the key is the same
// before and after the collections are read.
const listedKey = (route: DatabaseRoute) =>
  `${route.params.app}/${stageOf(route)}/${route.search.collection ?? ''}/${route.search.partition ?? ''}`;
const MOST_ROWS_LOADING = 40;

const sameDrawn = (a: Drawn | undefined, b: Drawn | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : a.room === b.room &&
      a.widths.length === b.widths.length &&
      a.widths.every((w, i) => Math.abs(w - b.widths[i]!) < 0.5);

const sameListed = (a: Listed, b: Listed) =>
  a.collections === b.collections &&
  a.rows === b.rows &&
  a.columns === b.columns &&
  a.more === b.more &&
  sameDrawn(a.drawn, b.drawn);

/**
 * The items' columns as drawn, measured once the table is in and again when its scroller's width
 * or what it lists (`shape`) changes.
 */
const MeasureColumns = Mount.makeStream(
  'MeasureColumns',
  { args: { shape: Schema.String } },
  (scroller: HTMLElement, _initial, changes) =>
    Stream.callback<Drawn>((queue) =>
      Effect.gen(function* () {
        const measure = () =>
          Queue.offerUnsafe(queue, {
            room: scroller.clientWidth,
            widths: [...scroller.querySelectorAll<HTMLElement>(':scope > table > thead > tr > th')].map(
              (th) => Math.round(th.getBoundingClientRect().width * 100) / 100,
            ),
          });
        let pending = 0;
        const later = () => {
          if (pending === 0) {
            pending = requestAnimationFrame(() => {
              pending = 0;
              measure();
            });
          }
        };
        measure();
        const observer = new ResizeObserver(later);
        observer.observe(scroller);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer.disconnect();
            cancelAnimationFrame(pending);
          }),
        );
        yield* Stream.runForEach(changes, () => Effect.sync(later)).pipe(Effect.forkScoped);
      }),
    ),
);

/**
 * The columns as they were drawn, on the loading table, when its scroller is as wide as it was: set
 * as the table is committed, before it's painted. Elsewhere (another screen, the panel open) the
 * loading table keeps its own.
 */
const HoldColumns = Mount.make(
  'HoldColumns',
  { args: { drawn: Drawn } },
  (scroller: HTMLElement, { drawn }) =>
    Effect.sync(() => {
      const table = scroller.querySelector<HTMLElement>(':scope > table');
      const heads = scroller.querySelectorAll<HTMLElement>(':scope > table > thead > tr > th');
      if (
        table === null ||
        Math.abs(scroller.clientWidth - drawn.room) > 0.5 ||
        heads.length !== drawn.widths.length
      )
        return Component.noop;
      table.style.tableLayout = 'fixed';
      table.style.width = `${drawn.widths.reduce((sum, w) => sum + w, 0)}px`;
      heads.forEach((th, i) => {
        th.style.width = `${drawn.widths[i]}px`;
      });
      return Component.noop;
    }),
);

const RememberListed = Command.make(
  'RememberItems',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

const DatabaseMessage = UiSchema.TaggedEnum({
  AppliedPartition: { partition: Schema.String },
  ClickedMore: {},
  ClickedItem: { key: Schema.String },
  ClosedItem: {},
  ClickedCopy: { text: Schema.String, what: Schema.String },
  CompletedCopy: { ok: Schema.Boolean, what: Schema.String },
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedItems: {},
  MeasuredColumns: { drawn: Drawn },
});
type Msg = typeof DatabaseMessage.Type;

/** A row's identity: its table key, else its place in the list. */
const rowKey = (item: Item, index: number) => itemKey(item) ?? `#${index}`;

export const DatabasePage = Html.component({
  name: 'DatabasePage',
  props: Schema.Struct({ route: DatabaseRoute }),
  model: Schema.Struct({
    open: Schema.NullOr(Schema.String),
    /** What this browser remembers the page showing (`key`: its stage, collection and partition). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
  message: DatabaseMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    collections: {
      query: ListCollections,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    items: {
      query: ListItems,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.collections)) return undefined;
        const all = queries.collections.value.collections;
        const collection = all.find((c) => c.name === props.route.search.collection)?.name ?? all[0]?.name;
        const partition = props.route.search.partition;
        return collection === undefined
          ? undefined
          : {
              app: props.route.params.app,
              stage: stageOf(props.route),
              collection,
              ...(partition === undefined || partition === '' ? {} : { partition }),
            };
      },
      onChange: () => DatabaseMessage.ChangedItems(),
    },
  },
}).make({
  // What the page showed last time, read before the first paint so its loading state holds it.
  init: ({ props }) => {
    const key = listedKey(props.route);
    const listed = listedMemory.read(key);
    return { open: null, remembered: listed === null ? null : { key, listed } };
  },
  subscriptions: ({ props, model }) => [
    Subscription.make('remembered', listedKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => DatabaseMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
    ...(model.open === null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: DatabaseMessage.ClosedItem() }])]),
  ],
  update: ($, message) => {
    // What the page shows now: the collections, how many items and columns, whether there's more,
    // and the columns as drawn (`drawn`, measured; else as they were, while there are as many).
    const remember = (drawn: Drawn | undefined) => {
      const { collections, items } = $.queries;
      if (!AsyncResult.isSuccess(collections) || !AsyncResult.isSuccess(items) || items.waiting)
        return $.model;
      const key = listedKey($.props.route);
      const was = $.model.remembered?.key === key ? $.model.remembered.listed : null;
      const columns = fieldsOf(items.value.items).length;
      const kept = drawn ?? (was?.columns === columns ? was.drawn : undefined);
      const listed: Listed = {
        collections: collections.value.collections.length,
        rows: items.value.items.length,
        columns,
        more: items.value.more._tag !== 'End',
        ...(kept !== undefined && kept.widths.length === columns + 1 ? { drawn: kept } : {}),
      };
      return was !== null && sameListed(was, listed)
        ? $.model
        : $.evolve({ remembered: { key, listed } }).run(
            RememberListed.make({ key, listed }).pipe(Command.asNoop),
          );
    };
    switch (message._tag) {
      case 'AppliedPartition':
        return $.evolve({ open: null }).run(
          Router.patchSearch(
            DatabaseRoute,
            $.props.route,
            { partition: message.partition === '' ? undefined : message.partition },
            { history: 'push' },
          ).pipe(Command.asNoop),
        );
      case 'ClickedMore':
        return $.loadMore('items');
      case 'ClickedItem':
        return $.evolve({ open: message.key });
      case 'ClosedItem':
        return $.evolve({ open: null });
      case 'ClickedCopy':
        return $.run(
          CopyText.make({ text: message.text }).pipe(
            Command.map((ok) => DatabaseMessage.CompletedCopy({ ok, what: message.what })),
          ),
        );
      case 'CompletedCopy':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: message.ok
            ? { id: `copied:${message.what}`, title: `Copied ${message.what}`, type: 'success' }
            : { id: `copied:${message.what}`, title: "Couldn't copy to the clipboard", type: 'error' },
        });
      case 'ReadRemembered':
        return message.listed === null || $.model.remembered?.key === message.key
          ? $.model
          : $.evolve({ remembered: { key: message.key, listed: message.listed } });
      // A load's first page, and the columns once they're drawn.
      case 'ChangedItems':
        return remember(undefined);
      case 'MeasuredColumns':
        return remember(message.drawn);
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Database', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const header = PageHeader(h, { title: 'Database', description: `Read-only view of ${stage}'s table.` });
    const remembered = model.remembered?.key === listedKey(route) ? model.remembered.listed : null;
    const result = h.queries.collections;
    if (AsyncResult.isInitial(result)) {
      // The browser as it will be: the collections beside the open one's items, still to come.
      return Page(h, {
        children: [
          header,
          h.div.class('db-browser').children(
            collectionsPanel(h, [
              h.ul
                .class('db-collections')
                .attr('aria-busy', 'true')
                .children(
                  Array.from({ length: Math.max(1, remembered?.collections ?? 3) }, (_, i) =>
                    h.li
                      .key(String(i))
                      .class('flex h-[30px] items-center justify-between gap-3 px-2.5')
                      .children(
                        Skeleton(h, `h-3 ${['w-24', 'w-16', 'w-20'][i % 3]!}`),
                        Skeleton(h, 'h-3 w-6'),
                      ),
                  ),
                ),
            ]),
            Panel(h, {
              title: null,
              label: 'Items',
              description: null,
              flush: true,
              actions: [partitionField(h, route)],
              children: [itemsLoading(h, remembered, route.search.partition ?? '')],
            }).class('db-items'),
          ),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Database',
            children: [
              ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the collections",
                  ...(failure === undefined ? {} : { failure }),
                },
              }),
            ],
          }).key('failed'),
        ],
      });
    }
    const d = result.value;
    if (!d.database || d.collections.length === 0) {
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Database',
            children: [
              !d.database
                ? EmptyState(h, {
                    icon: 'database',
                    title: `No database on ${stage}`,
                    children: [
                      'Turn on ',
                      h.code.class('mono').children('db'),
                      ' in ',
                      h.code.class('mono').children('plat.config.ts'),
                      ' and deploy to give the app a table.',
                    ],
                  })
                : EmptyState(h, {
                    icon: 'database',
                    title: 'No data yet',
                    children: ['Collections appear once the app writes its first item.'],
                  }),
            ],
          }).key('empty'),
        ],
      });
    }
    const collection =
      d.collections.find((c) => c.name === route.search.collection)?.name ?? d.collections[0]!.name;
    const partition = route.search.partition ?? '';
    const items = h.queries.items;
    const rows = AsyncResult.isSuccess(items) ? items.value.items : [];
    const more = AsyncResult.isSuccess(items) ? items.value.more : undefined;
    const hasMore = more !== undefined && more._tag !== 'End';
    const fields = fieldsOf(rows);
    // A first read that failed says so, once: no count, and no claim that there's nothing.
    const failed = AsyncResult.isFailure(items) && rows.length === 0;
    const openIndex = model.open === null ? -1 : rows.findIndex((r, i) => rowKey(r, i) === model.open);
    const open = openIndex < 0 ? undefined : rows[openIndex];
    return Page(h, {
      children: [
        header,
        h.div.class('db-browser').children(
          collectionsPanel(h, [
            h.ul
              .class('db-collections')
              .attr('aria-label', 'Collections')
              .children(
                d.collections.map((c) =>
                  h.li.key(c.name).children(
                    h.a
                      .class('db-collection')
                      .attrs({
                        href: AppRoute.Database.href({
                          params: route.params,
                          search: { ...route.search, collection: c.name, partition: undefined },
                        }),
                        'aria-current': c.name === collection ? 'page' : undefined,
                      })
                      .children(
                        h.span.class('mono truncate').children(c.name),
                        h.span
                          .class('t-small t-secondary tabular')
                          .attr('title', 'Sampled; large collections are undercounted')
                          .children(fmtNum(c.sampled)),
                      ),
                  ),
                ),
              ),
          ]),
          Panel(h, {
            title: collection,
            description: AsyncResult.isInitial(items)
              ? null
              : failed
                ? // No count, but its line, blank, so the card keeps its height.
                  '\u200b'
                : `${hasMore ? 'First ' : ''}${fmtNum(rows.length)} ${rows.length === 1 ? 'item' : 'items'}`,
            flush: true,
            actions: [partitionField(h, route)],
            children: [
              AsyncResult.isInitial(items)
                ? itemsLoading(h, remembered, partition)
                : failed
                  ? // In the room the items took while they were read.
                    HeldRoom(
                      h,
                      [itemsLoading(h, remembered, partition)],
                      [
                        ErrorState(h, {
                          key: 'error:items',
                          props: {
                            title: "Couldn't load the items",
                            inline: true,
                            ...(failureOf(items) === undefined ? {} : { failure: failureOf(items)! }),
                          },
                        }),
                      ],
                    )
                  : rows.length === 0
                    ? EmptyState(h, {
                        icon: 'database',
                        title: partition === '' ? 'No items' : 'No items in this partition',
                        children:
                          partition === ''
                            ? []
                            : [
                                'Nothing in ',
                                h.code.class('mono').children(collection),
                                ' has the partition key ',
                                h.code.class('mono').children(partition),
                                '.',
                              ],
                      })
                    : itemsTable(h, rows, fields, model.open, momentFormat(h.reads.prefs.utc)),
              hasMore
                ? h.div.class('border-t border-[var(--divider-2)] px-4 py-2.5').children(
                    more?._tag === 'Failed'
                      ? // As tall as Load more, so the footer keeps its height.
                        h.div.class('flex min-h-7 items-center').children(
                          ErrorState(h, {
                            key: 'error:more',
                            props: {
                              title: "Couldn't load more items",
                              inline: true,
                              flush: true,
                              own: true,
                              failure: more.error,
                            },
                            onEmit: { Retried: () => DatabaseMessage.ClickedMore() },
                          }),
                        )
                      : Button(h, { size: 's', disabled: more?._tag === 'Loading' })
                          .on('click', DatabaseMessage.ClickedMore())
                          .children(more?._tag === 'Loading' ? 'Loading…' : 'Load more'),
                  )
                : null,
            ],
          }).class('db-items'),
        ),
      ],
      split: open === undefined ? undefined : [itemPanel(h, collection, open, fields[0])],
    });
  },
});

const collectionsPanel = <C extends View.Children<Msg>>(h: Html.H<Msg>, children: C) =>
  Panel(h, { title: 'Collections', description: 'Item counts from a sample', flush: true, children });

/**
 * The partition key value to list. Keyed by the collection the URL names (none for the first), not
 * the one shown, so the field is the same one before and after the collections are read.
 */
const partitionField = (h: Html.H<Msg>, route: DatabaseRoute) => {
  const partition = route.search.partition ?? '';
  return h.div.class('db-partition w-72 max-sm:w-full').children(
    SearchForm(h, {
      key: `partition:${route.search.collection ?? ''}:${partition}`,
      props: {
        value: partition,
        label: 'Partition key value',
        noun: 'partition',
        placeholder: 'Partition key value',
        mono: true,
      },
      onEmit: { Applied: ({ value }) => DatabaseMessage.AppliedPartition({ partition: value }) },
    }),
  );
};

/**
 * The items while they're read: their table, with as many columns and rows as it showed last time
 * (a few, before), in the elements loaded ones draw (shimmers for their words, Open unseen under
 * its own), and Load more's bar when there was more. An empty list last time: its state's room.
 */
const itemsLoading = (h: Html.H<Msg>, listed: Listed | null, partition: string) => {
  if (listed?.rows === 0) return EmptyLoading(h, { body: partition !== '' });
  const drawn = listed?.drawn;
  const columns = Array.from(
    {
      length: drawn !== undefined ? drawn.widths.length - 1 : Math.max(1, Math.min(listed?.columns ?? 3, 6)),
    },
    (_, i) => i,
  );
  const scroller = h.div.class('db-items-scroll overflow-x-auto');
  return h.div.attr('aria-busy', 'true').children(
    (drawn === undefined ? scroller : scroller.onMount(HoldColumns({ drawn }))).children(
      h.table.class('tbl').children(
        h.thead.children(
          h.tr.children(
            columns.map((c) =>
              h.th.key(String(c)).children(SkeletonText(h, ['pk', 'name', 'updatedAt'][c % 3]!)),
            ),
            h.th.children(h.span.class('sr-only').children('Open')),
          ),
        ),
        h.tbody.children(
          Array.from({ length: Math.min(listed?.rows ?? 6, MOST_ROWS_LOADING) }, (_, i) =>
            h.tr.key(String(i)).children(
              columns.map((c) =>
                h.td
                  .key(String(c))
                  .class('max-w-72')
                  .children(
                    h.span
                      .class('block truncate')
                      .children(SkeletonText(h, ['user#a1b2c3', 'Jo Marsh', 'Dec 4, 10:30'][(c + i) % 3]!)),
                  ),
              ),
              h.td
                .class('db-open w-0 py-0')
                .children(
                  Ghost(h, 'rounded-(--radius-control)', [
                    IconButton(h, { icon: 'panel-right', label: 'Open', size: 's' }),
                  ]),
                ),
            ),
          ),
        ),
      ),
    ),
    listed?.more === true
      ? h.div
          .class('border-t border-[var(--divider-2)] px-4 py-2.5')
          .children(Ghost(h, 'rounded-(--radius-control)', [Button(h, { size: 's' }).children('Load more')]))
      : null,
  );
};

const value = (h: Html.H<Msg>, v: unknown, kind: FieldKind, when: (iso: string) => string) => {
  if (v === undefined) return h.span.class('t-secondary').children('—');
  if (v === null) return h.span.class('mono t-secondary').children('null');
  // The ciphertext on hover, and whole in the item's JSON.
  if (isSealed(v)) return Badge(h, 'Sealed').attr('title', v);
  if (typeof v === 'string') {
    if (kind === 'moment' && ISO_MOMENT.test(v)) {
      return h.time.class('whitespace-nowrap tabular').attrs({ datetime: v, title: v }).children(when(v));
    }
    return h.span.class(kind === 'key' ? 'mono block truncate' : 'block truncate').children(v);
  }
  if (typeof v === 'number')
    return h.span.class(kind === 'key' ? 'mono tabular' : 'tabular').children(String(v));
  if (typeof v === 'boolean') return h.span.class('mono').children(String(v));
  return h.span.class('mono t-secondary block truncate').children(JSON.stringify(v));
};

/**
 * One column per common field. A page of items isn't the whole collection, so the columns don't
 * sort: an order would only hold for what's loaded. A row opens its item; so does its button.
 */
const itemsTable = (
  h: Html.H<Msg>,
  rows: ReadonlyArray<Item>,
  fields: ReadonlyArray<string>,
  open: string | null,
  when: (iso: string) => string,
) => {
  const columns = fields.map((field) => {
    const present = rows.map((row) => row[field]).filter((v) => v !== undefined && v !== null);
    return {
      field,
      numeric: present.length > 0 && present.every((v) => typeof v === 'number'),
      kind: kindOf(field, present),
    };
  });
  return h.div
    .class('db-items-scroll overflow-x-auto')
    .onMount(
      MeasureColumns({ shape: `${rows.length}:${fields.join(',')}` }).pipe(
        Mount.map((drawn) => DatabaseMessage.MeasuredColumns({ drawn })),
      ),
    )
    .children(
      h.table
        .class('tbl')
        .attr('aria-label', 'Items')
        .children(
          h.thead.children(
            h.tr.children(
              columns.map((c) =>
                h.th
                  .key(c.field)
                  .attrs({ scope: 'col', 'data-numeric': c.numeric ? '' : undefined })
                  .children(c.field),
              ),
              h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Open')),
            ),
          ),
          h.tbody.children(
            rows.map((row, i) => {
              const key = rowKey(row, i);
              return Row(h, {
                open: DatabaseMessage.ClickedItem({ key }),
                selected: key === open,
                label: nameOf(row, fields[0]),
              })
                .key(key)
                .children(
                  columns.map((c) =>
                    h.td
                      .key(c.field)
                      .class('max-w-72')
                      .attr('data-numeric', c.numeric ? '' : undefined)
                      .children(value(h, row[c.field], c.kind, when)),
                  ),
                  // The row is the keyboard's way in: this is only what a click on it does, so not a stop.
                  h.td.class('db-open w-0 py-0').children(
                    IconButton(h, {
                      icon: 'panel-right',
                      label: `Open ${nameOf(row, fields[0])}`,
                      size: 's',
                    }).attrs({ tabindex: '-1', 'aria-hidden': 'true' }),
                  ),
                );
            }),
          ),
        ),
    );
};

const keyValue = (h: Html.H<Msg>, label: string, text: string) =>
  h.span
    .class('flex min-w-0 items-center gap-1.5')
    .children(
      h.span.class('mono min-w-0 break-all').children(text),
      IconButton(h, { icon: 'copy', label: `Copy ${label}`, size: 's' }).on(
        'click',
        DatabaseMessage.ClickedCopy({ text, what: `the ${label}` }),
      ),
    );

const itemPanel = (h: Html.H<Msg>, collection: string, item: Item, nameField: string | undefined) => {
  const key = item['_key'] as { readonly pk?: unknown; readonly sk?: unknown } | undefined;
  const record = recordOf(item);
  const json = JSON.stringify(record, null, 2);
  const fieldCount = Object.keys(record).length;
  return SplitPanel(h, {
    key: 'item',
    props: { title: nameOf(item, nameField), label: 'Item' },
    onEmit: { RequestedClose: () => DatabaseMessage.ClosedItem() },
    slots: {
      actions: h.span
        .class('t-small t-secondary hidden wide:inline')
        .children(`${collection} · ${fmtNum(fieldCount)} ${fieldCount === 1 ? 'field' : 'fields'}`),
      body: h.div.class('grid gap-6').children(
        key === undefined
          ? null
          : h.section.class('grid gap-3').children(
              h.h3.class('t-heading-xs').children('Key'),
              KeyValues(h, [
                ['Partition key', keyValue(h, 'partition key', String(key.pk))],
                ['Sort key', keyValue(h, 'sort key', String(key.sk))],
              ]),
            ),
        h.section.class('grid gap-3').children(
          h.div.class('flex items-center justify-between gap-3').children(
            h.h3.class('t-heading-xs').children('Item'),
            Button(h, { size: 's', icon: 'copy' })
              .on('click', DatabaseMessage.ClickedCopy({ text: json, what: 'the item as JSON' }))
              .children('Copy JSON'),
          ),
          h.pre.class('code-block').children(json),
        ),
      ),
    },
  });
};
