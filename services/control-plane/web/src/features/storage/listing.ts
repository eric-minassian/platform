/**
 * What's in a folder of a store, drawn three ways: as tiles with pictures, as a table, and as a
 * phone's list. A file's name and a folder's are links, and the only stop of theirs besides the
 * file's checkbox; a click anywhere else on one opens it, or ticks it with Ctrl, ⌘ or Shift held.
 */
import type { StorageUsage, StoredObjectInfo } from '@ericminassian/platform-core';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { agoFormat, fmtBytes, fmtCount, momentFormat } from '#domain/format';
import type { FileOrder } from '../../queries/files.ts';
import { Icon } from '../../ui/Icon.ts';
import { NodeName } from '../../ui/NodeName.ts';
import { Skeleton, SkeletonText } from '../../ui/parts.ts';
import { plain } from '../../ui/rows.ts';
import { SortHeader } from '../../ui/table.ts';
import { nameOfKey } from './kinds.ts';
import { type Listed, StoreMessage } from './storeModel.ts';
import { Thumb } from './Thumb.ts';
import type { Place } from './uploads.ts';

type H = Html.H<StoreMessage>;

export interface ListingView {
  readonly place: Place;
  readonly prefix: string;
  readonly folders: ReadonlyArray<string>;
  readonly files: ReadonlyArray<StoredObjectInfo>;
  /** What each folder holds, when it's been counted. */
  readonly counted: (folder: string) => StorageUsage | undefined;
  readonly selected: ReadonlySet<string>;
  readonly open: string | undefined;
  /** Uploaded from this tab a moment ago. */
  readonly fresh: ReadonlySet<string>;
  readonly folderHref: (prefix: string) => string;
  readonly fileHref: (key: string) => string;
  readonly order: FileOrder;
  /** The answer with the files' types and writers is still on its way. */
  readonly detailing: boolean;
  readonly utc: boolean;
}

/** After a figure of a store counted only in part: there's more than it says. */
export const plus = (usage: Pick<StorageUsage, 'exact'>) => (usage.exact ? '' : '+');
export const countedWords = (usage: StorageUsage): string =>
  `${fmtCount(usage.files)}${plus(usage)} ${usage.files === 1 && usage.exact ? 'file' : 'files'}`;
export const bytesWords = (usage: Pick<StorageUsage, 'bytes' | 'exact'>): string =>
  `${fmtBytes(usage.bytes)}${plus(usage)}`;

/** The folder's own name in the one shown: `raw/`. */
const within = (view: { readonly prefix: string }, folder: string) => folder.slice(view.prefix.length);
const when = (h: H, at: string | undefined, utc: boolean) =>
  at === undefined
    ? '—'
    : h.time.attrs({ datetime: at, title: momentFormat(utc)(at) }).children(agoFormat(utc)(at));

/** A press on a file outside its controls: opened, or ticked while a selecting key is held. */
const pressed =
  (key: string) =>
  (click: Html.PointerPayload): StoreMessage | undefined =>
    click.ctrl || click.meta || click.shift
      ? StoreMessage.ToggledFile({ key, range: click.shift })
      : plain(click)
        ? StoreMessage.OpenedFile({ key })
        : undefined;

const tick = (h: H, view: ListingView, file: StoredObjectInfo) =>
  h.input
    .class('check')
    .attrs({ type: 'checkbox', 'aria-label': `Select ${nameOfKey(file.key)}` })
    .checked(view.selected.has(file.key))
    .on('click', ({ shift }) => StoreMessage.ToggledFile({ key: file.key, range: shift }));

const fileLink = (h: H, view: ListingView, file: StoredObjectInfo) =>
  h.a
    .id(h.id('file', file.key))
    .class('st-name mono')
    .attrs({
      href: view.fileHref(file.key),
      title: nameOfKey(file.key),
      'data-row-main': '',
      draggable: 'false',
      'aria-current': view.open === file.key ? 'true' : undefined,
    })
    .on('click', (click) => (plain(click) ? StoreMessage.OpenedFile({ key: file.key }) : undefined), {
      preventDefault: true,
    })
    .children(nameOfKey(file.key));

const folderLink = (h: H, view: ListingView, folder: string) =>
  h.a
    .class('st-name mono')
    .attrs({
      href: view.folderHref(folder),
      title: folder,
      'data-row-main': '',
      'data-hit': '',
      draggable: 'false',
    })
    .children(within(view, folder));

const thumb = (h: H, view: ListingView, file: StoredObjectInfo, small = false) =>
  Thumb(h, {
    key: file.key,
    props: {
      place: view.place,
      file: file.key,
      ...(file.url === undefined ? {} : { url: file.url }),
      ...(small ? { small } : {}),
    },
  });

