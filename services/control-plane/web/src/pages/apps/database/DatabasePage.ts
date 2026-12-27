/**
 * A stage's table by its collections: how each is keyed, how many documents
 * it holds, their size, what reads and writes them, and what needs a look: changes
 * queued in this tab, documents that don't match their schema. A collection opens on its own page.
 */
import '../../../styles/database.css';
import '../../../styles/data.css';
import { type DataCollections, nodeId, type UsesResponse } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { counted, fmtBytes, fmtCount, fmtNum } from '#domain/format';
import { shapeOf } from '#domain/shapes';
import { LAST_DAY } from '../../../features/database/Callers.ts';
import { PendingChanges } from '../../../features/database/PendingChanges.ts';
import { ConfigLink } from '../../../features/deployments/ConfigLink.ts';
import { collectionHref, hereOf, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { DataLive, ListCollections } from '../../../queries/data.ts';
import { DocumentsLive } from '../../../queries/documents.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { documentsIn, placeOf } from '../../../shell/queued.ts';
import { WorkKey } from '../../../shell/WorkKey.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited, HeldWidth } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { FocusRow, IndexTable, IndexTools, TwoLines } from '../../../ui/IndexTable.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, SkeletonText, WithCode } from '../../../ui/parts.ts';
import { RowControls } from '../../../ui/rows.ts';
import { sortedBy, sortOf, sortParam } from '../../../ui/table.ts';

const DatabaseRoute = AppRoute.subset(['Database']);

type Collection = DataCollections['collections'][number];

const DatabaseMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  Sorted: { by: Schema.NullOr(Schema.String) },
  ClearedFilters: {},
  /** A collection's bar of changes went with the last of them. */
  EmptiedQueue: { collection: Schema.String },
});
type DatabaseMessage = typeof DatabaseMessage.Type;
type H = Html.H<DatabaseMessage>;

/** Its documents: the table's own count, or the sample's where there's no better one. */
const documentsOf = (c: Collection) => c.size?.documents ?? c.sampled;

/** What the app calls the documents' schema: `Source`. */
const schemaNameOf = (definition: Collection['definition']): string | undefined =>
  definition?.schema === undefined ? undefined : shapeOf(definition.schema, definition.schema).name;

type Calls = Readonly<Record<'read' | 'write', number>>;
const NO_CALLS: Calls = { read: 0, write: 0 };

/** Each collection's reads and writes, from what called it. */
const callsOf = (uses: UsesResponse): ReadonlyMap<string, Calls> => {
  const calls = new Map<string, Calls>();
  for (const { to, mode, calls: n } of uses.uses) {
    if (mode !== 'read' && mode !== 'write') continue;
    const so = calls.get(to) ?? NO_CALLS;
    calls.set(to, { ...so, [mode]: so[mode] + n });
  }
  return calls;
};

const plus = (exact: boolean | undefined) => (exact === false ? '~' : '');

/** What needs a look on a collection: changes this tab hasn't saved, documents missing a field. */
const notes = (
  h: H,
  c: Collection,
  queued: number,
  href: (item: string) => string,
): ReadonlyArray<View.Content<DatabaseMessage>> => {
  const note = (key: string, ...words: ReadonlyArray<View.Content<DatabaseMessage> | string>) =>
    h.span
      .key(key)
      .class('db-note')
      .children(
        h.span.class('dot').attrs({ 'data-tone': 'warn', 'aria-hidden': 'true' }),
        h.span.children([...words]),
      );
  const { incomplete } = c;
  const fields = incomplete?.fields.flatMap((field, i) => [
    i === 0 ? '' : ', ',
    h.span.class('mono').children(field),
  ]);
  return [
    queued === 0 ? null : note('queued', `${counted(queued, 'change')} queued`),
    incomplete === undefined
      ? null
      : note(
          'incomplete',
          RowControls(h, [
            h.a.class('link mono').attr('href', href(incomplete.name)).children(incomplete.name),
          ]),
          incomplete.documents === 1
            ? ' has no '
            : ` and ${counted(incomplete.documents - 1, 'other')} have no `,
          ...(fields ?? []),
        ),
    documentsOf(c) === 0 && queued === 0
      ? h.span.key('none').class('t-secondary').children('No documents yet')
      : null,
  ].filter((n) => n !== null);
};

