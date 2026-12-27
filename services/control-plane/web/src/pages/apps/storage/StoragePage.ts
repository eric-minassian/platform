/**
 * A stage's file stores: who can read each one's files, how many there are, how much they take and
 * in which folders, how often they're read and what wrote last. A store opens on its own page.
 */
import '../../../styles/storage.css';
import '../../../styles/data.css';
import { nodeId, type StorageUsageResponse } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { agoFormat, fmtCount, fmtNum, momentFormat, plural } from '#domain/format';
import { nodeWords } from '#domain/nodes';
import { cachedShare, LAST_DAY } from '../../../features/database/Callers.ts';
import { ConfigLink } from '../../../features/deployments/ConfigLink.ts';
import { bytesWords, plus } from '../../../features/storage/listing.ts';
import { atRest, kept } from '../../../features/storage/storeParts.ts';
import { hereOf, pageTitle, stageOf, storeHref } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { DataLive, GetStorageUsage, ListStores } from '../../../queries/data.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Icon } from '../../../ui/Icon.ts';
import { IndexTable, IndexTools, TwoLines } from '../../../ui/IndexTable.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, SkeletonText, WithCode } from '../../../ui/parts.ts';
import { sortedBy, sortOf, sortParam } from '../../../ui/table.ts';

const StorageRoute = AppRoute.subset(['Storage']);

type Counted = StorageUsageResponse['stores'][number];

interface Store {
  readonly name: string;
  readonly public: boolean;
  /** Undefined until its files are counted. */
  readonly counted?: Counted | undefined;
  /** The day's reads, by the app and through the edge; undefined until they're known. */
  readonly reads?: number | undefined;
  /** Of those through the edge, how many it had, in percent. */
  readonly cached?: number | undefined;
}

const StorageMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  Sorted: { by: Schema.NullOr(Schema.String) },
  ClearedFilters: {},
});

/** The folders a row names; a store's page has them all. */
const FOLDERS = 3;

const valueOf = (store: Store, key: string): string | number =>
  key === 'files'
    ? (store.counted?.total.files ?? 0)
    : key === 'size'
      ? (store.counted?.total.bytes ?? 0)
      : key === 'reads'
        ? (store.reads ?? 0)
        : key === 'written'
          ? Date.parse(store.counted?.lastWrite?.at ?? '') || 0
          : store.name;