const state = (view: ListingView, file: StoredObjectInfo) => ({
  'data-item': file.key,
  'data-picked': view.selected.has(file.key) ? '' : undefined,
  'data-open': view.open === file.key ? '' : undefined,
  'data-fresh': view.fresh.has(file.key) ? '' : undefined,
});

export const tiles = (h: H, view: ListingView) =>
  h.ul
    .class('st-grid')
    .attrs({ 'aria-label': 'Files', 'data-picking': view.selected.size > 0 ? '' : undefined })
    .children(
      view.folders.map((folder) => {
        const usage = view.counted(folder);
        return h.li
          .key(folder)
          .class('st-tile')
          .attr('data-folder', '')
          .children(
            h.div.class('st-pic').children(Icon(h, 'folder', 'l')),
            folderLink(h, view, folder),
            h.div
              .class('st-meta')
              .children(
                usage === undefined
                  ? 'Folder'
                  : [h.span.children(countedWords(usage)), h.span.children(bytesWords(usage))],
              ),
          );
      }),
      view.files.map((file) =>
        h.li
          .key(file.key)
          .class('st-tile')
          .attrs(state(view, file))
          .on('click', pressed(file.key))
          .children(
            h.div.class('st-pic').children(thumb(h, view, file), tick(h, view, file)),
            fileLink(h, view, file),
            h.div
              .class('st-meta')
              .children(h.span.children(fmtBytes(file.size)), when(h, file.lastModified, view.utc)),
          ),
      ),
    );

/** The columns, each with what it's set aside as the page narrows. */
const COLUMNS = ['st-col-check', '', 'st-col-size', 'st-col-type', 'st-col-when', 'st-col-by'] as const;

const table = <R>(h: H, head: View.Content<StoreMessage>, body: View.Content<StoreMessage, R>) =>
  h.table
    .class('st-list')
    .attr('aria-label', 'Files')
    .children(
      h.colgroup.children(COLUMNS.map((name, i) => h.col.key(String(i)).class(name))),
      h.thead.children(head),
      body,
    );

const heading = (h: H, view: Pick<ListingView, 'order'>, all: 'none' | 'some' | 'all' | undefined) => {
  const by = (order: FileOrder, label: string, numeric = false) =>
    SortHeader(h, {
      label,
      key: order,
      numeric,
      sort: { key: view.order, desc: view.order !== 'name' },
      onSort: StoreMessage.PickedOrder({ order }),
    });
  return h.tr.children(
    h.th.class('st-col-check').children(
      all === undefined
        ? h.span.class('sr-only').children('Select')
        : h.input
            .class('check')
            .attrs({ type: 'checkbox', 'aria-label': 'Select all', title: 'Select all' })
            .prop('indeterminate', all === 'some')
            .checked(all === 'all')
            .on('change', StoreMessage.ToggledAll()),
    ),
    by('name', 'Name'),
    by('largest', 'Size', true).class('st-col-size'),
    h.th.class('st-col-type').attr('scope', 'col').children('Type'),
    by('newest', 'Modified').class('st-col-when'),
    h.th.class('st-col-by').attr('scope', 'col').children('Written by'),
  );
};

export const rows = (h: H, view: ListingView) => {
  const picked = view.files.filter((f) => view.selected.has(f.key)).length;
  return table(
    h,
    heading(
      h,
      view,
      view.files.length === 0
        ? undefined
        : picked === 0
          ? 'none'
          : picked === view.files.length
            ? 'all'
            : 'some',
    ),
    h.tbody.children(
      view.folders.map((folder) => {
        const usage = view.counted(folder);
        const size = usage === undefined ? '—' : `${countedWords(usage)} · ${bytesWords(usage)}`;
        return h.tr
          .key(folder)
          .attr('data-folder', '')
          .children(
            h.td.class('st-col-check'),
            h.td.children(
              h.div
                .class('st-named')
                .children(
                  h.span.class('st-mark').children(Icon(h, 'folder')),
                  h.div
                    .class('min-w-0')
                    .children(folderLink(h, view, folder), h.div.class('st-under').children(size)),
                ),
            ),
            h.td.class('st-col-size').children(size),
            h.td.class('st-col-type').children('Folder'),
            h.td.class('st-col-when').children('—'),
            h.td.class('st-col-by'),
          );
      }),
      view.files.map((file) =>
        h.tr
          .key(file.key)
          .attrs(state(view, file))
          .on('click', pressed(file.key))
          .children(
            h.td.class('st-col-check').children(tick(h, view, file)),
            h.td.children(
              h.div.class('st-named').children(
                h.span
                  .class('st-mark')
                  .attr('data-image', file.url === undefined ? undefined : '')
                  .children(thumb(h, view, file, true)),
                h.div
                  .class('min-w-0')
                  .children(
                    fileLink(h, view, file),
                    h.div
                      .class('st-under')
                      .children(
                        fmtBytes(file.size),
                        file.lastModified === undefined
                          ? null
                          : [' · ', when(h, file.lastModified, view.utc)],
                      ),
                  ),
              ),
            ),
            h.td.class('st-col-size').children(fmtBytes(file.size)),
            h.td
              .class('st-col-type')
              .children(
                file.type !== undefined
                  ? file.type.replace(/;.*/, '')
                  : view.detailing
                    ? SkeletonText(h, 'image/webp')
                    : '—',
              ),
            h.td.class('st-col-when').children(when(h, file.lastModified, view.utc)),
            h.td
              .class('st-col-by')
              .children(
                file.writtenBy !== undefined
                  ? NodeName(h, file.writtenBy)
                  : view.detailing
                    ? SkeletonText(h, 'refresh queue')
                    : '—',
              ),
          ),
      ),
    ),
  );
};

