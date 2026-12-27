/**
 * A collection's documents, to query and edit: the query bar and what the read cost, the grid (cards
 * on a phone), the document that's open beside it, and the bar of changes waiting to be saved.
 *
 * Nothing is written from the grid. An edit, a new document and a delete are queued (`Work`),
 * drawn where they'll be, and saved together from the change bar's review (`PendingChanges.ts`).
 * The page keeps the query and the open document in its address; the rest is here.
 */
import { absurd, Clock, Effect, Random, Schema } from 'effect';
import { Command, Component, UiSchema } from 'effect/ui';
import { Html, HtmlFiles, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type Change, isNew, newId, nextNew } from '#domain/change';
import { type DataQuery as Query, DataQuery, pathsOf } from '#domain/data-query';
import {
  blankDocument,
  csvOf,
  type Document,
  documentId,
  duplicateOf,
  keyOf,
  problemsIn,
  readOnlyWhy,
  revised,
} from '#domain/documents';
import { failureMessage } from '#domain/errors';
import { counted } from '#domain/format';
import { readText } from '#domain/shapes';
import { FindDocument, PAGE, QueryData, ReadAll } from '../../queries/documents.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { documentsIn, placeOf } from '../../shell/queued.ts';
import { PHONE, viewportFrom } from '../../shell/viewport.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { PageBody } from '../../ui/Page.ts';
import { nextSort } from '../../ui/table.ts';
import { BulkEdit } from './BulkEdit.ts';
import { cards, cardsLoading } from './cards.ts';
import { absentDocument, changeDock, dataBody, readOnlyWords } from './DataView.ts';
import { DocumentPanel } from './DocumentPanel.ts';
import {
  type Cell,
  Density,
  type Edit,
  EditorMessage,
  EditorModel,
  HEAD,
  HeldColumn,
} from './editorModel.ts';
import {
  canSelect,
  choicesFor,
  editsInPlace,
  GRID_ID,
  pageOf,
  ShowCell,
  stopOf,
  textToEdit,
} from './grid.ts';
import { EditorProps, findFor, keyOfQuery, type Now, nowOf, readable, storedOf } from './now.ts';
import { planLine, planWords } from './plan.ts';
import { QueryBar, seenValues } from './QueryBar.ts';
import {
  afterReread,
  type Column,
  LEAD,
  MIN_WIDTH,
  NOTHING_WRITTEN,
  type Row,
  rowName,
  shown,
} from './rows.ts';

export const DataEditorEvents = UiSchema.TaggedEnum({
  Queried: { query: DataQuery },
  /** The document to have open; none to close it. */
  Opened: { item: Schema.optional(Schema.String) },
});

// ---------------------------------------------------------------------------
// What this browser remembers
// ---------------------------------------------------------------------------

/** How someone left a collection's columns; kept by `app/collection`. */
const Left = Schema.Struct({
  hidden: Schema.NullOr(Schema.Array(Schema.String)),
  widths: Schema.Record(Schema.String, Schema.Finite),
});
const viewMemory = stageMemory('data-view', Left);
const densityMemory = stageMemory('data-density', Density);
/** The columns drawn last, by `app/stage/collection`, for the next load to hold their place. */
const heldMemory = stageMemory('data-columns', Schema.Array(HeldColumn));
/** The partitions asked for, the latest first, by `app/collection`. */
const recentMemory = stageMemory('data-recent', Schema.Record(Schema.String, Schema.Array(Schema.String)));
const RECENT = 6;

const viewKey = ({ app, collection }: EditorProps) => `${app}/${collection}`;
const heldKey = ({ app, stage, collection }: EditorProps) => `${app}/${stage}/${collection}`;

const Remember = Command.make(
  'RememberDataView',
  {
    args: {
      place: Schema.String,
      view: Schema.optional(Left),
      density: Schema.optional(Density),
      held: Schema.optional(Schema.Array(HeldColumn)),
      recent: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    },
  },
  ({ place, view, density, held, recent }) =>
    Effect.all(
      [
        view === undefined ? Effect.void : viewMemory.write(place, view),
        density === undefined ? Effect.void : densityMemory.write('all', density),
        held === undefined ? Effect.void : heldMemory.write(place, held),
        recent === undefined ? Effect.void : recentMemory.write(place, recent),
      ],
      { discard: true },
    ),
);

// ---------------------------------------------------------------------------
// What needs the browser
// ---------------------------------------------------------------------------

/** The time, and something nobody else has: what a new document's key is made of. */
const ReadSeed = Command.make('ReadSeed', {}, () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const random: Array<number> = [];
    for (let i = 0; i < 40; i++) random.push(yield* Random.next);
    return { now, random };
  }),
);

const SaveFile = Command.make(
  'SaveFile',
  { args: { name: Schema.String, type: Schema.String, text: Schema.String } },
  ({ name, type, text }) => HtmlFiles.download(new File([text], name, { type })),
);

/**
 * Reads by itself, unasked, at most: a table where the collection is sparse may need a few to fill a page.
 */
const UNASKED = 2;

const KEYS_STAY = {
  _tag: 'RequestedAdd',
  toast: {
    id: 'data-keys',
    title: 'Keys can’t change',
    description: 'Duplicate the document to give it a new key.',
  },
} as const;

