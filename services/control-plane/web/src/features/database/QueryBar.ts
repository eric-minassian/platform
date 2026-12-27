/**
 * How the documents are read, and how they're shown: the key and its conditions as one control,
 * each part opening what edits it; the filters after it; columns, density, export and a new
 * document. In a narrow column it folds a step at a time (`FitsBar`). On a phone it's the query in
 * two lines and a sheet to change it in.
 *
 * It owns what's being typed. A finished query is the page's: it goes in the address.
 */
import { CollectionDefinition, DataFilter, SortCondition } from '@ericminassian/platform-core';
import { absurd, Effect, Schema, Stream } from 'effect';
import { Command, Component, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ListNavigation, Popover, Typeahead } from 'effect/ui/kit';
import {
  DataQuery,
  type FilterOp,
  filterOps,
  filterSign,
  type KeyPath,
  type KeyValue,
  pathOf,
  pathsOf,
  queryFor,
  readFilterValue,
  readKeyValue,
  shortWords,
  SORT_OPS,
  type SortOp,
  takesValue,
  unanswered,
  valueWords,
} from '#domain/data-query';
import { AnyStructure, type Field, type Structure } from '#domain/documents';
import { fmtBytes, fmtCount } from '#domain/format';
import { editText, typeWords } from '#domain/shapes';
import { Segments } from '../../ui/Filters.ts';
import { HeldWidth, HoldsBoxes, Slots } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { HoldsKeys } from '../../ui/HoldsKeys.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { PhoneSheet } from '../../ui/PhoneSheet.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { Density, ExportOf } from './editorModel.ts';
import { choicesFor, fieldWords } from './grid.ts';

// ---------------------------------------------------------------------------
// The query as the bar's parts, and back
// ---------------------------------------------------------------------------

/** Which key it reads by, as a menu's value: `scan`, `key`, or `index:byTag`. */
const modeOf = (query: DataQuery): string =>
  query.index !== undefined ? `index:${query.index}` : query.partition !== undefined ? 'key' : 'scan';

const pathOfMode = (mode: string, definition: CollectionDefinition | undefined): KeyPath | undefined =>
  mode === 'scan'
    ? undefined
    : pathsOf(definition).find((p) => (p.index === undefined ? 'key' : `index:${p.index}`) === mode);

const fieldOf = (structure: Structure, name: string): Field | undefined =>
  structure.fields.find((f) => f.name === name);

/** The field a path's sort conditions are typed for; none when the sort key is several fields as one. */
const sortField = (structure: Structure, path: KeyPath): Field | undefined =>
  path.sort.length === 1 ? fieldOf(structure, path.sort[0]!) : undefined;

const typedOf = (field: Field | undefined, value: KeyValue | undefined): string =>
  value === undefined ? '' : field === undefined ? String(value) : editText(field.shape, value);

const readPartition = (
  path: KeyPath,
  structure: Structure,
  typed: Readonly<Record<string, string>>,
):
  | { readonly partition: Record<string, KeyValue> }
  | { readonly field: string; readonly problem: string } => {
  const partition: Record<string, KeyValue> = {};
  for (const field of path.partition) {
    const read = readKeyValue(fieldOf(structure, field), typed[field] ?? '', 'partition');
    if ('problem' in read) return { field, problem: read.problem };
    partition[field] = read.value;
  }
  return { partition };
};

const readSort = (
  path: KeyPath,
  structure: Structure,
  op: SortOp,
  typed: ReadonlyArray<string>,
): { readonly sort: SortCondition | undefined } | { readonly problem: string } => {
  const wanted = op === 'between' ? typed.slice(0, 2) : typed.slice(0, 1);
  if (wanted.every((t) => t.trim() === '')) return { sort: undefined };
  const values: Array<KeyValue> = [];
  for (const text of wanted) {
    const read = readKeyValue(sortField(structure, path), text, op);
    if ('problem' in read) return { problem: read.problem };
    values.push(read.value);
  }
  return { sort: { op, values } };
};

const withFilters = (query: DataQuery, filters: ReadonlyArray<DataFilter>): DataQuery => {
  const { filters: _, ...rest } = query;
  return filters.length === 0 ? rest : { ...rest, filters };
};

/** A filter in words, for its chip: `tags contains "search"`. */
const filterWords = (structure: Structure, { field, op, value }: DataFilter) => ({
  field,
  sign: filterSign(op),
  value: takesValue(op)
    ? typeof value === 'string' && fieldOf(structure, field)?.shape.kind !== 'datetime'
      ? JSON.stringify(value)
      : valueWords(fieldOf(structure, field)?.shape, value)
    : '',
});

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

/** What a part of the bar opens. */
const Panel = Schema.Literals(['key', 'sort', 'filter', 'columns']);
type Panel = typeof Panel.Type;

const DraftFilter = Schema.Struct({
  /** Which of the query's filters it edits; null for a new one. */
  at: Schema.NullOr(Schema.Finite),
  field: Schema.NullOr(Schema.String),
  op: DataFilter.fields.op,
  text: Schema.String,
});
const NO_FILTER: typeof DraftFilter.Type = { at: null, field: null, op: 'eq', text: '' };

const BarMessage = UiSchema.TaggedEnum({
  RequestedOpen: { panel: Panel, trigger: Schema.NullOr(Schema.String), at: Schema.NullOr(Schema.Finite) },
  RequestedClose: {},
  PickedMode: { mode: Schema.String },
  TypedKey: { field: Schema.String, text: Schema.String },
  PickedValue: { field: Schema.String, text: Schema.String },
  SubmittedKey: {},
  PickedSortOp: { op: SortCondition.fields.op },
  TypedSort: { at: Schema.Finite, text: Schema.String },
  SubmittedSort: {},
  ClearedSort: {},
  PickedFilterField: { field: Schema.String },
  PickedFilterOp: { op: DataFilter.fields.op },
  TypedFilter: { text: Schema.String },
  SubmittedFilter: {},
  RemovedFilter: { at: Schema.Finite },
  MovedInList: { list: Schema.String, key: Schema.String },
  TypedInList: { list: Schema.String, key: Schema.String },
  /** A letter over the few values a field can have: the one it starts. */
  TypedChoice: { list: Schema.String, key: Schema.String },
  PausedTyping: {},
  OpenedFilters: {},
  ToggledField: { field: Schema.String },
  ClickedShowAll: {},
  PickedTool: { value: Schema.String },
  PickedRows: { density: Density },
  ClickedAdd: {},
  OpenedSheet: {},
  ClosedSheet: {},
  PickedSheetMode: { mode: Schema.String },
  SubmittedSheet: {},
  ResetSheet: {},
});
type BarMessage = typeof BarMessage.Type;

export const QueryBarEvents = UiSchema.TaggedEnum({
  Changed: { query: DataQuery },
  ToggledColumn: { field: Schema.String },
  ShowedColumns: {},
  PickedDensity: { density: Density },
  Exported: ExportOf.fields,
  Added: {},
});

const TOOLS_ID = 'tools';