export const StoragePage = Html.component({
  name: 'StoragePage',
  props: Schema.Struct({ route: StorageRoute }),
  model: Schema.Null,
  message: StorageMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    stores: {
      query: ListStores,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    usage: {
      query: GetStorageUsage,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    uses: {
      query: GetUses,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: LAST_DAY,
      }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const patch = (search: Partial<typeof StorageRoute.Type.search>) =>
        $.run(
          Router.patchSearch(StorageRoute, $.props.route, search, { history: 'replace' }).pipe(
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
        default:
          return absurd<never>(message);
      }
    },
    head: ({ props }) => [Head.title(pageTitle('Storage', props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app } = route.params;
      const { q = '' } = route.search;
      const utc = h.reads.prefs?.utc === true;
      const ago = agoFormat(utc);
      const stage = stageOf(route);
      const here = hereOf(route);
      const result = h.queries.stores;
      const { usage, uses } = h.queries;
      const counts = AsyncResult.isSuccess(usage) ? usage.value.stores : undefined;
      const read = AsyncResult.isSuccess(uses) ? uses.value : undefined;
      const all = AsyncResult.isSuccess(result)
        ? result.value.stores.map((name): Store => {
            const edge = read?.edge.stores.find((s) => s.store === name);
            const own = read?.uses.reduce(
              (n, use) => (use.to === nodeId('store', name) && use.mode === 'read' ? n + use.calls : n),
              0,
            );
            return {
              name,
              public: result.value.public.includes(name),
              counted: counts?.find((s) => s.store === name),
              // An SDK that doesn't count them has none to say, which isn't none at all.
              reads:
                own === undefined || (read?.sdk.counts === false && edge === undefined)
                  ? undefined
                  : own + (edge?.requests ?? 0),
              cached: edge === undefined || edge.requests === 0 ? undefined : cachedShare(edge),
            };
          })
        : undefined;
      const text = q.trim().toLowerCase();
      const by = sortOf(route.search.sort);
      const rows = all?.filter((store) => store.name.toLowerCase().includes(text));
      const none = all !== undefined && all.length === 0;
      const muted = (words: string) => h.span.class('t-secondary').children(words);
      // The stores are named by their config, the counts by a read of their files: a row waits for
      // neither, and a failed count says so in its cell.
      const counted = <A>(store: Store, held: string, draw: (counted: Counted) => A) =>
        store.counted !== undefined
          ? draw(store.counted)
          : AsyncResult.isInitial(usage)
            ? SkeletonText(h, held)
            : UnreadCell(h, 'Couldn’t count the files');
      const totals = counts?.reduce(
        (sum, { total }) => ({
          files: sum.files + total.files,
          bytes: sum.bytes + total.bytes,
          exact: sum.exact && total.exact,
        }),
        { files: 0, bytes: 0, exact: true },
      );
      return Page(h, {
        title: 'Storage',
        children: [
          none
            ? null
            : IndexTools(h, {
                children: [
                  FilterField(h, {
                    value: q,
                    label: 'Filter stores',
                    onInput: (value) => StorageMessage.ChangedText({ text: value }),
                  }),
                  text === '' || rows === undefined || rows.length === 0
                    ? null
                    : ClearFilters(h, StorageMessage.ClearedFilters()),
                ],
                end: [
                  HelpTip(h, {
                    key: 'help',
                    props: {
                      label: 'About stores',
                      text: 'Stores are declared in plat.config.ts, and a deploy creates them in the stage’s bucket. Public stores are served through the edge; private ones through links that last 5 minutes.',
                    },
                  }),
                  ConfigLink(h, { summary: h.queries.summary, app, stage, here, what: 'stores' }),
                ],
              }),
          IndexTable(h, {
            label: 'Stores',
            noun: 'the stores',
            held: `${app}/${stage}`,
            filling: awaited(usage, uses),
            rows: rows === undefined ? undefined : by === null ? rows : sortedBy(rows, by, valueOf),
            failure: failureOf(result),
            id: (store) => store.name,
            name: {
              label: 'Store',
              sort: 'text',
              mono: true,
              href: (store) => storeHref(app, here, store.name),
              text: (store) => store.name,
            },
            columns: [
              {
                key: 'access',
                label: 'Access',
                width: 132,
                yields: 3,
                cell: (store) =>
                  TwoLines(
                    h,
                    h.span
                      .class('inline-flex items-center gap-1.5')
                      .children(
                        Icon(h, store.public ? 'globe' : 'lock', 's'),
                        store.public ? 'Public' : 'Private',
                      ),
                    store.public ? 'served by the edge' : 'links last 5 minutes',
                  ),
              },
              {
                key: 'files',
                label: 'Files',
                // “38,586,530” whole.
                width: 98,
                end: true,
                sort: 'number',
                card: 'end',
                cell: (store) =>
                  counted(store, '8,930', ({ total, expireAfterDays }) => {
                    const files = [
                      `${fmtCount(total.files)}${plus(total)}`,
                      h.span.class('db-unit').children(total.files === 1 ? ' file' : ' files'),
                    ];
                    return expireAfterDays === undefined
                      ? files
                      : TwoLines(h, files, kept(expireAfterDays)[0]);
                  }),
              },
              {
                key: 'size',
                label: 'Size',
                width: 72,
                end: true,
                sort: 'number',
                cell: (store) => counted(store, '1.8 GB', ({ total }) => bytesWords(total)),
              },
              {
                key: 'folders',
                label: 'Where the bytes are',
                width: [220, 340],
                yields: 1,
                cell: (store) =>
                  counted(store, 'items/ 1.7 GB · sources/ 30 MB', ({ folders }) =>
                    folders.length === 0
                      ? muted('—')
                      : h.span
                          .class('st-folders tabular')
                          .children(
                            folders
                              .slice(0, FOLDERS)
                              .map((folder) =>
                                h.span
                                  .key(folder.prefix)
                                  .children(
                                    folder.prefix === ''
                                      ? 'no folder'
                                      : h.span.class('mono').children(folder.prefix),
                                    ` ${bytesWords(folder)}`,
                                  ),
                              ),
                          ),
                  ),
              },
              {
                key: 'reads',
                label: 'Reads, 24h',
                title: 'Reads in the last 24 hours, by the app and through the edge',
                end: true,
                sort: 'number',
                width: 170,
                yields: 4,
                cell: (store) => {
                  if (store.reads === undefined)
                    return AsyncResult.isInitial(uses) ? SkeletonText(h, '13.1K') : muted('—');
                  const n = store.reads === 0 ? muted('0') : fmtNum(store.reads);
                  return store.cached === undefined
                    ? n
                    : TwoLines(h, n, `${store.cached}% from the edge cache`);
                },
              },
              {
                key: 'written',
                label: 'Last write',
                sort: 'number',
                width: 108,
                yields: 2,
                cell: (store) =>
                  counted(store, '2m ago', ({ lastWrite }) => {
                    if (lastWrite === undefined) return muted('—');
                    const at = h.time
                      .attrs({
                        datetime: lastWrite.at,
                        title: `${momentFormat(utc)(lastWrite.at)}\n${lastWrite.key}`,
                      })
                      .children(ago(lastWrite.at));
                    if (lastWrite.by === undefined) return at;
                    const writer = nodeWords(lastWrite.by);
                    return TwoLines(h, at, h.span.class(writer.plain ? '' : 'mono').children(writer.name));
                  }),
              },
            ],
            lines: (store) => {
              const { lastWrite, total } = store.counted ?? {};
              return [
                [
                  store.public ? 'Public' : 'Private',
                  ...(total === undefined ? [] : [bytesWords(total)]),
                  ...(store.reads === undefined ? [] : [`${fmtNum(store.reads)} reads`]),
                ].join(' · '),
                lastWrite === undefined ? null : `Written ${ago(lastWrite.at)}`,
              ];
            },
            sort: { by, on: (next) => StorageMessage.Sorted({ by: sortParam(next) ?? null }) },
            empty: none
              ? EmptyState(h, {
                  icon: 'hard-drive',
                  title: `No file stores on ${stage}`,
                  children: WithCode(h, 'Declare `storage` in `plat.config.ts` and deploy to keep files.'),
                })
              : NoMatches(h, {
                  title: `No stores match “${q.trim()}”`,
                  onClear: StorageMessage.ClearedFilters(),
                }),
            foot:
              all === undefined
                ? undefined
                : [
                    plural(all.length, 'store'),
                    ...(totals === undefined || totals.files === 0
                      ? []
                      : [
                          `${fmtCount(totals.files)}${plus(totals)} files · ${bytesWords(totals)}`,
                          atRest(totals.bytes),
                        ]),
                  ],
          }),
        ],
      });
    },
  })
  .pipe(Component.provide([DataLive, UsesLive]));
