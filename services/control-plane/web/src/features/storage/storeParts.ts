/**
 * The parts of a store's page around its files: where the bytes are, the folder and its tools, what's picked.
 */
import '../../styles/data.css';
import type { StorageUsage, StorageUsageResponse } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { counted, fmtBytes, fmtCount, fmtUsdEstimate } from '#domain/format';
import type { FileOrder } from '../../queries/files.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ClearFilters, FilterField, Segments } from '../../ui/Filters.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, EmptyState, IconButton, Skeleton, SkeletonText, StagePill } from '../../ui/parts.ts';
import { bytesWords, countedWords } from './listing.ts';
import { type Picked, StoreMessage } from './storeModel.ts';
import { type Place, whereTo } from './uploads.ts';

type H = Html.H<StoreMessage>;
type Usage = StorageUsageResponse['stores'][number];

/** S3 Standard, a gigabyte a month. */
const GB_MONTH = 0.023;
export const atRest = (bytes: number): string =>
  `${fmtUsdEstimate((bytes / 1e9) * GB_MONTH)} a month at rest`;

/** The folders named under the bar; it has them all. */
const NAMED = 4;

/** Where the bytes are: the store's top folders, the one you're in drawn darker. */
export const bucketBar = (
  h: H,
  options: {
    readonly usage: Usage | undefined;
    readonly loading: boolean;
    readonly failed: boolean;
    readonly prefix: string;
    readonly folderHref: (prefix: string) => string;
  },
) => {
  const { usage, prefix, folderHref } = options;
  if (usage === undefined)
    return h.div
      .key('usage')
      .class('st-usage')
      .children(
        options.failed
          ? h.span.class('t-small t-secondary').children('The store’s files couldn’t be counted')
          : [
              Skeleton(h, 'st-bar'),
              h.div
                .key('reading')
                .class('st-usage-row')
                .children(SkeletonText(h, 'items/ 1.8 GB 8,884 files')),
            ],
      );
  const { total, folders, expireAfterDays } = usage;
  if (total.files === 0)
    return h.div
      .key('usage')
      .class('st-usage')
      .children(
        h.div.class('st-bar').attr('aria-hidden', 'true'),
        h.div
          .class('st-usage-row t-secondary')
          .children(['No files yet', ...kept(expireAfterDays)].join(' · ')),
      );
  const current = prefix.slice(0, prefix.indexOf('/') + 1);
  const named = folders.slice(0, NAMED);
  const rest = folders.slice(NAMED);
  const isHere = (folder: StorageUsage) => folder.prefix !== '' && folder.prefix === current;
  return h.div
    .key('usage')
    .class('st-usage')
    .children(
      // The legend under it is the same choice, in words and for every input.
      h.div
        .class('st-bar')
        .attr('aria-hidden', 'true')
        .children(
          folders
            .filter((folder) => folder.bytes > 0)
            .map((folder) =>
              h.a
                .key(folder.prefix)
                .class('st-seg')
                .attrs({
                  href: folderHref(folder.prefix),
                  tabindex: '-1',
                  draggable: 'false',
                  title: `${folder.prefix === '' ? 'In no folder' : folder.prefix}: ${bytesWords(folder)} in ${countedWords(folder)}`,
                  'data-current': isHere(folder) ? '' : undefined,
                })
                .style({ flexGrow: String(folder.bytes) }),
            ),
        ),
      h.div.class('st-usage-row').children(
        named.map((folder) => {
          const words = [
            folder.prefix === ''
              ? h.span.children('no folder')
              : h.span.class('mono').children(folder.prefix),
            h.span.class('tabular').children(bytesWords(folder)),
            h.span.class('st-usage-count tabular').children(countedWords(folder)),
          ];
          return h.a
            .key(folder.prefix)
            .class('st-leg')
            .attrs({
              href: folderHref(folder.prefix),
              'aria-current': isHere(folder) ? 'true' : undefined,
            })
            .children(words);
        }),
        rest.length === 0
          ? null
          : h.span
              .class('st-usage-rest tabular')
              .children(
                `and ${fmtCount(rest.length)} more, ${fmtBytes(rest.reduce((n, f) => n + f.bytes, 0))}`,
              ),
        h.span
          .class('st-usage-total tabular')
          .children(
            [bytesWords(total), countedWords(total), atRest(total.bytes), ...kept(expireAfterDays)].join(
              ' · ',
            ),
          ),
      ),
    );
};