export const DatabasePage = Html.component({
  name: 'DatabasePage',
  props: Schema.Struct({ route: DatabaseRoute }),
  model: Schema.Null,
  message: DatabaseMessage,
  reads: {
    work: { owner: WorkKey, optional: true },
  },
  queries: {
    collections: {
      query: ListCollections,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    uses: {
      query: GetUses,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.collections) && queries.collections.value.collections.length === 0
          ? undefined
          : { app: props.route.params.app, stage: stageOf(props.route), window: LAST_DAY },
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const patch = (search: Partial<typeof DatabaseRoute.Type.search>) =>
        $.run(
          Router.patchSearch(DatabaseRoute, $.props.route, search, { history: 'replace' }).pipe(
            Command.asNoop,
          ),
        );
      switch (message._tag) {
        case 'ChangedText':
          return patch({ q: message.text === '' ? undefined : message.text });
        case 'Sorted':
          return patch({ sort: message.by ?? undefined });
        case 'ClearedFilters':
          return patch({ q: undefined });
        case 'EmptiedQueue':
          return $.run(FocusRow.make({ id: message.collection }).pipe(Command.asNoop));
        default:
          return absurd<never>(message);
      }
    },
    head: ({ props }) => [Head.title(pageTitle('Database', props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app } = route.params;
      const { q = '' } = route.search;
      const stage = stageOf(route);
      const here = hereOf(route);
      const result = h.queries.collections;
      const read = AsyncResult.isSuccess(result) ? result.value : undefined;
      const text = q.trim().toLowerCase();
      const by = sortOf(route.search.sort);
      const collections = read?.collections.map((c) => ({ ...c, schema: schemaNameOf(c.definition) }));
      const rows = collections?.filter(
        (c) => c.name.toLowerCase().includes(text) || c.schema?.toLowerCase().includes(text) === true,
      );
      const calls = h.queries.uses;
      // An SDK that doesn't count them has none to say, which isn't none at all.
      const uses = AsyncResult.isSuccess(calls) && calls.value.sdk.counts ? callsOf(calls.value) : undefined;
      const unknown = AsyncResult.isSuccess(calls) || failureOf(calls) !== undefined;
      const callsTo = (c: Collection) => uses?.get(nodeId('collection', c.name)) ?? NO_CALLS;
      const callsCell = (mode: 'read' | 'write') => (c: Collection) => {
        if (uses === undefined)
          return unknown ? h.span.class('t-secondary').children('—') : SkeletonText(h, '1.2K');
        const n = callsTo(c)[mode];
        return n === 0 ? h.span.class('t-secondary').children('0') : fmtNum(n);
      };
      const valueOf = (c: Collection, key: string): string | number =>
        key === 'documents'
          ? documentsOf(c)
          : key === 'size'
            ? (c.size?.bytes ?? 0)
            : key === 'read' || key === 'write'
              ? callsTo(c)[key]
              : c.name;
      const queued = documentsIn(h.reads.work?.places, placeOf(app, stage));
      const notesOf = (c: Collection) =>
        notes(h, c, queued[c.name]?.length ?? 0, (item) => collectionHref(app, here, c.name, { item }));
      const documents = read?.collections.reduce((n, c) => n + documentsOf(c), 0) ?? 0;
      const bytes = read?.collections.reduce((n, c) => n + (c.size?.bytes ?? 0), 0) ?? 0;
      const about = plus(read?.collections.every((c) => c.size?.exact !== false));
      const none = read !== undefined && read.collections.length === 0;
      return Page(h, {
        title: 'Database',
        children: [
          none
            ? null
            : IndexTools(h, {
                children: [
                  FilterField(h, {
                    value: q,
                    label: 'Filter collections',
                    onInput: (value) => DatabaseMessage.ChangedText({ text: value }),
                  }),
                  text === '' || rows === undefined || rows.length === 0
                    ? null
                    : ClearFilters(h, DatabaseMessage.ClearedFilters()),
                ],
                end: [
                  HelpTip(h, {
                    key: 'help',
                    props: {
                      label: 'About collections',
                      text: 'The app’s code declares them with db.collection, and they share the stage’s table. Their documents are edited here, on each collection’s page.',
                    },
                  }),
                  ConfigLink(h, { summary: h.queries.summary, app, stage, here, what: 'collections' }),
                ],
              }),
          IndexTable(h, {
            label: 'Collections',
            noun: 'the collections',
            held: `${app}/${stage}`,
            filling: awaited(calls),
            rows: rows === undefined ? undefined : by === null ? rows : sortedBy(rows, by, valueOf),
            failure: failureOf(result),
            id: (c) => c.name,
            name: {
              label: 'Collection',
              sort: 'text',
              mono: true,
              least: 148,
              href: (c) => collectionHref(app, here, c.name),
              text: (c) => c.name,
              sub: (c) => (c.schema === undefined ? null : h.span.class('mono').children(c.schema)),
            },
            columns: [
              {
                key: 'key',
                label: 'Partition key',
                width: 126,
                yields: 2,
                cell: (c) =>
                  c.definition === undefined
                    ? h.span.class('t-secondary').children('—')
                    : c.definition.sort.length === 0
                      ? h.span.class('mono').children(c.definition.partition.join(' / '))
                      : TwoLines(h, h.span.class('mono').children(c.definition.partition.join(' / ')), [
                          'sort ',
                          h.span.class('mono').children(c.definition.sort.join(' / ')),
                        ]),
              },
              {
                key: 'indexes',
                label: 'Indexes',
                width: 144,
                yields: 1,
                cell: (c) =>
                  c.definition === undefined || c.definition.indexes.length === 0
                    ? h.span.class('t-secondary').children(c.definition === undefined ? '—' : 'None')
                    : c.definition.indexes.map((index) =>
                        h.div
                          .key(index.name)
                          .children(
                            TwoLines(
                              h,
                              h.span.class('mono').children(index.name),
                              h.span.class('mono').children([...index.partition, ...index.sort].join(' / ')),
                            ),
                          ),
                      ),
              },
              {
                key: 'documents',
                label: 'Documents',
                // “~208,315,410” whole.
                width: 110,
                end: true,
                sort: 'number',
                card: 'end',
                cell: (c) => [
                  `${plus(c.size?.exact)}${fmtCount(documentsOf(c))}`,
                  h.span.class('db-unit').children(documentsOf(c) === 1 ? ' document' : ' documents'),
                ],
              },
              {
                key: 'size',
                label: 'Size',
                width: 72,
                yields: 4,
                end: true,
                sort: 'number',
                cell: (c) => (c.size === undefined ? '—' : `${plus(c.size.exact)}${fmtBytes(c.size.bytes)}`),
              },
              {
                key: 'read',
                label: 'Reads, 24h',
                width: 102,
                yields: 5,
                title: 'Reads in the last 24 hours, from traces',
                end: true,
                sort: 'number',
                cell: callsCell('read'),
              },
              {
                key: 'write',
                label: 'Writes, 24h',
                width: 106,
                yields: 3,
                title: 'Writes in the last 24 hours, from traces',
                end: true,
                sort: 'number',
                cell: callsCell('write'),
              },
              {
                key: 'status',
                label: 'Status',
                width: [172, 260],
                cell: (c) => h.div.class('db-notes').children(notesOf(c)),
              },
            ],
            usualLines: 2,
            lines: (c) => [
              // Who calls it lands after: the facts that follow are where they'll be from the first.
              HeldWidth(h, {
                key: `db-line:${app}/${stage}/${c.name}`,
                reading: awaited(calls),
                children: h.span.children(
                  [
                    c.size === undefined ? '' : `${plus(c.size.exact)}${fmtBytes(c.size.bytes)}`,
                    uses === undefined
                      ? ''
                      : `${fmtNum(callsTo(c).read)} reads · ${fmtNum(callsTo(c).write)} writes`,
                  ]
                    .filter((words) => words !== '')
                    .join(' · '),
                ),
              }),
              c.definition === undefined
                ? null
                : h.span.children(
                    'Key ',
                    h.span
                      .class('mono')
                      .children([...c.definition.partition, ...c.definition.sort].join(' / ')),
                  ),
              c.definition === undefined || c.definition.indexes.length === 0
                ? null
                : h.span.children(
                    c.definition.indexes.length === 1 ? 'Index ' : 'Indexes ',
                    h.span.class('mono').children(c.definition.indexes.map((i) => i.name).join(', ')),
                  ),
              h.div.class('db-notes').children(notesOf(c)),
            ],
            sort: { by, on: (next) => DatabaseMessage.Sorted({ by: sortParam(next) ?? null }) },
            empty: none
              ? EmptyState(h, {
                  icon: 'database',
                  title: read.database ? 'No collections yet' : `No database on ${stage}`,
                  children: WithCode(
                    h,
                    read.database
                      ? 'A collection is listed once the app writes its first document.'
                      : 'Set `db: true` in `plat.config.ts` and deploy to give the app a table.',
                  ),
                })
              : NoMatches(h, {
                  title: `No collections match “${q.trim()}”`,
                  onClear: DatabaseMessage.ClearedFilters(),
                }),
            foot:
              read === undefined
                ? undefined
                : [
                    h.span.children(
                      `${counted(read.collections.length, 'collection')} in table `,
                      h.span.class('mono').children(`${app}-${stage}`),
                    ),
                    `${about}${counted(documents, 'document')}${bytes > 0 ? ` · ${about}${fmtBytes(bytes)}` : ''}`,
                  ],
          }),
          h.div.class('changebar-dock db-dock').children(
            Object.keys(queued)
              .toSorted()
              .map((collection) => {
                const definition = read?.collections.find((c) => c.name === collection)?.definition;
                return PendingChanges(h, {
                  key: `pending:${stage}/${collection}`,
                  props: { app, stage, collection, ...(definition === undefined ? {} : { definition }) },
                  onEmit: {
                    Emptied: () => DatabaseMessage.EmptiedQueue({ collection }),
                    Saved: () => undefined,
                    Found: () => undefined,
                    FoundMissing: () => undefined,
                  },
                });
              }),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide([DataLive, DocumentsLive, UsesLive]));
