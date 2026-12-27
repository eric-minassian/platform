/**
 * One collection of a stage's table: its documents, to query and edit; how it's keyed and what its
 * documents are made of; who reads and writes it, and what was changed from here. The query and the
 * open document are in the address, so a link opens the same documents.
 */
import '../../../styles/database.css';
import { nodeId } from '@ericminassian/platform-core';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DataQuery } from '#domain/data-query';
import { structureOf } from '#domain/documents';
import { failureOf } from '#domain/errors';
import { counted, fmtBytes } from '#domain/format';
import { ItemActivity } from '../../../features/activity/ItemActivity.ts';
import { Callers } from '../../../features/database/Callers.ts';
import { DataEditor } from '../../../features/database/DataEditor.ts';
import { structureLoading, structureView } from '../../../features/database/Structure.ts';
import { collectionHref, hereOf, pageHref, pageTitle, stageOf } from '../../../links.ts';
import { DataLive, ListCollections } from '../../../queries/data.ts';
import { DocumentsLive, QueryData } from '../../../queries/documents.ts';
import { UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { awaited } from '../../../ui/held.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page, PageBody } from '../../../ui/Page.ts';
import { Section } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const CollectionRoute = AppRoute.subset(['Collection']);
type CollectionRoute = typeof CollectionRoute.Type;

const CollectionMessage = UiSchema.TaggedEnum({
  Queried: { query: DataQuery },
  OpenedDocument: { item: Schema.optional(Schema.String) },
});

const EVERYTHING: DataQuery = {};

/** What the address asks for. An older link names a partition by its key's value, whole. */
const queryOf = ({ search }: CollectionRoute): DataQuery =>
  search.f ??
  (search.partition === undefined || search.partition === ''
    ? EVERYTHING
    : { partition: { pk: search.partition } });

export const CollectionPage = Html.component({
  name: 'CollectionPage',
  props: Schema.Struct({ route: CollectionRoute }),
  model: Schema.Null,
  message: CollectionMessage,
  queries: {
    collections: {
      query: ListCollections,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    // What Structure shows a field's kind and a key's example from: the documents Data opens with.
    examples: {
      query: QueryData,
      args: ({ props }) =>
        props.route.search.tab === 'structure'
          ? {
              app: props.route.params.app,
              stage: stageOf(props.route),
              collection: props.route.params.collection,
              query: EVERYTHING,
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const { route } = $.props;
      const patch = (search: Partial<CollectionRoute['search']>, history: 'push' | 'replace') =>
        $.run(Router.patchSearch(CollectionRoute, route, search, { history }).pipe(Command.asNoop));
      switch (message._tag) {
        case 'Queried':
          return patch(
            {
              f: Object.keys(message.query).length === 0 ? undefined : message.query,
              partition: undefined,
              item: undefined,
            },
            'push',
          );
        case 'OpenedDocument':
          // Back closes what's open, however many documents were looked at in between.
          return patch(
            { item: message.item },
            route.search.item === undefined && message.item !== undefined ? 'push' : 'replace',
          );
        default:
          return absurd<never>(message);
      }
    },
    head: ({ props }) => [Head.title(pageTitle(props.route.params.collection, props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app, collection } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const tab = route.search.tab ?? 'data';
      const result = h.queries.collections;
      const failure = failureOf(result);
      const all = AsyncResult.isSuccess(result) ? result.value.collections : undefined;
      const read = all?.find((c) => c.name === collection);
      if (all !== undefined && read === undefined)
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'collection', collection, `on ${stage}`),
            body: 'Its table has no documents of it, and the live deployment doesn’t declare it.',
            action: { href: pageHref(app, 'Database', here), label: 'All collections' },
          }),
        });
      const definition = read?.definition;
      const structure = `structure:${app}/${stage}/${collection}`;
      const waits = awaited(h.queries.examples);
      const examples = Option.getOrUndefined(AsyncResult.value(h.queries.examples))?.items ?? [];
      const tabHref = (to: CollectionRoute['search']['tab']) =>
        collectionHref(app, here, collection, to === undefined ? {} : { tab: to });
      return Page(h, {
        title: collection,
        subbar: Subbar(h, {
          label: `${collection} views`,
          tabs: [
            { label: 'Data', href: tabHref(undefined), current: tab === 'data' },
            { label: 'Structure', href: tabHref('structure'), current: tab === 'structure' },
            { label: 'Activity', href: tabHref('activity'), current: tab === 'activity' },
          ],
        }),
        body:
          failure !== undefined && all === undefined
            ? PageBody(h, {
                children: ErrorState(h, {
                  key: 'failed',
                  props: { title: `Couldn’t load ${collection}`, failure },
                }),
              })
            : tab === 'activity'
              ? PageBody(h, {
                  children: [
                    Callers(h, {
                      key: `callers:${app}/${stage}/${collection}`,
                      props: {
                        app,
                        stage,
                        here,
                        node: nodeId('collection', collection),
                        facts:
                          read?.size === undefined
                            ? []
                            : [
                                `${read.size.exact ? '' : '~'}${counted(read.size.documents, 'document')}`,
                                [
                                  `${read.size.exact ? '' : '~'}${fmtBytes(read.size.bytes)}`,
                                  ...(definition === undefined
                                    ? []
                                    : [[...definition.partition, ...definition.sort].join(' / ')]),
                                ].join(' · '),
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
                            target: `${collection}/`,
                            empty: 'Documents added, edited or deleted from here are listed here.',
                          },
                        }),
                      ],
                    }),
                  ],
                })
              : tab === 'structure'
                ? PageBody(h, {
                    children:
                      // Without a definition, its fields are told by the documents.
                      read === undefined || (definition === undefined && waits)
                        ? structureLoading(h, structure)
                        : structureView(h, {
                            table: `${app}-${stage}`,
                            collection,
                            definition,
                            outdated: read.outdated === true,
                            structure: structureOf(
                              definition,
                              examples.map((d) => d.document),
                            ),
                            size: read.size,
                            example: waits ? undefined : (examples[0]?.document ?? null),
                            held: structure,
                          }),
                  })
                : DataEditor(h, {
                    key: `data:${app}/${stage}/${collection}`,
                    props: {
                      app,
                      stage,
                      collection,
                      known: all !== undefined,
                      ...(definition === undefined ? {} : { definition }),
                      ...(read?.outdated === undefined ? {} : { outdated: read.outdated }),
                      ...(read?.size === undefined ? {} : { size: read.size }),
                      ...(all === undefined || all.some((c) => c.size === undefined)
                        ? {}
                        : {
                            table: {
                              documents: all.reduce((n, c) => n + (c.size?.documents ?? 0), 0),
                              bytes: all.reduce((n, c) => n + (c.size?.bytes ?? 0), 0),
                            },
                          }),
                      query: queryOf(route),
                      ...(route.search.item === undefined ? {} : { item: route.search.item }),
                    },
                    onEmit: {
                      Queried: ({ query }) => CollectionMessage.Queried({ query }),
                      Opened: ({ item }) =>
                        CollectionMessage.OpenedDocument(item === undefined ? {} : { item }),
                    },
                  }),
      });
    },
  })
  .pipe(Component.provide([DataLive, DocumentsLive, UsesLive]));