/** A store whose files go by themselves says when. */
export const kept = (days: number | undefined): ReadonlyArray<string> =>
  days === undefined ? [] : [`kept ${counted(days, 'day')}`];

const ORDERS = [
  { value: 'newest', label: 'Newest' },
  { value: 'largest', label: 'Largest' },
  { value: 'name', label: 'Name' },
];

export const toolbar = (
  h: H,
  options: {
    readonly place: Place;
    readonly prefix: string;
    /** What's in the filter, a moment ahead of what's asked for while it's typed. */
    readonly text: string;
    readonly order: FileOrder;
    readonly as: 'grid' | 'list' | 'phone';
    readonly folderHref: (prefix: string) => string;
    /** This folder's own address. */
    readonly link: string;
    readonly uploadId: string;
  },
) => {
  const { place, prefix, as } = options;
  const ordered = ORDERS.find((o) => o.value === options.order)?.label ?? '';
  const parts = prefix.split('/').slice(0, -1);
  const crumbs = [
    { to: '', name: place.store },
    ...parts.map((name, i) => ({ to: `${parts.slice(0, i + 1).join('/')}/`, name })),
  ];
  return h.div
    .key('toolbar')
    .class('st-toolbar')
    .children(
      h.nav
        .class('st-path mono')
        .attr('aria-label', 'Folder')
        .children(
          crumbs.map(({ to, name }) =>
            h.span
              .key(to)
              .class('contents')
              .children(
                to === prefix
                  ? h.span.class('st-crumb').attr('aria-current', 'location').children(name)
                  : h.a
                      .class('st-crumb')
                      .attrs({ href: options.folderHref(to), draggable: 'false' })
                      .children(name),
                h.span.class('st-slash').attr('aria-hidden', 'true').children('/'),
              ),
          ),
        ),
      h.div.class('st-tools').children(
        FilterField(h, {
          value: options.text,
          label: 'Filter by name',
          onInput: (text) => StoreMessage.ChangedText({ text }),
        }).class('st-filter'),
        h.div.class('st-order').children(
          MenuButton(h, {
            key: 'order',
            props: {
              look: 'link',
              size: 's',
              icon: 'arrow-down-up',
              align: 'end',
              text: ordered,
              label: `Order: ${ordered}`,
              entries: ORDERS.map((o) => ({ ...o, selected: o.value === options.order })),
            },
            onEmit: { Picked: ({ value }) => StoreMessage.PickedOrder({ order: value }) },
          }),
        ),
        as === 'phone'
          ? null
          : h.div.class('st-views').children(
              Segments(h, {
                label: 'View',
                value: as,
                choices: [
                  { value: 'grid', label: 'Grid', icon: 'layout-grid', bare: true },
                  { value: 'list', label: 'List', icon: 'list', bare: true },
                ],
                onPick: (view) => StoreMessage.PickedView({ view }),
              }),
            ),
        CopyButton(h, {
          key: 'link',
          props: {
            text: `${globalThis.location?.origin ?? ''}${options.link}`,
            what: 'a link to this folder',
            link: true,
          },
        }),
        Button(h, { size: 's', variant: 'primary', icon: 'upload' })
          .id(options.uploadId)
          .on('click', StoreMessage.ClickedUpload())
          .children('Upload'),
      ),
    );
};

/** Why a folder shows nothing, and what to do about it. */
export const nothingHere = (
  h: H,
  options: {
    readonly store: string;
    readonly prefix: string;
    readonly find: string;
    readonly uploadId: string;
  },
) => {
  const where = whereTo(options.store, options.prefix);
  return options.find === ''
    ? EmptyState(h, {
        icon: 'folder-open',
        title: `No files in ${where}`,
        action: [
          Button(h, { size: 's', icon: 'upload' })
            .on('click', StoreMessage.ClickedUpload())
            .children('Upload'),
        ],
      })
    : EmptyState(h, {
        icon: 'search',
        title: `No files in ${where} match “${options.find}”`,
        action: [ClearFilters(h, StoreMessage.ChangedText({ text: '' }), { quiet: false })],
      });
};