/** Focus to a value as its field is drawn, in place of the list the field was picked from. */
const TakesFocus = Mount.make('TakesFocus', {}, (part: HTMLElement) =>
  Effect.callback<typeof Component.noop>((resume) => {
    // After the popover's own answer to what had focus going.
    const frame = requestAnimationFrame(() => {
      const control =
        part instanceof HTMLInputElement
          ? part
          : (part.querySelector<HTMLElement>('[aria-checked="true"], [aria-pressed="true"]') ??
            part.querySelector<HTMLElement>('button'));
      control?.focus();
      if (control instanceof HTMLInputElement) control.select();
      resume(Effect.succeed(Component.noop));
    });
    return Effect.sync(() => cancelAnimationFrame(frame));
  }),
);

/** Focus to a list's row, by an arrow key or by its place (what was typed): Tab moves along them too. */
const FocusItem = Command.make(
  'FocusItem',
  { args: { list: Schema.String, to: Schema.Union([Schema.String, Schema.Finite]) } },
  ({ list, to }) =>
    Effect.sync(() => {
      const items = [
        ...(globalThis.document
          ?.getElementById(list)
          ?.querySelectorAll<HTMLElement>('.menu-item:not([data-disabled]), .seg-item') ?? []),
      ];
      const at =
        typeof to === 'number'
          ? to
          : ListNavigation.target(to, {
              at: items.findIndex((item) => item.contains(document.activeElement)),
              last: items.length - 1,
              orientation: 'vertical',
              loop: 'wrap',
            });
      const item = at === undefined ? undefined : items[at];
      // A column's row is its checkbox's label.
      (item?.querySelector('input') ?? item)?.focus();
    }),
);

/** The fields that can be filtered on. */
const filterable = (structure: Structure) => structure.fields.filter((f) => !f.sealed);

const Props = Schema.Struct({
  collection: Schema.String,
  definition: Schema.optional(CollectionDefinition),
  /** Whether the definition has been read: which tools there are, and what they say, waits for it. */
  known: Schema.Boolean,
  /** Its fields, as `domain/documents` reads them: functions of its schema among them. */
  structure: AnyStructure,
  query: DataQuery,
  /** A document to take a key's values from, for a query by another key: the cursor's, or the first. */
  example: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  /** Values to offer for a partition: those asked for before, or else those of the documents here. */
  values: Schema.Array(Schema.String),
  valuesAre: Schema.Literals(['recent', 'seen']),
  /** The collection's size, for what a scan reads. */
  size: Schema.optional(Schema.Struct({ documents: Schema.Finite, bytes: Schema.Finite })),
  hidden: Schema.Array(Schema.String),
  density: Density,
  /** Documents here, and whether there are more to export. */
  shown: Schema.Finite,
  more: Schema.Boolean,
  exporting: Schema.Boolean,
  /** Why documents aren't changed here; none where they are. */
  readOnly: Schema.optional(Schema.String),
  /** The scan's choice has the page's blue button while it's up. */
  quiet: Schema.Boolean,
  phone: Schema.Boolean,
  /** What the read found and cost, for a phone's second line. */
  plan: Schema.String,
});
type Props = typeof Props.Type;

const Model = Schema.Struct({
  open: Schema.NullOr(Panel),
  /** What was opened last: it stays drawn while it closes. */
  drawn: Schema.NullOr(Panel),
  trigger: Schema.NullOr(Schema.String),
  sheet: Schema.Boolean,
  mode: Schema.String,
  partition: Schema.Record(Schema.String, Schema.String),
  op: SortCondition.fields.op,
  values: Schema.Array(Schema.String),
  filter: DraftFilter,
  /** The sheet's filters, applied with the rest of it. */
  filters: Schema.Array(DataFilter),
  problem: Schema.NullOr(Schema.Struct({ field: Schema.String, text: Schema.String })),
  /** What's typed over a list of fields, to jump to one. */
  typing: Typeahead.State,
});
type Model = typeof Model.Type;