export const phoneList = (h: H, view: ListingView) =>
  h.ul
    .class('st-phone')
    .attr('aria-label', 'Files')
    .children(
      view.folders.map((folder) => {
        const usage = view.counted(folder);
        return h.li
          .key(folder)
          .class('st-row')
          .children(
            h.span.class('st-row-pic').children(Icon(h, 'folder')),
            h.div
              .class('min-w-0')
              .children(
                folderLink(h, view, folder),
                h.div
                  .class('st-row-meta')
                  .children(usage === undefined ? 'Folder' : `${countedWords(usage)} · ${bytesWords(usage)}`),
              ),
            Icon(h, 'chevron-right'),
          );
      }),
      view.files.map((file) =>
        h.li
          .key(file.key)
          .class('st-row')
          .attrs(state(view, file))
          .on('click', pressed(file.key))
          .children(
            h.span.class('st-row-pic').children(thumb(h, view, file, true)),
            h.div
              .class('min-w-0')
              .children(
                fileLink(h, view, file),
                h.div
                  .class('st-row-meta')
                  .children(
                    fmtBytes(file.size),
                    file.lastModified === undefined ? null : [' · ', when(h, file.lastModified, view.utc)],
                  ),
              ),
            Icon(h, 'chevron-right'),
          ),
      ),
    );

/** Past these the rest are out of sight. */
const MOST_LOADING = 30;

/** A folder being read: as much of it as it showed last time. */
export const listingLoading = (
  h: H,
  as: 'grid' | 'list' | 'phone',
  listed: Listed | null,
  order: FileOrder,
) => {
  const { folders, files } = listed ?? { folders: 0, files: 18 };
  const shown = Array.from({ length: Math.min(folders + files, MOST_LOADING) }, (_, i) => ({
    key: String(i),
    folder: i < folders,
    name: ['itm_8kq2vd.webp', 'itm_3f9.webp', 'export-2026.csv'][i % 3]!,
  }));
  if (as === 'grid')
    return h.ul
      .class('st-grid')
      .attr('aria-hidden', 'true')
      .children(
        shown.map(({ key, folder, name }) =>
          h.li
            .key(key)
            .class('st-tile')
            .children(
              h.div.class(folder ? 'st-pic' : 'st-pic skeleton'),
              h.div.class('st-name').children(SkeletonText(h, name)),
              h.div.class('st-meta').children(SkeletonText(h, '184 KB'), SkeletonText(h, '3h ago')),
            ),
        ),
      );
  if (as === 'phone')
    return h.ul
      .class('st-phone')
      .attr('aria-hidden', 'true')
      .children(
        shown.map(({ key, name }) =>
          h.li
            .key(key)
            .class('st-row')
            .children(
              h.span.class('st-row-pic skeleton'),
              h.div
                .class('min-w-0')
                .children(
                  h.div.class('st-name').children(SkeletonText(h, name)),
                  h.div.class('st-row-meta').children(SkeletonText(h, '184 KB · 3h ago')),
                ),
            ),
        ),
      );
  return table(
    h,
    heading(h, { order }, undefined),
    h.tbody
      .attr('aria-hidden', 'true')
      .children(
        shown.map(({ key, name }) =>
          h.tr
            .key(key)
            .children(
              h.td.class('st-col-check'),
              h.td.children(
                h.div
                  .class('st-named')
                  .children(Skeleton(h, 'h-4 w-4'), h.div.class('min-w-0').children(SkeletonText(h, name))),
              ),
              h.td.class('st-col-size').children(SkeletonText(h, '184 KB')),
              h.td.class('st-col-type').children(SkeletonText(h, 'image/webp')),
              h.td.class('st-col-when').children(SkeletonText(h, '3h ago')),
              h.td.class('st-col-by').children(SkeletonText(h, 'refresh queue')),
            ),
        ),
      ),
  );
};