export const foot = (
  h: H,
  options: {
    readonly store: string;
    readonly prefix: string;
    readonly find: string;
    readonly found: { readonly files: number; readonly exact: boolean } | undefined;
    readonly whole: StorageUsage | undefined;
    /** Its folders, once they're all listed. */
    readonly folders: number | undefined;
    readonly files: number;
    /** `failed`: it says where that was, and no more. */
    readonly read: 'yes' | 'loading' | 'failed';
  },
) => {
  const { find, found, whole, folders } = options;
  const where = h.span.class('mono').children(whereTo(options.store, options.prefix));
  const files = (n: number, exact: boolean) =>
    `${fmtCount(n)}${exact ? '' : '+'} ${n === 1 ? 'file' : 'files'}`;
  const direct = found ?? { files: options.files, exact: folders !== undefined };
  const kids = folders === undefined || folders === 0 ? '' : counted(folders, 'folder');
  return h.div
    .key('foot')
    .class('st-foot tabular')
    .children(
      options.read === 'failed'
        ? h.span.children(where)
        : options.read === 'yes'
          ? h.span.children(
              [kids, direct.files === 0 && kids !== '' ? '' : files(direct.files, direct.exact)]
                .filter((words) => words !== '')
                .join(' and '),
              find === '' ? ' in ' : direct.files === 1 && kids === '' ? ' matches in ' : ' match in ',
              where,
            )
          : SkeletonText(h, '8,884 files in covers/items/'),
      options.read !== 'yes' || find !== '' || whole === undefined || whole.files === 0
        ? null
        : h.span.children(kids === '' ? bytesWords(whole) : `${bytesWords(whole)} in ${countedWords(whole)}`),
      found?.exact === false
        ? h.span.children(`ordered among the first ${fmtCount(found.files)} by name`)
        : null,
    );
};

/** At the page's foot: the files picked, and what to do with them. */
export const selectionBar = (
  h: H,
  options: {
    readonly selected: ReadonlyArray<Picked>;
    readonly public: boolean;
    readonly onDelete: StoreMessage;
  },
) => {
  const { selected } = options;
  const keys = selected.map((f) => f.key);
  return h.div
    .key('dock')
    .class('changebar-dock st-dock')
    .children(
      selected.length === 0
        ? null
        : h.div
            .key('selection')
            .class('changebar')
            .attrs({ role: 'toolbar', 'aria-label': 'Selected files' })
            .children(
              h.span
                .class('changebar-text tabular')
                .children(
                  `${fmtCount(selected.length)} selected`,
                  h.span
                    .class('t-small t-secondary')
                    .children(fmtBytes(selected.reduce((n, f) => n + f.size, 0))),
                ),
              Button(h, { size: 's', icon: 'download' })
                .on('click', StoreMessage.ClickedDownload({ keys }))
                .children('Download'),
              Button(h, { size: 's', icon: 'link' })
                .on('click', StoreMessage.ClickedCopyLinks({ keys }))
                .children(
                  options.public
                    ? keys.length === 1
                      ? 'Copy URL'
                      : 'Copy URLs'
                    : keys.length === 1
                      ? 'Copy download link'
                      : 'Copy download links',
                ),
              Button(h, { size: 's', icon: 'trash', variant: 'danger' })
                .on('click', options.onDelete)
                .children('Delete'),
              h.span.class('db-dock-sep').attr('aria-hidden', 'true'),
              IconButton(h, { icon: 'x', label: 'Clear selection', size: 's' })
                .attr('title', 'Clear selection (Esc)')
                .on('click', StoreMessage.ClearedSelection()),
            ),
    );
};

/** While files are over the page: where they'd go. */
export const dropTarget = (
  h: H,
  options: { readonly place: Place; readonly prefix: string; readonly public: boolean },
) =>
  h.div
    .key('drop')
    .class('st-drop')
    .children(
      h.div
        .class('st-drop-card')
        .children(
          Icon(h, 'cloud-upload', 'l'),
          h.h2.children(
            'Drop to upload to ',
            h.span.class('mono').children(whereTo(options.place.store, options.prefix)),
            ' on ',
            StagePill(h, options.place.stage),
          ),
          h.p.children(`Up to 5 GiB each · ${options.public ? 'public' : 'private'}`),
        ),
    );