export const DataEditor = Html.component({
  name: 'DataEditor',
  props: EditorProps,
  model: EditorModel,
  message: EditorMessage,
  events: DataEditorEvents,
  reads: {
    work: { owner: WorkKey, optional: true, onChange: () => EditorMessage.ChangedWork() },
  },
  queries: {
    documents: {
      query: QueryData,
      args: ({ props, model }) =>
        readable(props, model.confirmed)
          ? { app: props.app, stage: props.stage, collection: props.collection, query: props.query }
          : undefined,
      onChange: () => EditorMessage.ChangedDocuments(),
    },
    found: {
      query: FindDocument,
      args: ({ props, model }) => {
        const query = props.item === model.here ? undefined : findFor(props);
        return query === undefined
          ? undefined
          : { app: props.app, stage: props.stage, collection: props.collection, query };
      },
      dropPrevious: true,
    },
  },
  children: ({ props, model, queries }) => {
    const { structure, sourceOf } = storedOf({
      props,
      model,
      documents: queries.documents,
      found: queries.found,
    });
    // The open one, by its row's own id: a link may call it by its name.
    const open = props.item === undefined ? undefined : (sourceOf(props.item)?.id ?? props.item);
    const why = props.known ? readOnlyWhy(props.definition, props.outdated) : undefined;
    return {
      panels: Component.childMany(DocumentPanel, {
        keys: open !== undefined && (isNew(open) || sourceOf(open) !== undefined) ? [open] : [],
        props: (id) => {
          const stored = sourceOf(id)?.document;
          return {
            app: props.app,
            stage: props.stage,
            collection: props.collection,
            ...(props.definition === undefined ? {} : { definition: props.definition }),
            structure,
            id,
            ...(stored === undefined
              ? { left: model.left.filter((at) => at.id === id).map((at) => at.field) }
              : { stored }),
            ...(why === undefined ? {} : { readOnly: readOnlyWords(why) }),
          };
        },
        onEmit: {
          Closed: (): EditorMessage => EditorMessage.ClosedDocument(),
          Queued: ({ document }, id): EditorMessage => EditorMessage.QueuedDocument({ id, document }),
          Kept: (_event, id): EditorMessage => EditorMessage.KeptRow({ id }),
          Deleted: (_event, id): EditorMessage => EditorMessage.ClickedDelete({ ids: [id] }),
          Duplicated: (_event, id): EditorMessage => EditorMessage.ClickedDuplicate({ ids: [id] }),
        },
      }),
    };
  },
  restore: false,
}).make({
  init: ({ props }) => {
    const view = viewMemory.read(viewKey(props));
    return {
      cursor: null,
      edit: null,
      left: [],
      selected: [],
      anchor: null,
      density: densityMemory.read('all') ?? 'compact',
      hidden: view?.hidden ?? null,
      widths: view?.widths ?? {},
      drag: null,
      held: heldMemory.read(heldKey(props)) ?? [],
      recent: recentMemory.read(viewKey(props)) ?? {},
      height: 600,
      sort: null,
      query: keyOfQuery(props.query),
      confirmed: null,
      target: PAGE,
      asked: 0,
      stopped: false,
      written: NOTHING_WRITTEN,
      reread: 'done' as const,
      rereads: 0,
      saves: [],
      stepped: null,
      here: null,
      bulk: false,
      said: '',
      phone: viewportFrom((q) => globalThis.matchMedia?.(q).matches).phone,
    };
  },
  subscriptions: ({ props, model }) => [
    HtmlSubscription.onMediaQuery(PHONE, (phone) => EditorMessage.ChangedPhone({ phone })),
    model.selected.length > 0 && model.edit === null && !model.bulk && props.item === undefined
      ? HtmlSubscription.shortcuts([{ key: 'Escape', message: EditorMessage.ClearedSelection() }])
      : null,
  ],
  update: ($, message) => {
    const { props, model } = $;
    const { collection, query, definition } = props;
    const place = placeOf(props.app, props.stage);
    const now = nowOf({
      props,
      model,
      documents: $.queries.documents,
      found: $.queries.found,
      queued: documentsIn($.reads.work?.places, place),
    });
    const { rows, columns, structure, changes } = now;
    const editable = props.known && now.readOnly === undefined;

    /** For `Work`: one edit, of changes to queue and of documents whose change it takes back. */
    const edited = (made: ReadonlyArray<Change>, dropped: ReadonlyArray<string> = []) =>
      WorkMessage.EditedDocuments({ place, collection, changes: made, dropped });
    const show = (cell: Cell, home = false) =>
      ShowCell.make({ grid: GRID_ID, cell, ...(home ? { home } : {}) }).pipe(Command.asNoop);
    const opened = (item: string | undefined) => DataEditorEvents.Opened(item === undefined ? {} : { item });
    const remember = (view: Partial<Pick<EditorModel, 'hidden' | 'widths'>>) =>
      Remember.make({
        place: viewKey(props),
        view: { hidden: model.hidden, widths: model.widths, ...view },
      }).pipe(Command.asNoop);

    const rowBy = (id: string) =>
      rows.find((r) => r.id === id) ?? (now.open?.id === id ? now.open : undefined);
    const columnBy = (name: string) => columns.find((c) => c.name === name);
    const documentsHere = () => rows.map((r) => shown(r, changes.get(r.id)));
    const cursor = model.cursor;

    /** What leaves `row` holding `after`: the change to queue, or one to drop when it's as stored. */
    const changeTo = (row: Row, after: Document): Change | undefined =>
      row.source === undefined
        ? { kind: 'insert', id: row.id, document: after }
        : revised(
            { id: row.id, key: row.source.key, document: row.source.document },
            changes.get(row.id),
            after,
          );
    const holds = (row: Row, after: Document) => {
      const change = changeTo(row, after);
      return change === undefined ? edited([], [row.id]) : edited([change]);
    };

    /** What the cell being edited says: a value to queue, nothing new, or why it can't be kept. */
    const readEdit = (edit: Edit, text = edit.text) => {
      const row = rowBy(edit.id);
      const field = columnBy(edit.field)?.field;
      if (row === undefined || field === undefined || text === edit.was) return { row, field } as const;
      const read = readText(field.shape, text, { required: field.required });
      if (read.problem !== undefined) return { row, field, problem: read.problem } as const;
      return {
        row,
        field,
        after: withField(shown(row, changes.get(row.id)), field.name, read.value),
      } as const;
    };

    /** A new document's field left empty: what it needs is missing from here on. */
    const leaving = ({ id, field }: Edit, after?: Document) => {
      const row = rowBy(id);
      const document = after ?? (row === undefined ? undefined : shown(row, changes.get(id)));
      return isNew(id) && document?.[field] === undefined ? { left: [...model.left, { id, field }] } : {};
    };

    /** Commits the edit and goes on to `next`; stays, saying why, when what's typed isn't a value. */
    const commit = (edit: Edit, text: string, next: (from: Cell) => Cell) => {
      const read = readEdit(edit, text);
      if (read.problem !== undefined) return $.evolve({ edit: { ...edit, text, problem: read.problem } });
      const to = next({ id: edit.id, field: edit.field });
      const step = $.evolve({ edit: null, cursor: to, ...leaving(edit, read.after) }).run(show(to));
      return read.after === undefined || read.row === undefined
        ? step
        : step.send(WorkKey, holds(read.row, read.after));
    };

    /**
     * A cell left with something typed that isn't a value: it's still open, for that to be fixed or given up.
     */
    const unread = model.edit !== null && model.edit.problem !== null ? model.edit : null;

    /** Opens the cell to type in; its document, when its value needs more than a line. */
    const start = (at: Cell, typed?: string) => {
      if (unread !== null) {
        const back = { id: unread.id, field: unread.field };
        return $.evolve({ cursor: back }).run(show(back));
      }
      const row = rowBy(at.id);
      const field = columnBy(at.field)?.field;
      if (row === undefined || field === undefined) return $.model;
      const change = changes.get(at.id);
      if (!editable || change?.kind === 'delete') return typed === undefined ? open(at) : $.model;
      if (field.role !== undefined && !isNew(at.id)) return $.send(ToastProvider, KEYS_STAY);
      const value = shown(row, change)[field.name];
      if (!editsInPlace(field, value)) return open(at);
      const was = textToEdit(field, value);
      const choices = choicesFor(field.shape);
      const text =
        typed === undefined
          ? was
          : choices === undefined
            ? typed
            : (choices.find((c) => c.toLowerCase().startsWith(typed.toLowerCase())) ?? was);
      return $.evolve({ cursor: at, edit: { ...at, text, was, problem: null } });
    };

    /** Opens a row's document, the cursor on the row. */
    const open = (at: Cell) => {
      const field = at.field === '' ? (cursor?.field ?? firstField(columns)) : at.field;
      const to = { id: at.id, field };
      const step = $.evolve({ cursor: to, edit: unread, here: at.id }).emit(opened(at.id));
      return model.phone ? step : step.run(show(to));
    };

    const toggled = (id: string, range: boolean) => {
      const at = rows.findIndex((r) => r.id === id);
      const from = range ? rows.findIndex((r) => r.id === model.anchor) : -1;
      const picked = new Set(model.selected);
      if (from < 0) {
        if (picked.has(id)) picked.delete(id);
        else picked.add(id);
      } else
        for (const row of rows.slice(Math.min(from, at), Math.max(from, at) + 1))
          if (canSelect(changes.get(row.id))) picked.add(row.id);
      return [...picked];
    };
    const select = (id: string, range: boolean) => {
      const selected = toggled(id, range);
      const row = rowBy(id);
      const name = row === undefined ? id : rowName(row, structure);
      return $.evolve({
        selected,
        anchor: id,
        said: `${selected.includes(id) ? 'Selected' : 'Deselected'} ${name}. ${counted(selected.length, 'row')} selected.`,
      });
    };
    const toggleAll = () => {
      const can = rows.filter((r) => canSelect(changes.get(r.id))).map((r) => r.id);
      const all = can.length > 0 && can.every((id) => model.selected.includes(id));
      return $.evolve({
        selected: all ? [] : can,
        said: all ? 'Selection cleared.' : `${counted(can.length, 'row')} selected.`,
      });
    };

    const mark = (ids: ReadonlyArray<string>) => {
      const some = ids.map(rowBy).filter((r) => r !== undefined);
      const deletes = some.flatMap((r): ReadonlyArray<Change> =>
        r.source === undefined
          ? []
          : [{ kind: 'delete', id: r.id, key: r.source.key, base: r.source.document }],
      );
      const news = some.filter((r) => r.source === undefined).map((r) => r.id);
      const step = $.evolve({
        selected: [],
        anchor: null,
        edit: unread !== null && !ids.includes(unread.id) ? unread : null,
        said: deletes.length === 0 ? '' : `${counted(deletes.length, 'row')} marked for deletion.`,
      }).send(WorkKey, edited(deletes, news));
      return news.includes(props.item ?? '') ? step.emit(opened(undefined)) : step;
    };

    /** The query as the page's: its rows come next, so what was agreed to or stopped is over. */
    const ask = (next: Query) => {
      const recent = recentOf(model.recent, next, definition);
      const step = $.evolve({ recent, confirmed: null, stopped: false, asked: 0, target: PAGE }).emit(
        DataEditorEvents.Queried({ query: next }),
      );
      return recent === model.recent
        ? step
        : step.run(Remember.make({ place: viewKey(props), recent }).pipe(Command.asNoop));
    };

    const sortBy = (field: string) => {
      const column = columnBy(field);
      if (column === undefined || !sorts(now, column)) return $.model;
      if (now.path?.sort[0] === field && !now.get) {
        const { reverse, ...rest } = query;
        return ask(reverse === true ? rest : { ...rest, reverse: true });
      }
      return $.evolve({ sort: nextSort(model.sort, field, column.field.shape.kind === 'number') });
    };
    const widened = (field: string, width: number) => {
      const widths = { ...model.widths, [field]: Math.max(MIN_WIDTH, Math.round(width)) };
      return { widths };
    };
    const widthNow = (field: string) => model.widths[field] ?? columnBy(field)?.width ?? MIN_WIDTH;

    /** The seed is here: inserts what `make` says and shows it. */
    const insert = (documents: ReadonlyArray<Document>) => {
      const from = nextNew(now.queued);
      return documents.map((document, i): Change => ({ kind: 'insert', id: newId(from + i), document }));
    };
    /** What was left empty, without what an earlier new document left under an id used again. */
    const leftOf = (made: ReadonlyArray<Change>) =>
      model.left.filter((at) => !made.some((change) => change.id === at.id));

    switch (message._tag) {
      // -- The grid's pointer and focus -----------------------------------
      case 'PressedCell': {
        const at = { id: message.id, field: message.field };
        const same = cursor?.id === at.id && cursor.field === at.field;
        const field = columnBy(at.field)?.field;
        // A second press edits; on a key, which can't be, the double click opens the document.
        return same && field !== undefined && (field.role === undefined || isNew(at.id))
          ? start(at)
          : $.evolve({ cursor: at });
      }
      case 'PressedCellTwice':
        return open({ id: message.id, field: message.field });
      case 'FocusedCell': {
        const at = { id: message.id, field: message.field };
        return $.evolve({ cursor: at }).run(show(at));
      }
      case 'OpenedRow':
        return open({ id: message.id, field: '' });
      case 'KeptRow':
        return $.evolve({ cursor: { id: message.id, field: cursor?.field ?? LEAD } }).send(
          WorkKey,
          edited([], [message.id]),
        );
      case 'ToggledRow': {
        const at = { id: message.id, field: LEAD };
        return select(message.id, message.range).evolve({ cursor: at }).run(show(at));
      }
      case 'ToggledAll':
        return toggleAll();
      case 'SortedBy':
        return sortBy(message.field);
      case 'StartedResize':
        return $.evolve({ drag: { field: message.field, from: message.x, width: widthNow(message.field) } });
      case 'MovedResize':
        return model.drag === null
          ? $.model
          : $.evolve(widened(model.drag.field, model.drag.width + message.x - model.drag.from));
      case 'EndedResize':
        return model.drag === null ? $.model : $.evolve({ drag: null }).run(remember({}));
      case 'ResetWidth': {
        const { [message.field]: _, ...widths } = model.widths;
        return $.evolve({ widths }).run(remember({ widths }));
      }
      case 'MeasuredGrid':
        return $.evolve({ height: message.height });

      // -- Its keys -------------------------------------------------------
      case 'PressedGridKey': {
        const at = stopOf(cursor, rows, columns);
        if (at === null) return $.model;
        const { key, shift, mod } = message;
        const move = (to: Cell | undefined, home = false) =>
          to === undefined
            ? $.evolve({ cursor: at })
            : $.evolve({ cursor: to, said: '' }).run(show(to, home));
        const names = [LEAD, ...columns.map((c) => c.name)];
        const across = (n: number) => {
          const i = Math.min(names.length - 1, Math.max(0, names.indexOf(at.field) + n));
          return { id: at.id, field: names[i]! };
        };
        const row = rows.findIndex((r) => r.id === at.id);
        const down = (n: number) =>
          rows.length === 0
            ? undefined
            : { id: rows[Math.min(rows.length - 1, Math.max(0, row + n))]!.id, field: at.field };
        const last = names.length - 1;
        if (mod && key.toLowerCase() === 'a') return editable ? toggleAll() : $.model;
        switch (key) {
          case 'ArrowLeft':
          case 'ArrowRight': {
            const way = key === 'ArrowLeft' ? -1 : 1;
            if (at.id === HEAD && shift && at.field !== LEAD) {
              const next = widened(at.field, widthNow(at.field) + way * 16);
              return $.evolve({ cursor: at, ...next })
                .run(remember(next))
                .run(show(at));
            }
            return move(mod ? { id: at.id, field: names[way < 0 ? 0 : last]! } : across(way), mod && way < 0);
          }
          case 'ArrowUp':
            return at.id === HEAD
              ? $.model
              : row === 0
                ? move({ id: HEAD, field: at.field })
                : move(down(mod ? -rows.length : -1));
          case 'ArrowDown':
            return move(at.id === HEAD ? down(1) : down(mod ? rows.length : 1));
          case 'PageUp':
          case 'PageDown': {
            const page = pageOf(model.height, model.density);
            return move(down(key === 'PageUp' ? -page : page));
          }
          case 'Home':
            return move(
              { id: mod && rows[0] !== undefined ? rows[0].id : at.id, field: names[mod ? 0 : 1] ?? LEAD },
              true,
            );
          case 'End':
            return move({ id: mod ? (rows.at(-1)?.id ?? at.id) : at.id, field: names[last]! });
          case 'Delete':
          case 'Backspace':
            return editable && model.selected.length > 0 ? mark(model.selected) : $.model;
          case ' ': {
            if (at.id === HEAD) return at.field === LEAD ? toggleAll() : sortBy(at.field);
            const change = changes.get(at.id);
            const selects = editable && canSelect(change);
            if (shift) return selects ? select(at.id, false).evolve({ cursor: at }) : $.model;
            if (at.field === LEAD && editable) {
              if (change?.kind === 'delete')
                return $.evolve({ cursor: at })
                  .send(WorkKey, edited([], [at.id]))
                  .run(show(at));
              if (selects) return select(at.id, false).evolve({ cursor: at });
            }
            return open(at);
          }
          case 'Enter':
          case 'F2':
            if (at.id === HEAD) return at.field === LEAD ? toggleAll() : sortBy(at.field);
            return shift ? $.model : at.field === LEAD ? open(at) : start(at);
          default:
            // Typing over a cell replaces its value.
            return at.id === HEAD || at.field === LEAD || mod ? $.model : start(at, key);
        }
      }
      case 'TypedCell':
        return model.edit === null
          ? $.model
          : $.evolve({ edit: { ...model.edit, text: message.text, problem: null } });
      case 'PressedEditKey': {
        const { edit } = model;
        if (edit === null) return $.model;
        const { key, shift } = message;
        if (key === 'Escape') {
          const at = { id: edit.id, field: edit.field };
          return $.evolve({ edit: null, ...leaving(edit) }).run(show(at));
        }
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          const choices = choicesFor(columnBy(edit.field)?.field.shape ?? wholeText) ?? [];
          const i = choices.indexOf(edit.text);
          const next = key === 'ArrowDown' ? i + 1 : i < 0 ? choices.length - 1 : i - 1 + choices.length;
          return choices.length === 0
            ? $.model
            : $.evolve({ edit: { ...edit, text: choices[next % choices.length]!, problem: null } });
        }
        return commit(edit, edit.text, (from) => {
          if (key === 'Enter') {
            const i = rows.findIndex((r) => r.id === from.id);
            const to = rows[Math.min(rows.length - 1, Math.max(0, i + (shift ? -1 : 1)))];
            return { id: to?.id ?? from.id, field: from.field };
          }
          const i = columns.findIndex((c) => c.name === from.field) + (shift ? -1 : 1);
          return {
            id: from.id,
            field: columns[Math.min(columns.length - 1, Math.max(0, i))]?.name ?? from.field,
          };
        });
      }
      case 'PickedChoice':
        return model.edit === null ? $.model : commit(model.edit, message.text, (from) => from);
      case 'LeftCell': {
        // Focus went somewhere else: what was typed is queued if it's a value, and stays, saying why, if it
        // isn't.
        const { edit } = model;
        if (edit === null) return $.model;
        const read = readEdit(edit);
        if (read.problem !== undefined) return $.evolve({ edit: { ...edit, problem: read.problem } });
        const step = $.evolve({ edit: null, ...leaving(edit, read.after) });
        return read.after === undefined || read.row === undefined
          ? step
          : step.send(WorkKey, holds(read.row, read.after));
      }

      // -- What's read ----------------------------------------------------
      case 'ChangedDocuments': {
        const result = $.queries.documents;
        if (result.waiting || now.loading) return $.model;
        const key = keyOfQuery(query);
        const other = model.query !== key;
        const reading = model.reread === 'reading';
        const written = reading
          ? afterReread(model.written, collection, now.documents)
          : other && model.reread === 'done'
            ? NOTHING_WRITTEN
            : model.written;
        const asked = other ? 0 : model.asked;
        const target = other ? PAGE : model.target;
        const goesOn =
          now.more._tag === 'Available' &&
          !model.stopped &&
          now.documents.length < target &&
          (asked < UNASKED || model.confirmed === key);
        const held = heldOf(now, model.widths);
        const step = $.evolve({
          ...(other ? { query: key, cursor: null, edit: null, selected: [], anchor: null, sort: null } : {}),
          written,
          reread: reading ? 'done' : model.reread,
          asked: goesOn ? asked + 1 : asked,
          target,
          held,
          here: now.documents.some((d) => documentId(collection, d.key) === model.here) ? model.here : null,
        });
        const kept =
          keyOfHeld(held) === keyOfHeld(model.held)
            ? step
            : step.run(Remember.make({ place: heldKey(props), held }).pipe(Command.asNoop));
        return goesOn ? kept.loadMore('documents') : kept;
      }
      case 'ClickedMore':
        return $.evolve({
          target: now.documents.length + PAGE,
          asked: 1,
          stopped: false,
          confirmed: keyOfQuery(query),
        }).loadMore('documents');
      case 'ChangedQuery':
        return ask(message.query);
      case 'ClearedQuery':
        return ask({});
      case 'ConfirmedScan':
        return $.evolve({ confirmed: keyOfQuery(query), asked: 0, stopped: false, target: PAGE });
      case 'StoppedScan':
        return $.evolve({ stopped: true });

      // -- The toolbar ----------------------------------------------------
      case 'ToggledColumn': {
        const hidden = now.hidden.includes(message.field)
          ? now.hidden.filter((f) => f !== message.field)
          : [...now.hidden, message.field];
        return $.evolve({ hidden }).run(remember({ hidden }));
      }
      case 'ShowedColumns':
        return $.evolve({ hidden: [] }).run(remember({ hidden: [] }));
      case 'PickedDensity':
        return $.evolve({ density: message.density }).run(
          Remember.make({ place: viewKey(props), density: message.density }).pipe(Command.asNoop),
        );
      case 'PickedExport': {
        const { what, as } = message;
        const save = (documents: ReadonlyArray<Document>) => {
          const names = columns.filter(
            (c) => c.name in Object.fromEntries(structure.fields.map((f) => [f.name, 0])),
          );
          return as === 'csv'
            ? {
                type: 'text/csv',
                text: csvOf(
                  names.map((c) => c.name),
                  documents,
                ),
              }
            : { type: 'application/json', text: `${JSON.stringify(documents, null, 2)}\n` };
        };
        const name = `${props.app}-${props.stage}-${collection}.${as}`;
        if (what === 'shown') {
          const documents = rows.flatMap((r) => (r.source === undefined ? [] : [r.source.document]));
          return $.run(
            SaveFile.make({ name, ...save(documents) }).pipe(
              Command.map(() =>
                EditorMessage.CompletedExport({
                  as,
                  documents: documents.length,
                  whole: true,
                  problem: null,
                }),
              ),
            ),
          );
        }
        return $.run(
          ReadAll.make({ app: props.app, stage: props.stage, collection, query }).pipe(
            Command.match({
              onSuccess: ({ documents, whole }) =>
                EditorMessage.ReadExport({
                  ...save(documents.map((d) => d.document)),
                  name,
                  as,
                  documents: documents.length,
                  whole,
                }),
              onFailure: (error) =>
                EditorMessage.CompletedExport({
                  as,
                  documents: 0,
                  whole: false,
                  problem: failureMessage(error),
                }),
            }),
          ),
        );
      }
      case 'ReadExport': {
        const { name, type, text, as, documents, whole } = message;
        return $.run(
          SaveFile.make({ name, type, text }).pipe(
            Command.map(() => EditorMessage.CompletedExport({ as, documents, whole, problem: null })),
          ),
        );
      }
      case 'CompletedExport': {
        const { as, documents, whole, problem } = message;
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast:
            problem === null
              ? {
                  id: 'data-export',
                  title: `Exported ${counted(documents, 'document')} as ${as.toUpperCase()}`,
                  type: 'success',
                  ...(whole
                    ? {}
                    : { description: 'That’s the most one file takes. A narrower query gets the rest.' }),
                }
              : {
                  id: 'data-export',
                  title: `Couldn’t export ${collection}`,
                  description: problem,
                  type: 'error',
                },
        });
      }
      case 'ClickedCode':
        return now.plan.code === undefined
          ? $.model
          : $.run(
              CopyText.make({ text: now.plan.code }).pipe(
                Command.map((ok) => EditorMessage.CompletedCopy({ ok, what: 'the query as code' })),
              ),
            );
      case 'CompletedCopy':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: message.ok
            ? { id: 'copied:query', title: `Copied ${message.what}`, type: 'success' }
            : { id: 'copied:query', title: 'Couldn’t copy to the clipboard', type: 'error' },
        });

      // -- Documents ------------------------------------------------------
      case 'ClickedAdd':
        return $.run(ReadSeed.make().pipe(Command.map((seed) => EditorMessage.SeededAdd(seed))));
      case 'SeededAdd': {
        const partition = Object.fromEntries(
          Object.entries(query.partition ?? {}).filter(([, v]) => v !== ''),
        );
        const document = blankDocument(structure, documentsHere(), message, partition);
        const [change] = insert([document]);
        const id = change!.id;
        // Where to begin: a key field nobody could make up, else the first that isn't one.
        const first =
          columns.find((c) => c.field.role !== undefined && !filled(document[c.name])) ??
          columns.find(
            (c) => c.field.role === undefined && c.name !== 'id' && editsInPlace(c.field, document[c.name]),
          );
        const at = { id, field: first?.name ?? firstField(columns) };
        const step = $.evolve({ cursor: at, selected: [], sort: null, left: leftOf([change!]) }).send(
          WorkKey,
          edited([change!]),
        );
        if (model.phone || first === undefined) return step.emit(opened(id));
        if (unread !== null) return step.run(show(at, true));
        const text = textToEdit(first.field, document[first.name]);
        return step.evolve({ edit: { ...at, text, was: text, problem: null } }).run(show(at, true));
      }
      case 'ClickedDuplicate':
        return $.run(
          ReadSeed.make().pipe(
            Command.map((seed) => EditorMessage.SeededDuplicate({ ids: message.ids, ...seed })),
          ),
        );
      case 'SeededDuplicate': {
        const here = documentsHere();
        const copies = insert(
          message.ids
            .map(rowBy)
            .filter((r) => r !== undefined)
            .map((row, i) => duplicateOf(shown(row, changes.get(row.id)), structure, here, message, i)),
        );
        const first = copies[0];
        if (first === undefined) return $.model;
        const at = { id: first.id, field: cursor?.field || firstField(columns) };
        const step = $.evolve({ selected: [], anchor: null, cursor: at, left: leftOf(copies) }).send(
          WorkKey,
          edited(copies),
        );
        const seen = model.phone ? step : step.run(show(at, true));
        return copies.length === 1 ? seen.emit(opened(first.id)) : seen;
      }
      case 'ClickedDelete':
        return mark(message.ids);
      case 'ClearedSelection':
        return $.evolve({ selected: [], anchor: null, said: 'Selection cleared.' });
      case 'ClickedBulkEdit':
        return model.selected.length === 1
          ? open({ id: model.selected[0]!, field: '' })
          : $.evolve({ bulk: true });
      case 'ClosedBulkEdit':
        return $.evolve({ bulk: false });
      case 'AppliedBulkEdit': {
        const some = model.selected.map(rowBy).filter((r) => r !== undefined);
        const step = $.evolve({
          bulk: false,
          selected: [],
          anchor: null,
          said: `${counted(some.length, 'row')} changed.`,
        });
        const after = some.map((row) => ({
          row,
          change: changeTo(row, withField(shown(row, changes.get(row.id)), message.field, message.value)),
        }));
        return step.send(
          WorkKey,
          edited(
            after.flatMap(({ change }) => change ?? []),
            after.flatMap(({ row, change }) => (change === undefined ? [row.id] : [])),
          ),
        );
      }
      case 'QueuedDocument': {
        const row = rowBy(message.id);
        if (row === undefined) return $.model;
        // Queued as it is: what it still needs has been seen in its form.
        const left = isNew(row.id)
          ? problemsIn(message.document, structure)
              .filter((problem) => problem.missing)
              .map((problem) => ({ id: row.id, field: String(problem.path[0]) }))
          : [];
        return $.evolve({ left: [...model.left, ...left] }).send(WorkKey, holds(row, message.document));
      }
      case 'ClosedDocument':
        return $.emit(opened(undefined));

      // -- What the change bar did ----------------------------------------
      case 'Saved': {
        const idOf = (d: { readonly key: { readonly pk: string; readonly sk: string } }) =>
          documentId(collection, d.key);
        const saved = new Set(message.documents.map(idOf));
        const inserts = new Map(
          message.changes.flatMap((c) => {
            const key =
              c.kind === 'insert' && definition !== undefined ? keyOf(c.document, definition) : undefined;
            return key === undefined ? [] : [[c.id, documentId(collection, key)] as const];
          }),
        );
        const gone = message.changes.filter((c) => c.kind === 'delete').map((c) => c.id);
        const stays = (id: string) => !saved.has(id) && !gone.includes(id);
        const step = $.evolve({
          written: {
            documents: [...message.documents, ...model.written.documents.filter((d) => stays(idOf(d)))],
            added: [...new Set([...inserts.values(), ...model.written.added])].filter(
              (id) => !gone.includes(id),
            ),
            gone: [...new Set([...gone, ...model.written.gone])].filter((id) => !saved.has(id)),
          },
          reread: 'waiting',
          selected: [],
          anchor: null,
          cursor:
            cursor === null || gone.includes(cursor.id)
              ? null
              : { ...cursor, id: inserts.get(cursor.id) ?? cursor.id },
          saves: message.activity === undefined ? model.saves : [...model.saves, message.activity],
          rereads: $.reads.work?.rereads ?? 0,
        });
        const { item } = props;
        return item === undefined
          ? step
          : gone.includes(item)
            ? step.emit(opened(undefined))
            : inserts.has(item)
              ? step.emit(opened(inserts.get(item)))
              : step;
      }
      case 'Found': {
        const { gone } = message;
        const found = new Set(message.documents.map((d) => documentId(collection, d.key)));
        return $.evolve({
          written: {
            documents: [
              ...message.documents,
              ...model.written.documents.filter((d) => {
                const id = documentId(collection, d.key);
                return !found.has(id) && !gone.includes(id);
              }),
            ],
            added: model.written.added.filter((id) => !gone.includes(id)),
            gone: [...new Set([...gone, ...model.written.gone])].filter((id) => !found.has(id)),
          },
          reread: 'waiting',
          rereads: $.reads.work?.rereads ?? 0,
          cursor: cursor !== null && gone.includes(cursor.id) ? null : cursor,
        });
      }
      case 'ChangedWork': {
        const { work } = $.reads;
        if (work === undefined) return $.model;
        const { rereads, undone, stepped } = work;
        // What was saved here was put back: it no longer says how the documents are.
        const over = model.saves.some((activity) => undone.includes(activity));
        const step = $.evolve({
          ...(over ? { written: NOTHING_WRITTEN, saves: [] } : {}),
          reread:
            over && model.reread === 'waiting'
              ? 'done'
              : model.reread === 'waiting' && rereads > model.rereads
                ? 'reading'
                : model.reread,
        });
        if (stepped === null || stepped.n === model.stepped) return step;
        const taken = step.evolve({ stepped: stepped.n });
        if (stepped.place !== place || stepped.collection !== collection) return taken;
        // Ctrl+Z: to where the edit was, unless that was a new document, which is gone again.
        const row = rowBy(stepped.id);
        const to =
          row === undefined
            ? stopOf(cursor, rows, columns)
            : {
                id: stepped.id,
                field:
                  stepped.field !== null && columnBy(stepped.field) !== undefined
                    ? stepped.field
                    : (cursor?.field ?? LEAD),
              };
        const seen = taken.evolve({
          edit: null,
          cursor: to,
          said:
            row === undefined ? 'Undid the last edit.' : `Undid the last edit to ${rowName(row, structure)}.`,
        });
        const closed =
          props.item !== undefined && isNew(props.item) && !now.queued.some((c) => c.id === props.item)
            ? seen.emit(opened(undefined))
            : seen;
        return to === null || model.phone ? closed : closed.run(show(to));
      }
      case 'EmptiedQueue': {
        const closes = props.item !== undefined && isNew(props.item);
        const step = closes ? $.emit(opened(undefined)) : $.evolve({});
        const at = stopOf(cursor, rows, columns);
        return at === null || model.phone ? step : step.run(show(at));
      }
      case 'FoundMissing': {
        const [at] = message.cells;
        if (at === undefined) return $.model;
        const left = [...model.left, ...message.cells];
        return model.phone || columnBy(at.field) === undefined
          ? open({ id: at.id, field: '' }).evolve({ left })
          : $.evolve({ left, cursor: at }).run(show(at));
      }
      case 'ChangedPhone':
        return $.evolve({ phone: message.phone, edit: null });
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { props } = h;
    const { collection, query, definition } = props;
    const now = nowOf({
      props,
      model,
      documents: h.queries.documents,
      found: h.queries.found,
      queued: documentsIn(h.reads.work?.places, placeOf(props.app, props.stage)),
    });
    const { rows, structure } = now;
    const at = model.cursor === null ? undefined : rows.find((r) => r.id === model.cursor?.id);
    const example = at ?? rows.find((r) => r.source !== undefined);
    const partition = now.path?.partition[0];
    const recent = model.recent[query.index ?? ''] ?? [];
    const offers = recent.filter((v) => v !== String(query.partition?.[partition ?? ''] ?? ''));
    const bar = QueryBar(h, {
      key: 'query',
      props: {
        collection,
        known: props.known,
        ...(definition === undefined ? {} : { definition }),
        structure,
        query,
        example: example === undefined ? null : shown(example, now.changes.get(example.id)),
        values:
          partition === undefined
            ? []
            : offers.length > 0
              ? offers
              : seenValues(
                  rows.map((r) => r.document),
                  partition,
                ).filter((v) => v !== String(query.partition?.[partition] ?? '')),
        valuesAre: offers.length > 0 ? 'recent' : 'seen',
        ...(props.table === undefined ? {} : { size: props.table }),
        hidden: now.hidden,
        density: model.density,
        shown: rows.length,
        more: now.more._tag !== 'End',
        exporting: h.isRunning(ReadAll),
        ...(now.readOnly === undefined ? {} : { readOnly: readOnlyWords(now.readOnly) }),
        quiet: now.asks,
        phone: model.phone,
        plan: planWords(now.plan),
      },
      onEmit: {
        Changed: (event) => EditorMessage.ChangedQuery({ query: event.query }),
        ToggledColumn: ({ field }) => EditorMessage.ToggledColumn({ field }),
        ShowedColumns: () => EditorMessage.ShowedColumns(),
        PickedDensity: ({ density }) => EditorMessage.PickedDensity({ density }),
        Exported: ({ what, as }) => EditorMessage.PickedExport({ what, as }),
        Added: () => EditorMessage.ClickedAdd(),
      },
    });
    const inspector =
      now.open !== undefined
        ? h.children.panels(now.open.id)
        : now.absent !== undefined
          ? absentDocument(h, props, now)
          : undefined;
    return PageBody(h, {
      fill: !model.phone,
      bleed: !model.phone,
      inspector,
      children: [
        h.div
          .key('main')
          .class('db-main')
          .children(
            bar,
            model.phone ? null : planLine(h, now.plan),
            dataBody(h, {
              props,
              model,
              now,
              sorts: (column) => sorts(now, column),
              list: model.phone
                ? now.loading
                  ? cardsLoading(h, `cards:${heldKey(props)}`)
                  : cards(h, {
                      rows,
                      changes: now.changes,
                      structure,
                      open: now.open?.id,
                      left: model.left,
                      held: `cards:${heldKey(props)}`,
                    })
                : undefined,
            }),
          ),
        changeDock(h, { props, model, now }),
        BulkEdit(h, {
          key: 'bulk',
          props: {
            open: model.bulk,
            count: model.selected.length,
            ...(definition === undefined ? {} : { definition }),
            structure,
            returnTo: GRID_ID,
          },
          onEmit: {
            Applied: ({ field, value }) =>
              EditorMessage.AppliedBulkEdit({ field, ...(value === undefined ? {} : { value }) }),
            Closed: () => EditorMessage.ClosedBulkEdit(),
          },
        }),
        h.div.key('said').class('sr-only').attr('role', 'status').children(model.said),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// Parts of its update
// ---------------------------------------------------------------------------

const filled = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
const wholeText = { kind: 'string', label: 'string', nullable: false, schema: {} } as const;

/** The first field that isn't part of the key: where a row's cursor starts. */
const firstField = (columns: ReadonlyArray<Column>): string =>
  (columns.find((c) => c.field.role === undefined && c.name !== 'id') ?? columns[0])?.name ?? LEAD;

const withField = (document: Document, field: string, value: unknown): Document => {
  if (value !== undefined) return { ...document, [field]: value };
  const { [field]: _, ...rest } = document;
  return rest;
};

/**
 * Whether a press on a column's header orders by it: the key's own order, either way, or any order
 * once every document is here. Ordering a page of many would say the first ten are the top ten.
 */
export const sorts = (now: Now, column: Column): boolean =>
  (now.path?.sort[0] === column.name && !now.get) ||
  (now.more._tag === 'End' &&
    now.rows.length > 1 &&
    !['list', 'object', 'union', 'any'].includes(column.field.shape.kind) &&
    column.name in (now.rows.find((r) => column.name in r.document)?.document ?? {}));

/** The partitions asked for, with this one first. */
function recentOf(
  recent: EditorModel['recent'],
  query: Query,
  definition: EditorProps['definition'],
): EditorModel['recent'] {
  const path = pathsOf(definition).find((p) => p.index === query.index);
  const [field] = path?.partition ?? [];
  const value = field === undefined ? undefined : query.partition?.[field];
  if (value === undefined || value === '') return recent;
  const at = query.index ?? '';
  const now = recent[at] ?? [];
  const text = String(value);
  return now[0] === text
    ? recent
    : { ...recent, [at]: [text, ...now.filter((v) => v !== text)].slice(0, RECENT) };
}

const heldOf = (now: Now, widths: Readonly<Record<string, number>>): ReadonlyArray<HeldColumn> =>
  now.columns.slice(0, 20).map((c) => ({
    name: c.name,
    label: c.label,
    width: widths[c.name] ?? c.width,
    pinned: c.pin !== undefined,
    number: c.field.shape.kind === 'number',
    ...(c.field.role === undefined ? {} : { role: c.field.role }),
  }));
const keyOfHeld = (held: ReadonlyArray<HeldColumn>) =>
  held.map((c) => `${c.name}:${c.width}:${c.role ?? ''}`).join('|');
