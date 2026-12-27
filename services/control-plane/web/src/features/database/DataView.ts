/**
 * What the data editor draws under its bar: the documents, or why there are none; the bars of what's
 * selected and what's waiting to be saved; and the open document while it isn't here.
 */
import '../../styles/data.css';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { valueWords } from '#domain/data-query';
import type { Field } from '#domain/documents';
import { fmtCount } from '#domain/format';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { Button, EmptyState, IconButton } from '../../ui/parts.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { CARDS_ID } from './cards.ts';
import { EditorMessage, type EditorModel, type HeldColumn } from './editorModel.ts';
import { countWords, grid, gridLoading, GRID_ID, MeasuresGrid, widthsOf } from './grid.ts';
import type { EditorProps, Now } from './now.ts';
import { PendingChanges } from './PendingChanges.ts';
import { scanChoice } from './plan.ts';
import { type Column, LEAD } from './rows.ts';

type H = Html.H<EditorMessage>;

const READ_ONLY = {
  undeclared:
    'The live deployment doesn’t declare this collection, so its documents can’t be checked or changed here.',
  sealed:
    'Some of its fields are encrypted in the browser of whoever wrote them, so its documents are only read here.',
  outdated:
    'The live deployment hasn’t used this collection yet, so how it stores documents isn’t known and they’re only read here. They can be changed once it uses the collection.',
} as const;
export const readOnlyWords = (why: keyof typeof READ_ONLY): string => READ_ONLY[why];

interface ViewOf {
  readonly props: EditorProps;
  readonly model: EditorModel;
  readonly now: Now;
}

export const dataBody = (
  h: H,
  options: ViewOf & {
    readonly sorts: (column: Column) => boolean;
    /** The documents as something other than a grid: a phone's cards. */
    readonly list: View.Content<EditorMessage> | undefined;
  },
) => {
  const { props, model, now, list } = options;
  const { collection, table } = props;
  if (now.asks && table !== undefined)
    return h.div
      .key('choice')
      .class('db-body')
      .children(scanChoice(h, { ...now.plan, table }));
  if (now.missing !== undefined && now.rows.length === 0)
    return empty(h, {
      icon: 'key',
      title: `Give ${now.missing} a value to read by`,
      action: null,
    });
  if (now.failure !== undefined && now.rows.length === 0)
    return h.div
      .key('failed')
      .class('db-body db-none')
      .children(
        ErrorState(h, {
          key: 'failed',
          props: { title: `Couldn’t read ${collection}`, inline: true, failure: now.failure },
        }),
      );
  if (now.loading)
    return (
      list ??
      h.div
        .key('grid')
        .class('db-grid-wrap')
        .children(
          gridLoading(h, {
            columns: now.structure.definition === undefined ? heldColumns(model.held) : now.columns,
            widths: model.widths,
            density: model.density,
          }),
        )
    );
  if (now.rows.length === 0 && now.plan.searching)
    return empty(h, { icon: 'scan-search', title: 'Looking through the table…', action: null });
  if (now.rows.length === 0) return nothing(h, options);
  const shownOf = now.total;
  const end = h.div
    .key('more')
    .class('db-more')
    .children(
      ShowMore(h, {
        list: list === undefined ? GRID_ID : CARDS_ID,
        count: now.rows.length,
        more: now.more,
        noun: 'more documents',
        text: 'Show 50 more',
        onMore: EditorMessage.ClickedMore(),
        // The arrow keys go on from there.
        ...(list === undefined
          ? { onLanded: (id: string) => EditorMessage.FocusedCell({ id, field: LEAD }) }
          : {}),
      }),
      h.span
        .class('t-small t-secondary tabular')
        .children(countWords(now.documents.length, shownOf?.documents, shownOf?.exact ?? true)),
    );
  if (list !== undefined) return h.div.key('list').class('contents').children(list, end);
  const { pinned } = widthsOf(now.columns, model.widths);
  return h.div
    .key('grid')
    .class('db-grid-wrap')
    .attr('data-stale', now.stale ? '' : undefined)
    .style({ '--db-pin-w': `${pinned}px` })
    .onMount(MeasuresGrid())
    .children(
      grid(h, {
        collection,
        rows: now.rows,
        changes: now.changes,
        columns: now.columns,
        widths: model.widths,
        density: model.density,
        cursor: model.cursor,
        edit: model.edit,
        left: model.left,
        selected: model.selected,
        open: now.open?.id,
        editable: props.known && now.readOnly === undefined,
        total: shownOf?.documents,
        sorted: now.sorted,
        sorts: options.sorts,
        dragging: model.drag?.field,
      }),
      end,
    );
};

const empty = (
  h: H,
  options: {
    readonly icon: Parameters<typeof Icon>[1];
    readonly title: string;
    readonly action: View.Content<EditorMessage> | null;
  },
) =>
  h.div
    .key('none')
    .class('db-body db-none')
    .children(
      EmptyState(h, {
        icon: options.icon,
        title: options.title,
        action: options.action === null ? undefined : [options.action],
      }),
    );

