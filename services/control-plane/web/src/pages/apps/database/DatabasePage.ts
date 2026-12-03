/**
 * A read-only look at an app stage's table: its collections with sampled item
 * counts, and a collection's items a page at a time, optionally within one
 * partition. An item opens in the split panel with its key and whole record,
 * either copied with a press. The collection and partition are in the URL, so
 * a view can be linked to.
 */
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum } from '#domain/format';
import { pageTitle, stageOf } from '../../../links.ts';
import { type Item, itemKey, ListCollections, ListItems } from '../../../queries/data.ts';
import { AppRoute } from '../../../routes.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, IconButton, KeyValues, PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';
import { SearchForm } from '../../../ui/SearchForm.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';

const DatabaseRoute = AppRoute.subset(['Database']);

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

/** What names an item: its value of the table's first field, the way the table shows it. */
const nameOf = (item: Item, field: string | undefined): string => {
  const first = field === undefined ? undefined : item[field];
  if (typeof first === 'string' || typeof first === 'number' || typeof first === 'boolean')
    return String(first);
  return first === undefined || first === null ? 'item' : JSON.stringify(first);
};

/** An item's own record: everything but `_key`, which the API adds. */
const recordOf = (item: Item): Item => Object.fromEntries(Object.entries(item).filter(([k]) => k !== '_key'));

const DatabaseMessage = UiSchema.TaggedEnum({
  AppliedPartition: { partition: Schema.String },
  ClickedMore: {},
  ClickedItem: { key: Schema.String },
  ClosedItem: {},
  ClickedCopy: { text: Schema.String, what: Schema.String },
  CompletedCopy: { ok: Schema.Boolean, what: Schema.String },
});
type Msg = typeof DatabaseMessage.Type;

/** A row's identity: its table key, else its place in the list. */
const rowKey = (item: Item, index: number) => itemKey(item) ?? `#${index}`;

export const DatabasePage = Html.component({
  name: 'DatabasePage',
  props: Schema.Struct({ route: DatabaseRoute }),
  model: Schema.Struct({ open: Schema.NullOr(Schema.String) }),
  message: DatabaseMessage,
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
    },
  },
}).make({
  init: () => ({ open: null }),
  subscriptions: ({ model }) =>
    model.open === null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: DatabaseMessage.ClosedItem() }])],
  update: ($, message) => {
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
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Database', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const header = PageHeader(h, { title: 'Database', description: `Read-only view of ${stage}'s table.` });
    const result = h.queries.collections;
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [header, Panel(h, { label: 'Database', children: [Skeleton(h, 'h-40 w-full')] })],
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
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "The table couldn't be read." : failureMessage(failure)),
            ],
          }),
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
                    title: 'No data yet',
                    children: ['Collections appear once the app writes its first item.'],
                  }),
            ],
          }),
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
    const openIndex = model.open === null ? -1 : rows.findIndex((r, i) => rowKey(r, i) === model.open);
    const open = openIndex < 0 ? undefined : rows[openIndex];
    return Page(h, {
      children: [
        header,
        h.div.class('db-browser').children(
          Panel(h, {
            title: 'Collections',
            description: 'Item counts from a sample',
            flush: true,
            children: [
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
            ],
          }),
          Panel(h, {
            title: collection,
            description: AsyncResult.isInitial(items)
              ? undefined
              : `${hasMore ? 'First ' : ''}${fmtNum(rows.length)} ${rows.length === 1 ? 'item' : 'items'}`,
            flush: true,
            actions: [
              h.div.class('w-72 max-sm:w-full').children(
                SearchForm(h, {
                  key: `partition:${collection}:${partition}`,
                  props: {
                    value: partition,
                    label: 'Partition key value',
                    noun: 'partition',
                    placeholder: 'Partition key value',
                    mono: true,
                  },
                  onEmit: { Applied: ({ value }) => DatabaseMessage.AppliedPartition({ partition: value }) },
                }),
              ),
            ],
            children: [
              AsyncResult.isFailure(items) && rows.length === 0
                ? h.p
                    .class('t-secondary px-4 pb-4')
                    .attr('role', 'alert')
                    .children(
                      failureOf(items) === undefined
                        ? "The items couldn't be read."
                        : failureMessage(failureOf(items)!),
                    )
                : null,
              AsyncResult.isInitial(items)
                ? h.div
                    .class('grid gap-3 p-4')
                    .attr('aria-busy', 'true')
                    .children(Array.from({ length: 6 }, (_, i) => Skeleton(h, 'h-5 w-full').key(String(i))))
                : rows.length === 0
                  ? EmptyState(h, {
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
                  : itemsTable(h, rows, fields, model.open),
              hasMore
                ? h.div.class('border-t border-[var(--divider-2)] px-4 py-2.5').children(
                    Button(h, { size: 's', disabled: more?._tag === 'Loading' })
                      .on('click', DatabaseMessage.ClickedMore())
                      .children(more?._tag === 'Loading' ? 'Loading…' : 'Load more'),
                  )
                : null,
            ],
          }),
        ),
      ],
      split: open === undefined ? undefined : [itemPanel(h, collection, open, fields[0])],
    });
  },
});

const value = (h: Html.H<Msg>, v: unknown, kind: FieldKind) => {
  if (v === undefined) return h.span.class('t-secondary').children('—');
  if (v === null) return h.span.class('mono t-secondary').children('null');
  if (typeof v === 'string') {
    if (kind === 'moment' && ISO_MOMENT.test(v)) {
      return h.time
        .class('whitespace-nowrap tabular')
        .attrs({ datetime: v, title: v })
        .children(fmtDateTime(v));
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
) => {
  const columns = fields.map((field) => {
    const present = rows.map((row) => row[field]).filter((v) => v !== undefined && v !== null);
    return {
      field,
      numeric: present.length > 0 && present.every((v) => typeof v === 'number'),
      kind: kindOf(field, present),
    };
  });
  return h.div.class('overflow-x-auto').children(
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
            return h.tr
              .key(key)
              .attrs({ 'data-clickable': '', 'aria-selected': key === open ? 'true' : undefined })
              .on('click', DatabaseMessage.ClickedItem({ key }))
              .children(
                columns.map((c) =>
                  h.td
                    .key(c.field)
                    .class('max-w-72')
                    .attr('data-numeric', c.numeric ? '' : undefined)
                    .children(value(h, row[c.field], c.kind)),
                ),
                h.td.class('w-0 py-0').children(
                  IconButton(h, {
                    icon: 'panel-right',
                    label: `Open ${nameOf(row, fields[0])}`,
                    size: 's',
                  }).on('click', DatabaseMessage.ClickedItem({ key })),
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