export const QueryBar = Html.component({
  name: 'QueryBar',
  props: Props,
  model: Model,
  message: BarMessage,
  events: QueryBarEvents,
  restore: false,
}).make({
  init: () => ({
    open: null,
    drawn: null,
    trigger: null,
    sheet: false,
    mode: 'scan',
    partition: {},
    op: 'gte',
    values: ['', ''],
    filter: NO_FILTER,
    filters: [],
    problem: null,
    typing: Typeahead.initial,
  }),
  update: ($, message) => {
    const { query, definition, structure } = $.props;
    const { model } = $;
    /** What the bar's fields say now, from the query. */
    const fromQuery = (of: DataQuery) => {
      const path = pathOf(of, definition);
      return {
        mode: modeOf(of),
        partition: Object.fromEntries(
          (path?.partition ?? []).map((f) => [f, typedOf(fieldOf(structure, f), of.partition?.[f])]),
        ),
        op: of.sort?.op ?? ('gte' as const),
        values: [0, 1].map((i) =>
          path === undefined ? '' : typedOf(sortField(structure, path), of.sort?.values[i]),
        ),
        filters: of.filters ?? [],
        problem: null,
      };
    };
    const changed = (next: DataQuery) => $.emit(QueryBarEvents.Changed({ query: next }));
    const closed = { open: null, problem: null } as const;
    const sheet = model.sheet;
    switch (message._tag) {
      case 'RequestedOpen': {
        const at = message.at === null ? undefined : query.filters?.[message.at];
        return $.evolve({
          ...fromQuery(query),
          open: message.panel,
          drawn: message.panel,
          trigger: message.trigger,
          filter:
            at === undefined
              ? NO_FILTER
              : {
                  at: message.at,
                  field: at.field,
                  op: at.op,
                  text:
                    at.value === undefined
                      ? ''
                      : editText(fieldOf(structure, at.field)?.shape ?? structure.fields[0]!.shape, at.value),
                },
        });
      }
      case 'RequestedClose':
        return $.evolve(closed);
      case 'PickedMode': {
        const path = pathOfMode(message.mode, definition);
        if (path === undefined) return changed(withFilters({}, query.filters ?? []));
        const found = $.props.example === null ? undefined : queryFor($.props.example, path);
        const next: DataQuery = found ?? {
          ...(path.index === undefined ? {} : { index: path.index }),
          partition: {},
        };
        const step = changed(withFilters(next, query.filters ?? []));
        // Nothing to go by: it asks for the value it needs.
        return found === undefined
          ? step.evolve({
              ...fromQuery(next),
              open: 'key',
              drawn: 'key',
              trigger: `key:${path.partition[0]}`,
            })
          : step;
      }
      case 'TypedKey':
        return $.evolve({
          partition: { ...model.partition, [message.field]: message.text },
          problem: null,
        });
      case 'PickedValue': {
        const partition = { ...model.partition, [message.field]: message.text };
        if (sheet) return $.evolve({ partition, problem: null });
        const path = pathOf(query, definition);
        if (path === undefined) return $.model;
        const read = readPartition(path, structure, partition);
        return 'problem' in read
          ? $.evolve({ partition, problem: { field: read.field, text: read.problem } })
          : $.evolve(closed).emit(QueryBarEvents.Changed({ query: { ...query, partition: read.partition } }));
      }
      case 'SubmittedKey': {
        const path = pathOf(query, definition);
        if (path === undefined) return $.evolve(closed);
        const read = readPartition(path, structure, model.partition);
        return 'problem' in read
          ? $.evolve({ problem: { field: read.field, text: read.problem } })
          : $.evolve(closed).emit(QueryBarEvents.Changed({ query: { ...query, partition: read.partition } }));
      }
      case 'PickedSortOp':
        return $.evolve({ op: message.op, problem: null });
      case 'TypedSort':
        return $.evolve({
          values: model.values.map((v, i) => (i === message.at ? message.text : v)),
          problem: null,
        });
      case 'SubmittedSort': {
        const path = pathOf(query, definition);
        if (path === undefined) return $.evolve(closed);
        const read = readSort(path, structure, model.op, model.values);
        if ('problem' in read) return $.evolve({ problem: { field: 'sort', text: read.problem } });
        const { sort: _, ...rest } = query;
        return $.evolve(closed).emit(
          QueryBarEvents.Changed({ query: read.sort === undefined ? rest : { ...rest, sort: read.sort } }),
        );
      }
      case 'ClearedSort': {
        const { sort: _, ...rest } = query;
        return $.evolve(closed).emit(QueryBarEvents.Changed({ query: rest }));
      }
      case 'PickedFilterField': {
        const field = fieldOf(structure, message.field);
        return $.evolve({
          filter: {
            ...model.filter,
            field: message.field,
            op: field === undefined ? 'eq' : filterOps(field.shape)[0]!,
            text: '',
          },
          problem: null,
          // The letters that found the field aren't its value's.
          typing: Typeahead.reset(model.typing),
        });
      }
      case 'PickedFilterOp':
        return $.evolve({ filter: { ...model.filter, op: message.op }, problem: null });
      case 'TypedFilter':
        return $.evolve({ filter: { ...model.filter, text: message.text }, problem: null });
      case 'SubmittedFilter': {
        const { at, field, op, text } = model.filter;
        if (field === null) return $.model;
        const shape = fieldOf(structure, field)?.shape;
        const read =
          !takesValue(op) || shape === undefined ? { value: text } : readFilterValue(shape, op, text);
        if ('problem' in read) return $.evolve({ problem: { field: 'filter', text: read.problem } });
        const filter: DataFilter = { field, op, ...(takesValue(op) ? { value: read.value } : {}) };
        const now = sheet ? model.filters : (query.filters ?? []);
        const filters = at === null ? [...now, filter] : now.map((f, i) => (i === at ? filter : f));
        return sheet
          ? $.evolve({ ...closed, filters, filter: NO_FILTER })
          : $.evolve(closed).emit(QueryBarEvents.Changed({ query: withFilters(query, filters) }));
      }
      case 'RemovedFilter': {
        const filters = (sheet ? model.filters : (query.filters ?? [])).filter((_, i) => i !== message.at);
        if (sheet) return $.evolve({ filters });
        // Its popover closes with it: it holds a place that's another filter's now, or none's, when
        // focus goes to what adds one.
        return $.evolve({ ...closed, ...(message.at < filters.length ? {} : { trigger: 'filter' }) }).emit(
          QueryBarEvents.Changed({ query: withFilters(query, filters) }),
        );
      }
      case 'MovedInList':
        return $.run(FocusItem.make({ list: message.list, to: message.key }).pipe(Command.asNoop));
      case 'TypedInList': {
        const fields =
          model.open === 'columns'
            ? structure.fields.filter((f) => f.role === undefined)
            : filterable(structure);
        const { state, index } = Typeahead.step(
          model.typing,
          message.key,
          fields.map((f) => ({ label: f.name })),
        );
        const typed = $.evolve({ typing: state }).run(Typeahead.waitReset(BarMessage.PausedTyping));
        return index < 0
          ? typed
          : typed.run(FocusItem.make({ list: message.list, to: index }).pipe(Command.asNoop));
      }
      case 'TypedChoice': {
        const field = fieldOf(structure, model.filter.field ?? '');
        const choices = (field === undefined ? undefined : choicesFor(field.shape)) ?? [];
        const { state, index } = Typeahead.step(
          model.typing,
          message.key,
          choices.map((label) => ({ label })),
        );
        const picked = choices[index];
        const typed = $.evolve({
          typing: state,
          ...(picked === undefined ? {} : { filter: { ...model.filter, text: picked } }),
        }).run(Typeahead.waitReset(BarMessage.PausedTyping));
        return index < 0
          ? typed
          : typed.run(FocusItem.make({ list: message.list, to: index }).pipe(Command.asNoop));
      }
      case 'PausedTyping':
        return $.evolve({ typing: Typeahead.reset(model.typing) });
      case 'OpenedFilters':
        return $.evolve({ open: 'filter', drawn: 'filter', filter: NO_FILTER });
      case 'ToggledField':
        return $.emit(QueryBarEvents.ToggledColumn({ field: message.field }));
      case 'ClickedShowAll':
        return $.emit(QueryBarEvents.ShowedColumns());
      case 'PickedTool': {
        const { value } = message;
        if (value === 'filter' || value === 'columns')
          return $.evolve({
            ...fromQuery(query),
            open: value,
            drawn: value,
            trigger: TOOLS_ID,
            filter: NO_FILTER,
          });
        if (value === 'compact' || value === 'comfortable')
          return $.emit(QueryBarEvents.PickedDensity({ density: value }));
        const [what, as] = value.split(':');
        return $.emit(
          QueryBarEvents.Exported({
            what: what === 'all' ? 'all' : 'shown',
            as: as === 'json' ? 'json' : 'csv',
          }),
        );
      }
      case 'PickedRows':
        return $.emit(QueryBarEvents.PickedDensity({ density: message.density }));
      case 'ClickedAdd':
        return $.emit(QueryBarEvents.Added());
      case 'OpenedSheet':
        return $.evolve({ ...fromQuery(query), sheet: true, open: null, filter: NO_FILTER });
      case 'ClosedSheet':
        return $.evolve({ sheet: false, open: null, problem: null });
      case 'PickedSheetMode': {
        const path = pathOfMode(message.mode, definition);
        const found =
          path === undefined || $.props.example === null ? undefined : queryFor($.props.example, path);
        return $.evolve({
          ...fromQuery(found ?? {}),
          mode: message.mode,
          filters: model.filters,
        });
      }
      case 'ResetSheet':
        return $.evolve({ sheet: false, open: null }).emit(QueryBarEvents.Changed({ query: {} }));
      case 'SubmittedSheet': {
        const path = pathOfMode(model.mode, definition);
        if (path === undefined)
          return $.evolve({ sheet: false, open: null }).emit(
            QueryBarEvents.Changed({ query: withFilters({}, model.filters) }),
          );
        const key = readPartition(path, structure, model.partition);
        if ('problem' in key) return $.evolve({ problem: { field: key.field, text: key.problem } });
        const sort =
          path.sort.length === 0 ? { sort: undefined } : readSort(path, structure, model.op, model.values);
        if ('problem' in sort) return $.evolve({ problem: { field: 'sort', text: sort.problem } });
        return $.evolve({ sheet: false, open: null }).emit(
          QueryBarEvents.Changed({
            query: withFilters(
              {
                ...(path.index === undefined ? {} : { index: path.index }),
                partition: key.partition,
                ...(sort.sort === undefined ? {} : { sort: sort.sort }),
              },
              model.filters,
            ),
          }),
        );
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => (h.props.phone ? phoneBar(h, model) : bar(h, model)),
});

type H = Html.H<BarMessage> & { readonly props: Props };

// ---------------------------------------------------------------------------
// The bar
// ---------------------------------------------------------------------------

const modeWords = (query: DataQuery, definition: CollectionDefinition | undefined) => {
  const path = pathOf(query, definition);
  return path === undefined
    ? ({ icon: 'scan-search', text: 'Scan', name: 'Scan' } as const)
    : path.index !== undefined
      ? ({ icon: 'network', text: path.index, name: `Index ${path.index}` } as const)
      : path.sort.length === 0
        ? ({ icon: 'key', text: definition === undefined ? 'Partition' : 'Get', name: 'Get by key' } as const)
        : ({ icon: 'key', text: 'Table keys', name: 'Table keys' } as const);
};

const modeEntries = (props: Props): ReadonlyArray<MenuEntry> => {
  const { definition, query, size } = props;
  const now = modeOf(query);
  const entries = pathsOf(definition).map((path): MenuEntry => {
    const value = path.index === undefined ? 'key' : `index:${path.index}`;
    const key = [...path.partition, ...path.sort].join(' / ');
    return {
      value,
      label:
        path.index !== undefined
          ? `Index ${path.index}`
          : definition === undefined
            ? 'Partition'
            : path.sort.length === 0
              ? 'Get by key'
              : 'Table keys',
      sub:
        path.index === undefined && path.sort.length === 0
          ? definition === undefined
            ? 'The documents under one partition key'
            : `${path.partition.map((f) => `${f} = …`).join(', ')}, one document`
          : `${key} · one partition`,
      icon: path.index === undefined ? 'key' : 'network',
      selected: value === now,
    };
  });
  // Indexes first, as the likelier way to a question; the collection's own key after them.
  const [own, ...indexes] = entries;
  return [
    ...indexes,
    own!,
    {
      value: 'scan',
      label: 'Scan',
      sub:
        size === undefined
          ? 'Reads the whole table'
          : `Reads the whole table for its ${fmtCount(size.documents)} documents, ${fmtBytes(size.bytes)}`,
      icon: 'scan-search',
      selected: now === 'scan',
      separated: true,
    },
  ];
};

const bar = (h: H, model: Model) => {
  const { props } = h;
  const { query, definition, structure, collection } = props;
  const path = pathOf(query, definition);
  const mode = modeWords(query, definition);
  const missing = unanswered(query, path);
  const get = path !== undefined && path.index === undefined && path.sort.length === 0;
  const hidden = structure.fields.filter((f) => props.hidden.includes(f.name) && f.role === undefined).length;
  const value = (field: Field | undefined, v: KeyValue | undefined) => {
    const words = valueWords(field?.shape, v);
    return [
      h.span.key('long').class('db-value-long').children(words),
      h.span.key('short').class('db-value-short').children(shortWords(words)),
    ];
  };
  return Popover(h, {
    key: 'parts',
    props: {
      open: model.open !== null,
      triggerId: model.trigger === null ? null : h.id('part', model.trigger),
      ...(model.trigger === TOOLS_ID ? { anchor: h.id('part', TOOLS_ID), align: 'end' as const } : {}),
      ...(model.drawn === 'columns'
        ? { align: 'end' as const }
        : model.trigger === TOOLS_ID
          ? {}
          : { align: 'start' as const }),
      side: 'bottom',
      sideOffset: 6,
      collisionPadding: 8,
    },
    onEmit: {
      RequestedOpen: ({ triggerId }) => {
        const part = triggerId === null ? undefined : partOf(h, props, triggerId);
        return part === undefined ? undefined : BarMessage.RequestedOpen(part);
      },
      RequestedClose: () => BarMessage.RequestedClose(),
      Settled: () => undefined,
    },
    view: (popover) => {
      const segment = (part: string, label: string) =>
        popover.trigger({
          element: h.button
            .key(part)
            .id(h.id('part', part))
            .class('db-part')
            .attrs({ type: 'button', 'aria-label': label }),
        });
      return h.div
        .class('db-toolbar')
        .onMount(
          FitsBar({
            shape: JSON.stringify([query, props.readOnly === undefined, hidden]),
          }),
        )
        .children(
          h.div
            .class('db-query')
            .attrs({ role: 'group', 'aria-label': 'Query' })
            .children(
              MenuButton(h, {
                key: 'mode',
                props: {
                  entries: modeEntries(props),
                  text: mode.text,
                  label: `Read by: ${mode.name}`,
                  icon: mode.icon,
                  look: 'button',
                  heading: 'Read by',
                  id: h.id('part', 'mode'),
                },
                onEmit: { Picked: ({ value: picked }) => BarMessage.PickedMode({ mode: picked }) },
              }),
              path === undefined
                ? h.span.key('all').class('db-part db-part-all').children(`all of ${collection}`)
                : path.partition.map((name) => {
                    const v = query.partition?.[name];
                    const label = definition === undefined ? 'partition' : name;
                    return segment(
                      `key:${name}`,
                      `${label} equals ${v === undefined ? 'no value yet' : String(v)}`,
                    ).children(
                      h.span.class('db-part-field').children(label),
                      h.span.class('db-part-sign').children('='),
                      v === undefined || v === ''
                        ? h.span.class('db-part-empty').children('value')
                        : h.span.class('db-part-value').children(value(fieldOf(structure, name), v)),
                    );
                  }),
              path === undefined || path.sort.length === 0 || missing !== undefined || get
                ? null
                : sortSegment(h, segment, path, value),
            ),
          (query.filters ?? []).map((filter, i) => {
            const words = filterWords(structure, filter);
            const said = [words.field, words.sign, words.value].join(' ').trim();
            return h.span
              .key(`filter:${i}`)
              .class('db-filter')
              .children(
                popover
                  .trigger({
                    element: h.button
                      .id(h.id('part', `filter:${i}`))
                      .class('db-filter-edit')
                      .attrs({
                        type: 'button',
                        'aria-label': `Filter: ${said}`,
                        title: 'Applied after the read: it narrows what you see, not what is read',
                      }),
                  })
                  .children(
                    h.span.class('db-part-field').children(words.field),
                    h.span.class('db-part-sign').children(words.sign),
                    words.value === '' ? null : h.span.class('db-part-value').children(words.value),
                  ),
                h.button
                  .class('db-filter-remove')
                  .attrs({ type: 'button', 'aria-label': `Remove filter ${said}`, title: 'Remove filter' })
                  .on('click', BarMessage.RemovedFilter({ at: i }))
                  .children(Icon(h, 'x', 's')),
              );
          }),
          popover
            .trigger({
              element: h.button
                .key('filter')
                .id(h.id('part', 'filter'))
                .class('db-filter-add db-fold-filter')
                .attr('type', 'button'),
            })
            .children(Icon(h, 'plus', 's'), 'Filter'),
          h.div.class('db-tools').children(
            HeldWidth(h, {
              key: `db-columns:${collection}`,
              reading: !props.known,
              children: popover
                .trigger({
                  element: h.button
                    .key('columns')
                    .id(h.id('part', 'columns'))
                    .class('btn')
                    .attrs({ type: 'button', 'data-size': 's', 'aria-label': 'Columns', title: 'Columns' }),
                })
                .children(
                  Icon(h, 'columns-3'),
                  h.span.class('db-wide').children('Columns'),
                  hidden === 0
                    ? null
                    : h.span
                        .class('t-secondary tabular')
                        .children(`${structure.fields.length - hidden}/${structure.fields.length}`),
                ),
            }).class('db-fold'),
            h.div
              .key('density')
              .class('seg db-fold')
              .attrs({ role: 'group', 'aria-label': 'Rows' })
              .children(
                DENSITIES.map(({ density, icon, label }) =>
                  h.button
                    .key(density)
                    .class('seg-item')
                    .attrs({
                      type: 'button',
                      'data-icon': '',
                      'aria-label': label,
                      title: label,
                      'aria-pressed': props.density === density ? 'true' : 'false',
                    })
                    .on('click', BarMessage.PickedRows({ density }))
                    .children(Icon(h, icon)),
                ),
              ),
            h.div
              .key('export')
              .class('db-fold')
              .children(
                MenuButton(h, {
                  key: 'export',
                  props: {
                    entries: exportEntries(props),
                    label: props.exporting ? 'Exporting…' : 'Export',
                    icon: props.exporting ? 'loader-circle' : 'download',
                    look: 'icon',
                    size: 's',
                    align: 'end',
                    heading: 'Export',
                    disabled: props.exporting || props.shown === 0,
                  },
                  onEmit: { Picked: ({ value: picked }) => BarMessage.PickedTool({ value: picked }) },
                }),
              ),
            h.div
              .key('tools')
              .class('db-unfold')
              .children(
                MenuButton(h, {
                  key: 'tools',
                  props: {
                    entries: toolEntries(props, hidden),
                    label: 'Filter, columns, rows and export',
                    icon: 'ellipsis',
                    look: 'icon',
                    size: 's',
                    align: 'end',
                    id: h.id('part', TOOLS_ID),
                  },
                  onEmit: { Picked: ({ value: picked }) => BarMessage.PickedTool({ value: picked }) },
                }),
              ),
            addPlace(h, addButton(h)),
          ),
          popover.portal(h.div)?.children(
            popover.positioner(h.div).children(
              popover
                .popup(
                  h.div
                    .class('pop db-pop')
                    .attr('data-panel', model.drawn ?? undefined)
                    .onMount(HoldsKeys()),
                )
                .children(panel(h, model, popover.title, popover.initialFocus)),
            ),
          ) ?? null,
        );
    },
  });
};

const DENSITIES = [
  { density: 'compact', icon: 'rows-3', label: 'Compact rows' },
  { density: 'comfortable', icon: 'rows-2', label: 'Comfortable rows' },
] as const;

/** Which part a trigger's id is of. */
const partOf = (h: H, props: Props, trigger: string) => {
  const paths = pathOf(props.query, props.definition);
  const parts: ReadonlyArray<readonly [name: string, panel: Panel, at: number | null]> = [
    ...(paths?.partition ?? []).map((f) => [`key:${f}`, 'key', null] as const),
    ['sort', 'sort', null],
    ['filter', 'filter', null],
    ['columns', 'columns', null],
    ...(props.query.filters ?? []).map((_, i) => [`filter:${i}`, 'filter', i] as const),
  ];
  const part = parts.find(([name]) => h.id('part', name) === trigger);
  return part === undefined ? undefined : { panel: part[1], trigger: part[0], at: part[2] };
};

const sortSegment = (
  h: H,
  segment: (
    part: string,
    label: string,
  ) => Html.Element<BarMessage, never, Html.Events, HTMLButtonElement, 'button'>,
  path: KeyPath,
  value: (field: Field | undefined, v: KeyValue | undefined) => ReadonlyArray<View.Content<BarMessage>>,
) => {
  const { sort } = h.props.query;
  const field = sortField(h.props.structure, path);
  const name = path.sort.join(' / ');
  if (sort === undefined)
    return segment('sort', `${name}: any`).children(
      h.span.class('db-part-field').children(name),
      h.span.class('db-part-empty').children('any'),
    );
  const said = SORT_OPS.find((o) => o.op === sort.op)!;
  return segment(
    'sort',
    `${name} ${said.words} ${sort.values.map((v) => valueWords(field?.shape, v)).join(' and ')}`,
  ).children(
    h.span.class('db-part-field').children(name),
    h.span.class('db-part-sign').children(said.sign),
    sort.values.map((v, i) =>
      h.span
        .key(String(i))
        .class('db-part-value')
        .children(i === 0 ? null : h.span.class('db-part-sign').children('and '), value(field, v)),
    ),
  );
};

/**
 * The way to add a document, or why there's none: whether the collection can be changed is its definition's
 * to say.
 */
const addPlace = <A extends View.Input<BarMessage, unknown>>(h: H, add: A) => {
  const { collection, known } = h.props;
  const key = `db-add:${collection}`;
  return h.div
    .key('add')
    .class('flex flex-none empty:hidden')
    .onMount(HoldsBoxes({ key, reading: !known }))
    .children(Slots(h, { key, items: [known ? add : undefined], usual: ['Add document'], look: 'buttons' }));
};

const addButton = (h: H) => {
  const { readOnly, quiet } = h.props;
  return readOnly === undefined
    ? Button(h, { size: 's', variant: quiet ? 'normal' : 'primary', icon: 'plus' })
        .key('add')
        .attrs({ 'aria-label': 'Add document' })
        .on('click', BarMessage.ClickedAdd())
        .children(h.span.class('db-wide').children('Add document'), h.span.class('db-narrow').children('Add'))
    : h.span
        .key('add')
        .class('db-readonly')
        .children(
          Icon(h, 'lock', 's'),
          'Read only',
          HelpTip(h, { key: 'why', props: { label: 'Why it’s read only', text: readOnly } }),
        );
};

const exportEntries = ({ shown, more, query, collection }: Props): ReadonlyArray<MenuEntry> => {
  const these = shown === 1 ? 'This document' : `These ${fmtCount(shown)}`;
  const scan = query.partition === undefined && query.index === undefined;
  const all = scan && query.filters === undefined ? `All of ${collection}` : 'Everything it finds';
  return [
    { value: 'shown:csv', label: `${these} as CSV`, sub: 'No extra reads', icon: 'file-text' },
    { value: 'shown:json', label: `${these} as JSON`, sub: 'No extra reads', icon: 'braces' },
    ...(more
      ? ([
          {
            value: 'all:csv',
            label: `${all} as CSV`,
            sub: 'Reads the rest',
            icon: 'file-text',
            separated: true,
          },
          { value: 'all:json', label: `${all} as JSON`, sub: 'Reads the rest', icon: 'braces' },
        ] satisfies ReadonlyArray<MenuEntry>)
      : []),
  ];
};

const toolEntries = (props: Props, hidden: number): ReadonlyArray<MenuEntry> => {
  const { fields } = props.structure;
  return [
    { value: 'filter', label: 'Filter', icon: 'plus' },
    {
      value: 'columns',
      label: 'Columns',
      icon: 'columns-3',
      detail: hidden === 0 ? 'All' : `${fields.length - hidden} of ${fields.length}`,
    },
    ...DENSITIES.map(({ density, icon }, i): MenuEntry => ({
      value: density,
      label: density === 'compact' ? 'Compact' : 'Comfortable',
      icon,
      group: 'Rows',
      separated: i === 0,
      selected: props.density === density,
    })),
    ...(props.shown === 0 || props.exporting
      ? []
      : exportEntries(props).map((e): MenuEntry => ({ ...e, group: 'Export', separated: false }))),
  ];
};

// ---------------------------------------------------------------------------
// What the parts open
// ---------------------------------------------------------------------------

type Part = View.Part<string, []>;
type Title = View.Part<'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6', []>;

const panel = (h: H, model: Model, title: Title, first: Part) => {
  switch (model.drawn) {
    case 'key': {
      const path = pathOf(h.props.query, h.props.definition);
      return path === undefined
        ? null
        : h.form
            .key('key')
            .class('db-pop-form')
            .on('submit', BarMessage.SubmittedKey())
            .children(
              title(h.h2.class('sr-only')).children('Partition key'),
              path.partition.map((name, i) => {
                const wanted =
                  model.trigger === `key:${name}` || (i === 0 && !model.trigger?.startsWith('key:'));
                return keyField(h, model, name, wanted ? first : undefined);
              }),
              applyRow(h, null),
            );
    }
    case 'sort': {
      const path = pathOf(h.props.query, h.props.definition);
      return path === undefined
        ? null
        : h.form
            .key('sort')
            .class('db-pop-form')
            .on('submit', BarMessage.SubmittedSort())
            .children(
              title(h.h2.class('sr-only')).children('Sort key'),
              sortFields(h, model, path, first),
              applyRow(
                h,
                h.props.query.sort === undefined
                  ? null
                  : Button(h, { size: 's', variant: 'link' })
                      .on('click', BarMessage.ClearedSort())
                      .children('Any value'),
              ),
            );
    }
    case 'filter':
      return h.div
        .key(`filter:${model.filter.field ?? ''}`)
        .class('contents')
        .children(filterPanel(h, model, title, first));
    case 'columns':
      return h.div
        .key('columns')
        .class('contents')
        .children(columnsPanel(h, title, first));
    case null:
      return null;
    default:
      return absurd<never>(model.drawn);
  }
};

const applyRow = (h: H, start: View.Content<BarMessage> | null) =>
  h.div
    .class('db-pop-foot')
    .children(start, Button(h, { size: 's', variant: 'primary', type: 'submit' }).children('Apply'));

const problemOf = (h: H, model: Model, field: string) =>
  model.problem?.field === field
    ? h.p
        .id(h.id('problem', field))
        .class('field-error')
        .attr('role', 'alert')
        .children(Icon(h, 'circle-exclamation-point', 's'), model.problem.text)
    : null;

/** A partition field's value, and others to pick. */
const keyField = (h: H, model: Model, name: string, first: Part | undefined) => {
  const { structure, definition, values, valuesAre } = h.props;
  const field = fieldOf(structure, name);
  const label = definition === undefined ? 'partition key' : name;
  const wrong = model.problem?.field === name;
  const input = h.input
    .id(h.id('value', name))
    .class('ctl mono')
    .attrs({
      'data-size': 's',
      autocomplete: 'off',
      spellcheck: 'false',
      autocapitalize: 'off',
      'aria-invalid': wrong ? 'true' : undefined,
      'aria-describedby': wrong ? h.id('problem', name) : undefined,
    })
    .value(model.partition[name] ?? '')
    .on('input', ({ value }) => BarMessage.TypedKey({ field: name, text: value }));
  const offered =
    name === (pathOfMode(modeOf(h.props.query), definition)?.partition[0] ?? name) ? values : [];
  return h.div
    .key(`key:${name}`)
    .class('field')
    .children(
      h.label
        .class('field-label sf-label')
        .attr('for', h.id('value', name))
        .children(
          Icon(h, 'key', 's'),
          h.span.class('mono').children(label),
          h.span.class('sf-note').children('partition · equals'),
        ),
      first === undefined ? input : first(input),
      problemOf(h, model, name) ??
        (field?.shape.kind === 'datetime' ? h.p.class('field-hint').children('UTC') : null),
      offered.length === 0
        ? null
        : h.p.class('field-hint db-offered').children(
            valuesAre === 'recent' ? 'Recent:' : 'Here:',
            offered.map((v) =>
              h.button
                .key(v)
                .class('link mono')
                .attr('type', 'button')
                .on('click', BarMessage.PickedValue({ field: name, text: v }))
                .children(v),
            ),
          ),
    );
};

/** The sort key's condition: which, and one value or two. */
const sortFields = (h: H, model: Model, path: KeyPath, first: Part | undefined) => {
  const field = sortField(h.props.structure, path);
  const name = path.sort.join(' / ');
  const wrong = model.problem?.field === 'sort';
  const input = (at: number, label: string) =>
    h.input
      .key(String(at))
      .id(h.id('sort', at))
      .class('ctl mono')
      .attrs({
        'data-size': 's',
        autocomplete: 'off',
        spellcheck: 'false',
        autocapitalize: 'off',
        'aria-label': label,
        placeholder:
          field?.shape.kind === 'datetime' || field?.shape.kind === 'epoch' ? '2026-12-01 09:00' : undefined,
        'aria-invalid': wrong ? 'true' : undefined,
        'aria-describedby': wrong ? h.id('problem', 'sort') : undefined,
      })
      .value(model.values[at] ?? '')
      .on('input', ({ value }) => BarMessage.TypedSort({ at, text: value }));
  const from = input(0, model.op === 'between' ? `${name} from` : name);
  return h.div
    .key('sort')
    .class('field')
    .children(
      h.div
        .class('field-label sf-label')
        .children(
          Icon(h, 'key', 's'),
          h.span.class('mono').children(name),
          h.span.class('sf-note').children('sort · range'),
        ),
      h.div.class('db-ops').children(
        Segments(h, {
          label: 'Condition',
          value: model.op,
          choices: SORT_OPS.map(({ op, sign }) => ({ value: op, label: sign })),
          onPick: (op) => BarMessage.PickedSortOp({ op }),
        }),
      ),
      h.div
        .class('db-between')
        .children(
          first === undefined ? from : first(from),
          model.op === 'between'
            ? [h.span.key('and').class('t-secondary').children('and'), input(1, `${name} to`)]
            : null,
        ),
      problemOf(h, model, 'sort') ??
        (field?.shape.kind === 'datetime' || field?.shape.kind === 'epoch'
          ? h.p.class('field-hint').children('UTC')
          : null),
    );
};

/**
 * The keys along a list of fields: the arrows, and the letters one starts with. Space presses the one in
 * focus.
 */
const listKeys =
  (list: string) =>
  (event: Html.KeyPayload): BarMessage | undefined =>
    !event.ctrl && !event.meta && !event.alt && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
      ? BarMessage.MovedInList({ list, key: event.key })
      : event.key !== ' ' && Typeahead.isPrintable(event)
        ? BarMessage.TypedInList({ list, key: event.key })
        : undefined;

const filterPanel = (h: H, model: Model, title: Title, first: Part) => {
  const { structure } = h.props;
  const { field: name } = model.filter;
  if (name === null)
    return [
      title(h.h2.class('menu-label')).children('Filter on a field, after the read'),
      h.div
        .id(h.id('list'))
        .on('keydown', listKeys(h.id('list')), { preventDefault: true })
        .children(
          filterable(structure).map((f, i) => {
            const button = h.button
              .key(f.name)
              .class('menu-item')
              .attr('type', 'button')
              .on('click', BarMessage.PickedFilterField({ field: f.name }))
              .children(
                h.span.class('mono min-w-0 flex-1 truncate').children(f.name),
                h.span.class('menu-item-end t-small').children(typeWords(f.shape)),
              );
            return i === 0 ? first(button) : button;
          }),
        ),
    ];
  return h.form
    .class('db-pop-form')
    .on('submit', BarMessage.SubmittedFilter())
    .children(
      title(h.h2.class('sr-only')).children(`Filter on ${name}`),
      filterFields(h, model, name, first),
      h.div.class('db-pop-foot').children(
        model.filter.at === null
          ? null
          : Button(h, { size: 's', variant: 'link' })
              .on('click', BarMessage.RemovedFilter({ at: model.filter.at }))
              .children('Remove'),
        Button(h, { size: 's', variant: 'primary', type: 'submit' }).children('Apply'),
      ),
    );
};

const filterFields = (h: H, model: Model, name: string, first: Part | undefined) => {
  const field = fieldOf(h.props.structure, name);
  const { op, text } = model.filter;
  const ops = field === undefined ? (['eq', 'ne'] as const) : filterOps(field.shape);
  const choices = field === undefined ? undefined : choicesFor(field.shape);
  const wrong = model.problem?.field === 'filter';
  const input = h.input
    .id(h.id('filter-value'))
    .class('ctl')
    .attrs({
      'data-size': 's',
      autocomplete: 'off',
      spellcheck: 'false',
      autocapitalize: 'off',
      'aria-label': `${name} value`,
      placeholder: field?.shape.kind === 'datetime' ? '2026-12-01 09:00' : undefined,
      'aria-invalid': wrong ? 'true' : undefined,
      'aria-describedby': wrong ? h.id('problem', 'filter') : undefined,
    })
    .value(text)
    .onMount(TakesFocus())
    .on('input', ({ value }) => BarMessage.TypedFilter({ text: value }));
  return h.div
    .key('filter')
    .class('field')
    .children(
      h.div
        .class('field-label sf-label')
        .children(
          h.span.class('mono').children(name),
          h.span.class('sf-note').children(field === undefined ? '' : typeWords(field.shape)),
        ),
      SelectField(h, {
        key: 'op',
        props: {
          label: 'Condition',
          size: 's',
          value: op,
          options: ops.map((o) => ({ value: o, label: opWords(o) })),
        },
        onEmit: { Picked: ({ value }) => BarMessage.PickedFilterOp({ op: value as FilterOp }) },
      }),
      !takesValue(op)
        ? null
        : choices === undefined || choices.length > 4
          ? first === undefined
            ? input
            : first(input)
          : h.div
              .id(h.id('choices'))
              .class('contents')
              .onMount(TakesFocus())
              .on(
                'keydown',
                (event) =>
                  event.key !== ' ' && Typeahead.isPrintable(event)
                    ? BarMessage.TypedChoice({ list: h.id('choices'), key: event.key })
                    : undefined,
                { preventDefault: true },
              )
              .children(
                Segments(h, {
                  label: `${name} value`,
                  value: text,
                  choices: choices.map((c) => ({ value: c, label: c })),
                  onPick: (value) => BarMessage.TypedFilter({ text: value }),
                }),
              ),
      problemOf(h, model, 'filter') ??
        (field?.shape.kind === 'datetime' || field?.shape.kind === 'epoch'
          ? h.p.class('field-hint').children('UTC')
          : null),
    );
};
const opWords = (op: FilterOp): string =>
  ({
    eq: 'is',
    ne: 'is not',
    lt: '< under',
    lte: '≤ at most',
    gt: '> over',
    gte: '≥ at least',
    contains: 'contains',
    begins_with: 'begins with',
    exists: 'is set',
    missing: 'is not set',
  })[op];

const columnsPanel = (h: H, title: Title, first: Part) => {
  const { structure, hidden } = h.props;
  let focused = false;
  return [
    title(h.h2.class('menu-label')).children('Columns'),
    h.div
      .id(h.id('list'))
      .on('keydown', listKeys(h.id('list')), { preventDefault: true })
      .children(
        structure.fields.map((f) => {
          const pinned = f.role !== undefined;
          const box = h.input
            .class('check')
            .attrs({ type: 'checkbox', title: fieldWords(f) })
            .disabled(pinned)
            .checked(pinned || !hidden.includes(f.name))
            .on('change', BarMessage.ToggledField({ field: f.name }));
          const start = !pinned && !focused;
          focused ||= start;
          return h.label
            .key(f.name)
            .class('menu-item db-column-pick')
            .attr('data-disabled', pinned ? '' : undefined)
            .children(
              start ? first(box) : box,
              h.span.class('mono min-w-0 flex-1 truncate').children(f.name),
              h.span.class('menu-item-end t-small').children(pinned ? 'pinned' : typeWords(f.shape)),
            );
        }),
      ),
    hidden.length === 0
      ? null
      : h.div
          .key('all')
          .class('db-pop-foot')
          .children(
            Button(h, { size: 's', variant: 'link' })
              .on('click', BarMessage.ClickedShowAll())
              .children('Show all'),
          ),
  ];
};

// ---------------------------------------------------------------------------
// On a phone
// ---------------------------------------------------------------------------

const phoneBar = (h: H, model: Model) => {
  const { props } = h;
  const { query, definition, structure, collection } = props;
  const path = pathOf(query, definition);
  const mode = modeWords(query, definition);
  const conditions = [
    ...(path?.partition ?? []).map(
      (f) =>
        `${definition === undefined ? 'partition' : f} = ${shortWords(valueWords(fieldOf(structure, f)?.shape, query.partition?.[f])) || '…'}`,
    ),
    ...(path === undefined || query.sort === undefined
      ? []
      : [
          `${path.sort.join(' / ')} ${SORT_OPS.find((o) => o.op === query.sort!.op)!.sign} ${query.sort.values
            .map((v) => shortWords(valueWords(sortField(structure, path)?.shape, v)))
            .join(' and ')}`,
        ]),
    ...(query.filters ?? []).map((f) => {
      const words = filterWords(structure, f);
      return [words.field, words.sign, words.value].join(' ').trim();
    }),
  ];
  return PhoneSheet(h, {
    key: 'sheet',
    open: model.sheet,
    onOpen: BarMessage.OpenedSheet(),
    onClose: BarMessage.ClosedSheet(),
    typing: true,
    holds: (sheet) => [
      sheet
        .content(h.div.class('psheet-body db-sheet'))
        .children(querySheet(h, model, sheet.title, collection)),
    ],
    view: (sheet, popup) =>
      h.div
        .class('db-phone-query')
        .children(
          h.div
            .class('min-w-0 flex-1')
            .children(
              h.div
                .class('mono truncate')
                .children(conditions.length === 0 ? `Scan · all of ${collection}` : conditions.join(' · ')),
              h.div
                .class('t-small t-secondary truncate')
                .children(
                  [
                    path === undefined && conditions.length > 0
                      ? 'Scan'
                      : path === undefined
                        ? ''
                        : mode.name,
                    props.plan,
                  ]
                    .filter((w) => w !== '')
                    .join(' · '),
                ),
            ),
          sheet
            .trigger(h.button.class('btn').attrs({ type: 'button' }))
            .children(Icon(h, 'sliders-horizontal'), 'Query'),
          addPlace(
            h,
            props.readOnly === undefined
              ? IconButton(h, { icon: 'plus', label: 'Add document' }).on('click', BarMessage.ClickedAdd())
              : null,
          ),
          popup,
        ),
  });
};

const querySheet = (h: H, model: Model, title: Title, collection: string) => {
  const { definition, structure } = h.props;
  const path = pathOfMode(model.mode, definition);
  const paths = pathsOf(definition);
  if (model.filter.field !== null || model.open === 'filter')
    return h.div
      .key('filter')
      .class('contents')
      .children(
        title(h.h2.class('db-sheet-title')).children('Filter'),
        model.filter.field === null
          ? h.div.children(
              filterable(structure).map((f) =>
                h.button
                  .key(f.name)
                  .class('menu-item')
                  .attr('type', 'button')
                  .on('click', BarMessage.PickedFilterField({ field: f.name }))
                  .children(
                    h.span.class('mono min-w-0 flex-1 truncate').children(f.name),
                    h.span.class('menu-item-end t-small').children(typeWords(f.shape)),
                  ),
              ),
            )
          : h.form
              .class('grid gap-4')
              .on('submit', BarMessage.SubmittedFilter())
              .children(
                filterFields(h, model, model.filter.field, undefined),
                Button(h, { variant: 'primary', type: 'submit' }).children('Add filter'),
              ),
      );
  return h.form
    .key('query')
    .class('contents')
    .on('submit', BarMessage.SubmittedSheet())
    .children(
      title(h.h2.class('db-sheet-title')).children('Query ', h.span.class('mono').children(collection)),
      h.div.class('field').children(
        h.span.class('field-label').children('Read by'),
        Segments(h, {
          label: 'Read by',
          value: model.mode,
          choices: [
            ...paths
              .filter((p) => p.index !== undefined)
              .map((p) => ({ value: `index:${p.index}`, label: p.index! })),
            {
              value: 'key',
              label:
                definition === undefined
                  ? 'Partition'
                  : paths[0]!.sort.length === 0
                    ? 'Get by key'
                    : 'Table keys',
            },
            { value: 'scan', label: 'Scan' },
          ],
          onPick: (mode) => BarMessage.PickedSheetMode({ mode }),
        }),
      ),
      path === undefined ? null : path.partition.map((name) => keyField(h, model, name, undefined)),
      path === undefined || path.sort.length === 0 ? null : sortFields(h, model, path, undefined),
      h.div
        .key('filters')
        .class('field')
        .children(
          h.span
            .class('field-label sf-label')
            .children('Filters', h.span.class('sf-note').children('after the read')),
          h.div.class('flex flex-wrap gap-1.5').children(
            model.filters.map((filter, i) => {
              const words = filterWords(structure, filter);
              const said = [words.field, words.sign, words.value].join(' ').trim();
              return h.span
                .key(String(i))
                .class('db-filter')
                .children(
                  h.span.class('db-part-field').children(words.field),
                  h.span.class('db-part-sign').children(words.sign),
                  words.value === '' ? null : h.span.class('db-part-value').children(words.value),
                  h.button
                    .class('db-filter-remove')
                    .attrs({ type: 'button', 'aria-label': `Remove filter ${said}` })
                    .on('click', BarMessage.RemovedFilter({ at: i }))
                    .children(Icon(h, 'x', 's')),
                );
            }),
            h.button
              .class('db-filter-add')
              .attr('type', 'button')
              .on('click', BarMessage.OpenedFilters())
              .children(Icon(h, 'plus', 's'), 'Filter'),
          ),
        ),
      h.div
        .class('db-sheet-foot')
        .children(
          Button(h).on('click', BarMessage.ResetSheet()).children('Reset'),
          Button(h, { variant: 'primary', type: 'submit' }).children('Show results'),
        ),
    );
};

// ---------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------

/**
 * Folds a bar narrower than its query one step at a time until nothing in it is cut (`data-fit`):
 * the mode to its icon, dates to `Dec 1`, then the conditions onto rows of their own.
 */
const FitsBar = Mount.make(
  'FitsBar',
  { args: { shape: Schema.String } },
  (toolbar: HTMLElement, _, changes) => {
    const query = toolbar.querySelector<HTMLElement>('.db-query');
    if (query === null) return Effect.succeed(Component.noop);
    const cut = () =>
      query.scrollWidth > query.clientWidth + 1 ||
      [...query.querySelectorAll<HTMLElement>('.db-part > span')].some(
        (part) => part.getClientRects().length > 0 && part.scrollWidth > part.clientWidth + 1,
      );
    // Rows of their own with the mode named are worth it only while it shares its row with a condition.
    const alone = (fit: number) => {
      const [mode, next] = query.querySelectorAll<HTMLElement>('.btn, .db-part');
      return fit === 3 && next !== undefined && mode !== undefined && next.offsetTop > mode.offsetTop + 4;
    };
    const fits = () => {
      let fit = 0;
      toolbar.dataset['fit'] = '0';
      while (fit < 5 && (cut() || alone(fit))) toolbar.dataset['fit'] = String(++fit);
    };
    return Effect.acquireRelease(
      Effect.sync(() => {
        let width = 0;
        const observer = new ResizeObserver(([entry]) => {
          const next = Math.round(entry?.contentRect.width ?? 0);
          if (next === width) return;
          width = next;
          fits();
        });
        observer.observe(toolbar);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ).pipe(Effect.andThen(Stream.runForEach(changes, () => Effect.sync(fits))), Effect.as(Component.noop));
  },
);

/**
 * For the plan's words on the phone's second line, and the values offered: kept out of the bar's own state.
 */
export const seenValues = (
  documents: ReadonlyArray<Readonly<Record<string, unknown>>>,
  field: string,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  for (const document of documents) {
    const value = document[field];
    if (typeof value === 'string' || typeof value === 'number') seen.add(String(value));
    if (seen.size === 4) break;
  }
  return [...seen];
};
