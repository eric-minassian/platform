/**
 * One of a stage's file stores: its files, to look at, upload, download and delete; and who reads
 * and writes it, and what was changed from here. The folder and the open file are in the address.
 */
import '../../../styles/storage.css';
import { nodeId } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { ItemActivity } from '../../../features/activity/ItemActivity.ts';
import { Callers } from '../../../features/database/Callers.ts';
import { storeUrl, UrlText } from '../../../features/storage/links.ts';
import { bytesWords, countedWords } from '../../../features/storage/listing.ts';
import { StoreFiles } from '../../../features/storage/StoreFiles.ts';
import { StoreRoute } from '../../../features/storage/storeModel.ts';
import { UploadsLive } from '../../../features/storage/uploads.ts';
import { hereOf, pageHref, pageTitle, stageOf, storeHref } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { DataLive, GetStorageUsage, ListStores } from '../../../queries/data.ts';
import { FilesLive } from '../../../queries/files.ts';
import { UsesLive } from '../../../queries/uses.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page, PageBody } from '../../../ui/Page.ts';
import { Section, SkeletonText } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';

export const StorePage = Html.component({
  name: 'StorePage',
  props: Schema.Struct({ route: StoreRoute }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    stores: {
      query: ListStores,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    usage: {
      query: GetStorageUsage,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        store: props.route.params.store,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    head: ({ props }) => [Head.title(pageTitle(props.route.params.store, props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app, store } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const { tab = 'files', ...kept } = route.search;
      const result = h.queries.stores;
      const failure = failureOf(result);
      const stores = AsyncResult.isSuccess(result) ? result.value : undefined;
      if (stores !== undefined && !stores.stores.includes(store))
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'store', store, `on ${stage}`),
            body: 'The live deployment doesn’t declare it.',
            action: { href: pageHref(app, 'Storage', here), label: 'All stores' },
          }),
        });
      const open = stores?.public.includes(store) === true;
      const url = AsyncResult.isSuccess(h.queries.summary)
        ? h.queries.summary.value.stages.find((s) => s.stage === stage)?.url
        : undefined;
      const usage = AsyncResult.isSuccess(h.queries.usage) ? h.queries.usage.value.stores[0] : undefined;
      // A tab keeps the folder, how it's shown and the open file, so the way back is to the same place.
      const tabHref = (to: 'activity' | undefined) =>
        storeHref(app, here, store, {
          tab: to,
          prefix: kept.prefix,
          q: kept.q,
          sort: kept.sort,
          view: kept.view,
          item: kept.item,
        });
      return Page(h, {
        title: store,
        subbar: Subbar(h, {
          label: `${store} views`,
          tabs: [
            { label: 'Files', href: tabHref(undefined), current: tab === 'files' },
            { label: 'Activity', href: tabHref('activity'), current: tab === 'activity' },
          ],
          end: h.div
            .class('st-access')
            .children(
              stores === undefined
                ? failure === undefined
                  ? SkeletonText(h, 'Private · links last 5 minutes')
                  : null
                : !open
                  ? [Icon(h, 'lock', 's'), 'Private · links last 5 minutes']
                  : [
                      Icon(h, 'globe', 's'),
                      url === undefined ? 'Public, served by the edge' : UrlText(h, storeUrl(url, store)),
                    ],
            ),
        }),
        body:
          failure !== undefined && stores === undefined
            ? PageBody(h, {
                children: ErrorState(h, {
                  key: 'failed',
                  props: { title: `Couldn’t load ${store}`, failure },
                }),
              })
            : tab === 'files'
              ? StoreFiles(h, { key: `files:${app}/${stage}/${store}`, props: { route } })
              : PageBody(h, {
                  children: [
                    Callers(h, {
                      key: `callers:${app}/${stage}/${store}`,
                      props: {
                        app,
                        stage,
                        here,
                        node: nodeId('store', store),
                        facts:
                          usage === undefined
                            ? []
                            : [
                                countedWords(usage.total),
                                `${bytesWords(usage.total)} · ${open ? 'public' : 'private'}`,
                              ],
                      },
                    }),
                    Section(h, {
                      title: 'Changes from the console',
                      children: [
                        ItemActivity(h, {
                          key: 'activity',
                          props: {
                            app,
                            stage,
                            here,
                            target: `${store}/`,
                            empty: 'Files uploaded or deleted from here are listed here.',
                          },
                        }),
                      ],
                    }),
                  ],
                }),
      });
    },
  })
  .pipe(Component.provide([DataLive, FilesLive, UploadsLive, UsesLive]));
