/**
 * A store's files: where its bytes are, and the folder the address names, as tiles or a table, with
 * the open file beside them. Files are picked to download, link to or delete; uploads come from the
 * button or are dropped anywhere on the page, and each is reviewed before a byte is written.
 */
import { PROD_STAGE, type StorageUsage } from '@ericminassian/platform-core';
import { Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, type Query, Router } from 'effect/ui';
import { Html, HtmlFiles, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { counted, fmtCount } from '#domain/format';
import { hereOf, stageOf, storeHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetStorageUsage, ListStores } from '../../queries/data.ts';
import { DeleteFiles, type FileOrder, FindReplaced, GetFileLinks, ListFolder } from '../../queries/files.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { PHONE, viewportFrom } from '../../shell/viewport.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { focusMade } from '../../ui/focus.ts';
import { PageBody } from '../../ui/Page.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { filePanel } from './FilePanel.ts';
import { CopyLinks, fileUrl, linkEnds, SaveFiles, storeUrl } from './links.ts';
import { listingLoading, type ListingView, phoneList, rows, tiles } from './listing.ts';
import { cannotSend, deleteReview, uploadReview } from './reviews.ts';
import {
  type Deletion,
  type Draft,
  Listed,
  listedMemory,
  type Picked,
  placeIn,
  StoreMessage,
  StoreModel,
  StoreRoute,
} from './storeModel.ts';
import { bucketBar, dropTarget, foot, nothingHere, selectionBar, toolbar } from './storeParts.ts';
import { Tray, trayTitleId } from './Tray.ts';
import {
  HoldFiles,
  LetFilesGo,
  onUploads,
  type Place,
  placeKey,
  ShowsUploads,
  StartUpload,
  UploadAgain,
} from './uploads.ts';

const RememberListed = Command.make(
  'RememberFiles',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

/** Asks for what's typed once the typing pauses; emptied, or cleared by a button, at once. */
const SettleText = Command.make(
  'SettleText',
  { args: { text: Schema.String, prefix: Schema.String }, mode: 'switch' },
  ({ text, prefix }) =>
    Effect.sleep(text === '' ? 0 : TYPING_PAUSE).pipe(Effect.as(StoreMessage.SettledText({ text, prefix }))),
);
const TYPING_PAUSE = '200 millis';

const placeOf = (route: StoreRoute): Place => ({
  app: route.params.app,
  stage: stageOf(route),
  store: route.params.store,
});
const orderOf = (route: StoreRoute): FileOrder => route.search.sort ?? 'newest';
const listedKey = (route: StoreRoute) => `${placeKey(placeOf(route))}/${placeIn(route).prefix}`;

const isPublic = (
  stores: AsyncResult.AsyncResult<{ readonly public: ReadonlyArray<string> }, unknown>,
  store: string,
): boolean => AsyncResult.isSuccess(stores) && stores.value.public.includes(store);

/** A public store opens as pictures, a private one as a table, until the address says. */
const viewOf = (route: StoreRoute, open: boolean): 'grid' | 'list' =>
  route.search.view ?? (open ? 'grid' : 'list');

const failedToast = (title: string) =>
  ({ _tag: 'RequestedAdd', toast: { id: 'files', title, type: 'error' } }) as const;

const FocusUpload = Command.make('FocusUpload', { args: { upload: Schema.String } }, ({ upload }) =>
  focusMade(() => document.getElementById(trayTitleId(upload))),
);

const FILES_ID = 'store-files';
const UPLOAD_ID = 'store-upload';

export const StoreFiles = Html.component({
  name: 'StoreFiles',
  props: Schema.Struct({ route: StoreRoute }),
  model: StoreModel,
  message: StoreMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    stores: {
      query: ListStores,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    usage: { query: GetStorageUsage, args: ({ props }) => placeOf(props.route) },
    folder: {
      query: ListFolder,
      args: ({ props: { route }, model, queries }) =>
        // What a store opens as depends on who reads it, and what's asked on what it opens as.
        AsyncResult.isSuccess(queries.stores) || route.search.view !== undefined
          ? {
              ...placeOf(route),
              ...placeIn(route),
              order: orderOf(route),
              details: !model.phone && viewOf(route, isPublic(queries.stores, route.params.store)) === 'list',
            }
          : undefined,
      onChange: () => StoreMessage.ChangedFolder(),
    },
    /** What the folders in this one hold; the store's own count has those at its top. */
    counted: {
      query: GetStorageUsage,
      args: ({ props: { route }, queries }) => {
        const { prefix } = placeIn(route);
        const holds =
          AsyncResult.isSuccess(queries.folder) &&
          queries.folder.value.pages.some((page) => page.folders.length > 0);
        const known =
          AsyncResult.isSuccess(queries.usage) &&
          queries.usage.value.stores[0]?.folders.some((f) => f.prefix === prefix) === true;
        return prefix === '' || (known && !holds) || !AsyncResult.isSuccess(queries.usage)
          ? undefined
          : { ...placeOf(route), prefix };
      },
      dropPrevious: true,
    },
  },
  restore: false,
}).make({
  init: () => ({
    selected: [],
    anchor: null,
    typed: null,
    dragged: false,
    draft: null,
    deletion: null,
    uploads: [],
    answered: null,
    phone: viewportFrom((q) => globalThis.matchMedia?.(q).matches).phone,
  }),
  subscriptions: ({ props, model }) => [
    onUploads(placeOf(props.route), (uploads) => StoreMessage.ChangedUploads({ uploads })),
    HtmlSubscription.onMediaQuery(PHONE, (phone) => StoreMessage.ChangedPhone({ phone })),
    model.selected.length > 0 &&
    props.route.search.item === undefined &&
    model.draft?.open !== true &&
    model.deletion?.open !== true
      ? HtmlSubscription.shortcuts([{ key: 'Escape', message: StoreMessage.ClearedSelection() }])
      : null,
  ],
  update: ($, message) => {
    const { route } = $.props;
    const { model } = $;
    const place = placeOf(route);
    const { prefix } = placeIn(route);
    const patch = (search: Partial<StoreRoute['search']>, history: 'push' | 'replace') =>
      $.run(Router.patchSearch(StoreRoute, route, search, { history }).pipe(Command.asNoop));
    const listed = AsyncResult.isSuccess($.queries.folder) ? $.queries.folder.value.items : [];
    const pickedOf = (keys: ReadonlyArray<string>): ReadonlyArray<Picked> =>
      listed.filter((f) => keys.includes(f.key)).map(({ key, size }) => ({ key, size }));
    const check = (draft: Pick<Draft, 'files' | 'prefix'>) =>
      FindReplaced.make({
        ...place,
        files: draft.files
          .filter((f) => cannotSend(f) === undefined)
          .map((f) => ({ key: draft.prefix + f.name, size: f.size })),
      }).pipe(
        Command.match({
          onSuccess: (there) => StoreMessage.FoundReplaced({ there }),
          onFailure: (failure) => StoreMessage.FailedReplaced({ reason: failureMessage(failure) }),
        }),
      );
    const review = (asked: Pick<Draft, 'prefix' | 'files' | 'again'>) => {
      const draft: Draft = { ...asked, open: true, there: null, problem: null };
      return $.evolve({ draft }).run(check(draft));
    };
    const replace = (upload: string, file: string) =>
      UploadAgain.make({ place, upload, replace: file }).pipe(Command.asNoop);
    const links = (keys: ReadonlyArray<string>, then: 'GotDownloads' | 'GotLinks') =>
      GetFileLinks.make({ ...place, keys, download: true }).pipe(
        Command.match({
          onSuccess: (urls) => StoreMessage[then]({ urls }),
          onFailure: (failure) => StoreMessage.FailedLinks({ reason: failureMessage(failure) }),
        }),
      );
    const copy = (texts: ReadonlyArray<string>, open: boolean) =>
      CopyLinks.make({ texts }).pipe(
        Command.map(({ ok, at }) => StoreMessage.CopiedLinks({ ok, at, count: texts.length, public: open })),
      );
    const toasted = (title: string) =>
      $.send(ToastProvider, { _tag: 'RequestedAdd', toast: { id: 'files', title, type: 'success' } });
    switch (message._tag) {
      case 'ChangedText':
        return $.evolve({ typed: message.text }).run(SettleText.make({ text: message.text, prefix }));
      case 'SettledText':
        return message.prefix !== prefix
          ? $.evolve({ typed: null })
          : $.evolve({ typed: null }).run(
              Router.patchSearch(
                StoreRoute,
                route,
                {
                  q: message.text === '' ? undefined : message.text,
                  // An older link's search was the end of its prefix: it goes with it.
                  prefix: prefix === '' ? undefined : prefix,
                },
                { history: 'replace' },
              ).pipe(Command.asNoop),
            );
      case 'PickedOrder':
        return patch(
          { sort: message.order === 'largest' || message.order === 'name' ? message.order : undefined },
          'replace',
        );
      case 'PickedView':
        return patch({ view: message.view }, 'replace');
      case 'ClickedMore':
        return $.loadMore('folder');
      case 'ChangedFolder': {
        const folder = $.queries.folder;
        if (!AsyncResult.isSuccess(folder) || folder.waiting) return $.model;
        const { items, pages } = folder.value;
        // Files picked in another folder went with it.
        const step =
          model.answered === prefix
            ? $.evolve({ answered: prefix })
            : $.evolve({ answered: prefix, selected: [], anchor: null });
        return route.search.q !== undefined || pages.length > 1
          ? step
          : step.run(
              RememberListed.make({
                key: listedKey(route),
                listed: {
                  folders: pages.flatMap((p) => p.folders).length,
                  files: items.length,
                  public: isPublic($.queries.stores, place.store),
                },
              }).pipe(Command.asNoop),
            );
      }
      case 'ChangedPhone':
        return $.evolve({ phone: message.phone, ...(message.phone ? { selected: [], anchor: null } : {}) });
      case 'OpenedFile':
        // Back closes what's open, however many files were looked at in between.
        return patch(
          { item: route.search.item === message.key ? undefined : message.key },
          route.search.item === undefined ? 'push' : 'replace',
        );
      case 'ClosedFile':
        return patch({ item: undefined }, 'replace');
      case 'ToggledFile': {
        const { key, range } = message;
        const keys = listed.map((f) => f.key);
        const from = model.anchor === null ? -1 : keys.indexOf(model.anchor);
        const to = keys.indexOf(key);
        if (range && from >= 0 && to >= 0) {
          const span = pickedOf(keys.slice(Math.min(from, to), Math.max(from, to) + 1));
          const has = new Set(span.map((f) => f.key));
          return $.evolve({ selected: [...model.selected.filter((f) => !has.has(f.key)), ...span] });
        }
        return $.evolve({
          anchor: key,
          selected: model.selected.some((f) => f.key === key)
            ? model.selected.filter((f) => f.key !== key)
            : [...model.selected, ...pickedOf([key])],
        });
      }
      case 'ToggledAll':
        return $.evolve({
          anchor: null,
          selected: listed.every((f) => model.selected.some((s) => s.key === f.key))
            ? []
            : pickedOf(listed.map((f) => f.key)),
        });
      case 'ClearedSelection':
        return $.evolve({ selected: [], anchor: null });
      case 'ClickedDownload':
        return $.run(links(message.keys, 'GotDownloads'));
      case 'GotDownloads':
        return toasted(
          message.urls.length === 1
            ? 'Download started'
            : `Downloading ${fmtCount(message.urls.length)} files`,
        ).run(SaveFiles.make({ urls: message.urls }).pipe(Command.asNoop));
      case 'ClickedCopyLinks': {
        if (!isPublic($.queries.stores, place.store)) return $.run(links(message.keys, 'GotLinks'));
        const base = baseUrl($.queries.summary, place);
        return base === undefined
          ? $.send(ToastProvider, failedToast(`Couldn’t read ${place.stage}’s address`))
          : $.run(
              copy(
                message.keys.map((key) => fileUrl(base, key)),
                true,
              ),
            );
      }
      case 'GotLinks':
        return $.run(copy(message.urls, false));
      case 'CopiedLinks': {
        const { ok, count } = message;
        if (!ok) return $.send(ToastProvider, failedToast('Couldn’t copy to the clipboard'));
        if (message.public)
          return toasted(count === 1 ? 'Copied the public URL' : `Copied ${fmtCount(count)} public URLs`);
        const until = linkEnds($.reads.prefs?.utc ?? false, message.at);
        return toasted(
          count === 1
            ? `Copied a download link. It works until ${until}.`
            : `Copied ${fmtCount(count)} download links. They work until ${until}.`,
        );
      }
      case 'FailedLinks':
        return $.send(ToastProvider, failedToast(message.reason));

      case 'ClickedDelete': {
        const gone = new Set(message.files.map((f) => f.key));
        const last = listed.findLastIndex((f) => gone.has(f.key));
        const left = listed.filter((f) => !gone.has(f.key));
        const next = listed.slice(last + 1).find((f) => !gone.has(f.key)) ?? left.at(-1);
        return $.evolve({
          deletion: {
            open: true,
            files: message.files,
            typed: '',
            running: false,
            error: null,
            next: next?.key ?? null,
          },
        });
      }
      case 'TypedName':
        return $.evolve({ deletion: changed(model.deletion, { typed: message.value }) });
      case 'ClosedDeletion':
        return $.evolve({ deletion: changed(model.deletion, { open: false }) });
      case 'ConfirmedDeletion':
        return model.deletion === null
          ? $.model
          : $.evolve({ deletion: { ...model.deletion, running: true, error: null } }).run(
              DeleteFiles.make({ ...place, keys: model.deletion.files.map((f) => f.key) }).pipe(
                Command.match({
                  onSuccess: () => StoreMessage.FinishedDeletion({ problem: null }),
                  onFailure: (failure) => StoreMessage.FinishedDeletion({ problem: failureMessage(failure) }),
                }),
              ),
            );
      case 'FinishedDeletion': {
        const { deletion } = model;
        if (deletion === null) return $.model;
        if (message.problem !== null)
          return $.evolve({ deletion: { ...deletion, running: false, error: message.problem } });
        const gone = new Set(deletion.files.map((f) => f.key));
        const n = deletion.files.length;
        const step = $.evolve({
          deletion: { ...deletion, open: false, running: false },
          selected: model.selected.filter((f) => !gone.has(f.key)),
          anchor: null,
        }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: 'files',
            title: `Deleted ${counted(n, 'file')} from ${place.stage}`,
            type: 'success',
          },
        });
        return route.search.item !== undefined && gone.has(route.search.item)
          ? step.run(
              Router.patchSearch(StoreRoute, route, { item: undefined }, { history: 'replace' }).pipe(
                Command.asNoop,
              ),
            )
          : step;
      }

      case 'ClickedUpload':
        return $.run(
          HtmlFiles.pick(({ files }) => StoreMessage.ChoseFiles({ files: [...files] }), { multiple: true }),
        );
      case 'DraggedIn':
        return $.evolve({ dragged: true });
      case 'DraggedOut':
        return $.evolve({ dragged: false });
      case 'ChoseFiles': {
        // One name is one file there: the last of those that share it.
        const named = new Map(message.files.map((file) => [file.name, file]));
        const step = $.evolve({ dragged: false });
        return named.size === 0
          ? step
          : step.run(
              HoldFiles.make({ files: [...named.values()] }).pipe(
                Command.map((files) => StoreMessage.HeldFiles({ files })),
              ),
            );
      }
      case 'HeldFiles': {
        return review({ prefix, files: message.files, again: null });
      }
      case 'FoundReplaced':
        return $.evolve({ draft: changed(model.draft, { there: message.there, problem: null }) });
      case 'FailedReplaced':
        return $.evolve({ draft: changed(model.draft, { problem: message.reason }) });
      case 'ClickedCheckAgain':
        return model.draft === null
          ? $.model
          : $.evolve({ draft: { ...model.draft, problem: null } }).run(check(model.draft));
      case 'LeftOut': {
        const { draft } = model;
        if (draft === null) return $.model;
        return $.evolve({
          draft: { ...draft, files: draft.files.filter((f) => f.id !== message.id) },
        }).run(LetFilesGo.make({ ids: [message.id] }).pipe(Command.asNoop));
      }
      case 'ClosedUpload': {
        const { draft } = model;
        if (draft === null) return $.model;
        const closed = $.evolve({ draft: { ...draft, open: false } });
        // One the tray asked about is still the tray's.
        return draft.again === null
          ? closed.run(LetFilesGo.make({ ids: draft.files.map((f) => f.id) }).pipe(Command.asNoop))
          : closed;
      }
      case 'StartedUpload':
        return $.run(FocusUpload.make({ upload: message.upload }).pipe(Command.asNoop));
      case 'ConfirmedUpload': {
        const { draft } = model;
        if (draft === null || draft.there === null) return $.model;
        const there = new Set(draft.there.map((f) => f.key));
        const agreed = $.evolve({ draft: { ...draft, open: false } });
        const { again } = draft;
        if (again !== null) return agreed.run(...draft.files.map((file) => replace(again, file.id)));
        return agreed.run(
          StartUpload.make({
            place,
            prefix: draft.prefix,
            files: draft.files.map((file) => {
              const key = draft.prefix + file.name;
              return { ...file, key, replaces: there.has(key) };
            }),
          }).pipe(Command.map((upload) => StoreMessage.StartedUpload({ upload }))),
        );
      }
      case 'ChangedUploads':
        return $.evolve({ uploads: message.uploads });
      case 'AskedReplace': {
        const upload = model.uploads.find((u) => u.id === message.upload);
        const file = upload?.files.find((f) => f.id === message.file);
        if (upload === undefined || file === undefined) return $.model;
        // What visitors load now is reviewed before it's written over, as it is on the way in.
        return place.stage === PROD_STAGE
          ? review({ prefix: upload.prefix, files: [file], again: upload.id })
          : $.run(replace(upload.id, file.id));
      }
      default:
        return message satisfies never;
    }
  },
  view: (h, model) => {
    const { route } = h.props;
    const { app, store } = route.params;
    const place = placeOf(route);
    const here = hereOf(route);
    const { prefix, find } = placeIn(route);
    const { item } = route.search;
    const order = orderOf(route);
    const open = isPublic(h.queries.stores, store);
    const remembered = listedMemory.read(listedKey(route));
    // What a store opens as, until it's known who reads it: as it did last time.
    const opensAs = AsyncResult.isSuccess(h.queries.stores) ? open : remembered?.public !== false;
    const as = model.phone ? 'phone' : viewOf(route, opensAs);
    const usage = AsyncResult.isSuccess(h.queries.usage) ? h.queries.usage.value.stores[0] : undefined;
    const within = AsyncResult.isSuccess(h.queries.counted) ? h.queries.counted.value.stores[0] : undefined;

    const result = h.queries.folder;
    const value = AsyncResult.isSuccess(result) ? result.value : undefined;
    // Another folder's files say nothing of this one; the same folder's, ordered or searched before, stand
    // in.
    const read = value !== undefined && (!result.waiting || model.answered === prefix) ? value : undefined;
    const failure = read === undefined ? failureOf(result) : undefined;
    const folders = read?.pages.flatMap((page) => page.folders) ?? [];
    const files = read?.items ?? [];
    const more: Query.More<ApiFailure> = read?.more ?? { _tag: 'End' };
    const found = read?.pages[0]?.found;

    const search = { ...route.search, item: undefined };
    const folderHref = (to: string) =>
      storeHref(app, here, store, {
        prefix: to === '' ? undefined : to,
        sort: route.search.sort,
        view: route.search.view,
      });
    /** What a folder holds, from whichever count has it. */
    const usageOf = (folder: string): StorageUsage | undefined =>
      [within, usage].flatMap((u) => u?.folders ?? []).find((f) => f.prefix === folder && folder !== '');
    const whole = prefix === '' ? usage?.total : (within?.total ?? usageOf(prefix));

    const listing: ListingView = {
      place,
      prefix,
      folders,
      files,
      counted: usageOf,
      selected: new Set(model.selected.map((f) => f.key)),
      open: item,
      fresh: new Set(
        model.uploads.flatMap((u) => u.files.flatMap((f) => (f.state === 'sent' ? [f.key] : []))),
      ),
      folderHref,
      fileHref: (key) => storeHref(app, here, store, { ...search, item: key }),
      order,
      detailing: result.waiting,
      utc: h.reads.prefs?.utc === true,
    };
    const none = read !== undefined && folders.length === 0 && files.length === 0;
    const area = h.div
      .key('area')
      .id(FILES_ID)
      .class('st-area')
      .attrs({
        tabindex: '-1',
        'data-as': as,
        'data-stale': read !== undefined && result.waiting && more._tag !== 'Loading' ? '' : undefined,
      })
      .children(
        failure !== undefined
          ? ErrorState(h, {
              key: 'failed',
              props: { title: `Couldn’t read ${store}/${prefix}`, inline: true, failure },
            })
          : read === undefined
            ? listingLoading(h, as, remembered, order)
            : none
              ? nothingHere(h, { store, prefix, find, uploadId: UPLOAD_ID })
              : [
                  (as === 'grid'
                    ? tiles(h, listing)
                    : as === 'list'
                      ? rows(h, listing)
                      : phoneList(h, listing)
                  ).key(as),
                  // Right after the list: it hands focus on to the first file it brings.
                  ShowMore(h, {
                    list: FILES_ID,
                    count: folders.length + files.length,
                    more,
                    noun: 'more files',
                    text: 'Show more files',
                    onMore: StoreMessage.ClickedMore(),
                  }).key('more'),
                  more._tag === 'End' || (found === undefined && whole === undefined)
                    ? null
                    : h.span
                        .key('listed')
                        .class('st-listed tabular')
                        .children(
                          `${fmtCount(files.length)} of ${fmtCount(found?.files ?? whole?.files ?? 0)}${(found ?? whole)?.exact === false ? '+' : ''}`,
                        ),
                ],
      );

    const deleting = (keys: ReadonlyArray<Picked>) => StoreMessage.ClickedDelete({ files: keys });
    return PageBody(h, {
      fill: !model.phone,
      bleed: true,
      inspector:
        item === undefined
          ? undefined
          : filePanel(h, {
              place,
              here,
              file: item,
              public: open,
              onClose: StoreMessage.ClosedFile(),
              onDownload: StoreMessage.ClickedDownload({ keys: [item] }),
              onCopy: StoreMessage.ClickedCopyLinks({ keys: [item] }),
              onDelete: (size) => deleting([{ key: item, size }]),
            }),
      children: [
        h.div
          .key('main')
          .class('st-main')
          .onMount(ShowsUploads({ place: placeKey(place) }))
          .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
          .on('dragenter', StoreMessage.DraggedIn())
          .on('dragleave', StoreMessage.DraggedOut())
          .on('drop', ({ files: dropped }) => StoreMessage.ChoseFiles({ files: [...dropped] }))
          .children(
            bucketBar(h, {
              usage,
              loading: AsyncResult.isInitial(h.queries.usage),
              failed: failureOf(h.queries.usage) !== undefined,
              prefix,
              folderHref,
            }),
            toolbar(h, {
              place,
              prefix,
              text: model.typed ?? find,
              order,
              as,
              folderHref,
              link: folderHref(prefix),
              uploadId: UPLOAD_ID,
            }),
            area,
            model.phone
              ? null
              : foot(h, {
                  store,
                  prefix,
                  find,
                  found,
                  whole,
                  folders: more._tag === 'End' ? folders.length : undefined,
                  files: files.length,
                  read: read !== undefined ? 'yes' : failure !== undefined ? 'failed' : 'loading',
                }),
            model.dragged ? dropTarget(h, { place, prefix, public: open }) : null,
          ),
        selectionBar(h, {
          selected: model.phone ? [] : model.selected,
          public: open,
          onDelete: deleting(model.selected),
        }),
        Tray(h, {
          key: 'tray',
          props: { place, here, uploads: model.uploads },
          onEmit: { AskedReplace: ({ upload, file }) => StoreMessage.AskedReplace({ upload, file }) },
        }),
        uploadReview(h, {
          draft: model.draft,
          place,
          public: open,
          returnTo: UPLOAD_ID,
        }),
        deleteReview(h, {
          deletion: model.deletion,
          place,
          prefix,
          public: open,
          rowId: (key) => h.id('file', key),
          listId: FILES_ID,
        }),
      ],
    });
  },
});

const changed = <A extends Draft | Deletion>(now: A | null, to: Partial<A>): A | null =>
  now === null ? null : { ...now, ...to };

/** Where the edge serves the stage's public files; undefined until the app is read. */
const baseUrl = (
  summary: AsyncResult.AsyncResult<
    { readonly stages: ReadonlyArray<{ readonly stage: string; readonly url: string }> },
    unknown
  >,
  { stage, store }: Place,
): string | undefined => {
  const url = Option.getOrUndefined(AsyncResult.value(summary))?.stages.find((s) => s.stage === stage)?.url;
  return url === undefined ? undefined : storeUrl(url, store);
};