/** Nothing found, by what was asked for: the collection has none, no such document, or no match. */
const nothing = (h: H, { props, now }: ViewOf) => {
  const { collection, stage, query } = props;
  const editable = props.known && now.readOnly === undefined;
  const looked = now.plan.pages?.reduce((n, p) => n + p.read.scanned, 0) ?? 0;
  if (now.more._tag !== 'End')
    return empty(h, {
      icon: 'scan-search',
      title: `None in the first ${fmtCount(looked)} documents of the table`,
      action: Button(h, { size: 's', disabled: now.more._tag === 'Loading' })
        .on('click', EditorMessage.ClickedMore())
        .children(now.more._tag === 'Loading' ? 'Reading…' : 'Keep looking'),
    });
  if (now.get) {
    const name = [...Object.values(query.partition ?? {}), ...(query.sort?.values ?? [])].map((v) =>
      valueWords(undefined, v),
    );
    return empty(h, {
      icon: 'search',
      title: `No document ${name.join(' / ')} in ${collection}`,
      action: Button(h, { size: 's', icon: 'scan-search' })
        .on('click', EditorMessage.ClearedQuery())
        .children(`Scan ${collection}`),
    });
  }
  if (now.path !== undefined || (query.filters?.length ?? 0) > 0)
    return empty(h, {
      icon: 'search',
      title: 'No documents match',
      action: Button(h, { size: 's' })
        .on(
          'click',
          (query.filters?.length ?? 0) > 0
            ? EditorMessage.ChangedQuery({ query: { ...query, filters: [] } })
            : EditorMessage.ClearedQuery(),
        )
        .children((query.filters?.length ?? 0) > 0 ? 'Clear filters' : `Scan ${collection}`),
    });
  return empty(h, {
    icon: 'table-2',
    title: `No documents in ${collection} on ${stage} yet`,
    action: editable
      ? Button(h, { size: 's', icon: 'plus' })
          .on('click', EditorMessage.ClickedAdd())
          .children('Add document')
      : null,
  });
};

const stubField = (column: HeldColumn): Field => ({
  name: column.name,
  shape: { kind: column.number ? 'number' : 'string', label: '', nullable: false, schema: {} },
  role: column.role,
  indexed: [],
  ttl: false,
  required: false,
  declared: true,
  sealed: false,
});
/** The columns drawn last time, for the loading grid to stand where the documents will. */
const heldColumns = (held: ReadonlyArray<HeldColumn>): ReadonlyArray<Column> => {
  const pins = held.filter((c) => c.pinned).length;
  return held.map((c, i) => ({
    name: c.name,
    label: c.label,
    field: stubField(c),
    pin: c.pinned ? i : undefined,
    lastPin: c.pinned && i === pins - 1,
    width: c.width,
  }));
};

/** At the page's foot: what's selected and what to do with it, over the changes waiting to be saved. */
export const changeDock = (h: H, { props, model }: ViewOf) => {
  const n = model.selected.length;
  const ids = model.selected;
  return h.div
    .key('dock')
    .class('changebar-dock db-dock')
    .children(
      n === 0
        ? null
        : h.div
            .key('selection')
            .class('changebar')
            .attrs({ role: 'toolbar', 'aria-label': 'Selected documents' })
            .children(
              h.span.class('changebar-text tabular').children(`${fmtCount(n)} selected`),
              Button(h, { size: 's', icon: 'pencil' })
                .on('click', EditorMessage.ClickedBulkEdit())
                .children('Edit'),
              Button(h, { size: 's', icon: 'copy' })
                .on('click', EditorMessage.ClickedDuplicate({ ids }))
                .children('Duplicate'),
              Button(h, { size: 's', icon: 'trash', variant: 'danger' })
                .on('click', EditorMessage.ClickedDelete({ ids }))
                .children('Delete'),
              h.span.class('db-dock-sep').attr('aria-hidden', 'true'),
              IconButton(h, { icon: 'x', label: 'Clear selection', size: 's' }).on(
                'click',
                EditorMessage.ClearedSelection(),
              ),
            ),
      PendingChanges(h, {
        key: 'pending',
        props: {
          app: props.app,
          stage: props.stage,
          collection: props.collection,
          ...(props.definition === undefined ? {} : { definition: props.definition }),
          left: model.left,
          returnTo: GRID_ID,
        },
        onEmit: {
          Saved: (saved) => EditorMessage.Saved(saved),
          Found: ({ documents, gone }) => EditorMessage.Found({ documents, gone }),
          Emptied: () => EditorMessage.EmptiedQueue(),
          FoundMissing: ({ cells }) => EditorMessage.FoundMissing({ cells }),
        },
      }),
    );
};

/** The document a link names, while it's looked for or when it isn't among those read. */
export const absentDocument = (h: H, props: EditorProps, now: Now) => {
  const item = props.item ?? '';
  const named = now.structure.fields.some((f) => f.name === 'id' && f.role === undefined);
  return Inspector(h, {
    key: 'absent',
    props: { item, title: item, mono: true, label: 'Document', lead: true, still: true },
    onEmit: { RequestedClose: () => EditorMessage.ClosedDocument() },
    slots: {
      actions: null,
      body:
        now.absent === 'looking'
          ? h.div
              .class('grid gap-5')
              .attr('aria-hidden', 'true')
              .children(
                Array.from({ length: 6 }, (_, i) =>
                  h.div
                    .key(String(i))
                    .class('grid gap-2')
                    .children(
                      h.span.class('skeleton block h-2.5 w-24'),
                      h.span.class('skeleton block h-8 w-full'),
                    ),
                ),
              )
          : now.absent === 'failed'
            ? ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t read the document', failure: undefined, inline: true },
              })
            : EmptyState(h, {
                icon: 'search',
                title: `Not among the documents of ${props.collection}`,
                action:
                  named && now.documents.length > 0 && now.more._tag !== 'End'
                    ? [
                        Button(h, { size: 's', icon: 'scan-search' })
                          .on(
                            'click',
                            EditorMessage.ChangedQuery({
                              query: { filters: [{ field: 'id', op: 'eq', value: item }] },
                            }),
                          )
                          .children('Scan for it'),
                      ]
                    : undefined,
              }),
      foot: null,
    },
  });
};
