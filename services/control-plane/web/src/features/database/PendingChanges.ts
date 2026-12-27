/**
 * The changes queued on one collection's documents, as a bar over the page's foot, and the review
 * they're saved from together. The collection's own page has it, and Database, where each collection
 * with changes waiting has its bar.
 *
 * A save says what it saw of everything it changes. When something else changed a document since,
 * nothing is written: the review shows what was there, what's there now and what was asked for, and
 * the person says which stays.
 */
import { CollectionDefinition, DATA_WRITE_MAX, DataDocument, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Equal, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { Change, type Update } from '#domain/change';
import {
  carriedOver,
  changed,
  type Document,
  documentId,
  keyOf,
  nameOf,
  problemsOf,
  problemWords,
  straysIn,
  type Structure,
  structureOf,
  touched,
  valueText,
  writesOf,
} from '#domain/documents';
import { failureMessage } from '#domain/errors';
import { excerpt, excerpts } from '#domain/excerpt';
import { counted } from '#domain/format';
import { type Problem, unnamedWords } from '#domain/shapes';
import { WriteData, Written } from '../../queries/documents.ts';
import { changesIn, placeOf } from '../../shell/queued.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { ChangeBar } from '../../ui/ChangeBar.ts';
import { Diff, type DiffLine } from '../../ui/Diff.ts';
import { Segments } from '../../ui/Filters.ts';
import { Button, Flash } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { Cell } from './editorModel.ts';
import { isAsked } from './rows.ts';

const Choice = Schema.Literals(['theirs', 'mine']);
type Choice = typeof Choice.Type;

/** A document someone changed first: as it is now, or none when it's gone. */
const Clash = Schema.Struct({ id: Schema.String, current: Schema.NullOr(DataDocument) });
type Clash = typeof Clash.Type;

const PendingMessage = UiSchema.TaggedEnum({
  ClickedReview: {},
  ClosedReview: {},
  ClickedDiscard: {},
  TypedName: { value: Schema.String },
  ConfirmedSave: {},
  Chose: { id: Schema.String, choice: Choice },
  ChoseAll: { choice: Choice },
  FinishedWrite: { written: Written },
  FailedWrite: { reason: Schema.String },
});
type PendingMessage = typeof PendingMessage.Type;

export const PendingChangesEvents = UiSchema.TaggedEnum({
  /**
   * Written: what was asked, the documents as they are after it, and the change's id in Activity, which
   * isn't known of a save whose answer never came.
   */
  Saved: {
    changes: Schema.Array(Change),
    documents: Schema.Array(DataDocument),
    activity: Schema.optional(Schema.String),
  },
  /** What someone else left there, once it's been chosen from: the documents, and the ids of those gone. */
  Found: { documents: Schema.Array(DataDocument), gone: Schema.Array(Schema.String) },
  /** The bar went with the last change: focus is the page's to place. */
  Emptied: {},
  /** Review was asked for with these still to be filled in: from here on they're wrong, as if left empty. */
  FoundMissing: { cells: Schema.Array(Cell) },
});

export const PendingChanges = Html.component({
  name: 'PendingChanges',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    collection: Schema.String,
    definition: Schema.optional(CollectionDefinition),
    /**
     * The fields of new documents left empty, where they're filled in on this page: what the others need
     * isn't said until then, or until Review.
     */
    left: Schema.optional(Schema.Array(Cell)),
    /** What takes focus once a save or a discard takes the bar away. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    reviewing: Schema.Boolean,
    typed: Schema.String,
    error: Schema.NullOr(Schema.String),
    /** What's being written, or was when it was refused. */
    sending: Schema.Array(Change),
    clashes: Schema.Array(Clash),
    /** What a new document's key already has there, rather than an edited one's changes. */
    exists: Schema.Boolean,
    choices: Schema.Record(Schema.String, Choice),
  }),
  message: PendingMessage,
  events: PendingChangesEvents,
  reads: {
    work: { owner: WorkKey, optional: true },
  },
  restore: false,
}).make({
  init: () => ({
    reviewing: false,
    typed: '',
    error: null,
    sending: [],
    clashes: [],
    exists: false,
    choices: {},
  }),
  update: ($, message) => {
    const { app, stage, collection } = $.props;
    const { model } = $;
    const place = placeOf(app, stage);
    const changes = changesIn($.reads.work?.places, place, collection);
    /** For `Work`: `over` are saved or given up, with `next` in their place. */
    const settled = (over: ReadonlyArray<Change>, next: ReadonlyArray<Change>, stored: boolean) =>
      WorkMessage.SettledChanges({ place, collection, ids: over.map((c) => c.id), changes: next, stored });
    const calm = { error: null, clashes: [], choices: {}, exists: false } as const;
    const write = (batch: ReadonlyArray<Change>) =>
      WriteData.make({ app, stage, collection, writes: writesOf(batch) }).pipe(
        Command.match({
          onSuccess: (written) => PendingMessage.FinishedWrite({ written }),
          onFailure: (error) => PendingMessage.FailedWrite({ reason: failureMessage(error) }),
        }),
      );
    /**
     * What was being written is in the table; its change in Activity isn't known when an earlier try did it.
     */
    const saved = (
      written: ReadonlyArray<Change>,
      documents: ReadonlyArray<DataDocument>,
      activity?: string,
    ) => {
      const left = changes.length - written.length;
      const title = `Saved ${counted(written.length, 'change')} to ${stage}`;
      const over = $.evolve({ ...calm, reviewing: left > 0, typed: '', sending: [] }).send(
        WorkKey,
        settled(written, [], true),
      );
      const step = (
        stage === PROD_STAGE || activity === undefined
          ? over.send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: {
                id: `data-saved:${activity ?? `${place}/${collection}`}`,
                title,
                ...(activity === undefined
                  ? {}
                  : { description: `Activity can put ${written.length === 1 ? 'it' : 'them'} back.` }),
                type: 'success',
              },
            })
          : over.send(
              WorkKey,
              WorkMessage.Offered({
                id: `activity:${activity}`,
                title,
                done: `Put ${collection} back as it was on ${stage}`,
                undo: Undo.Reverts({ app, activity, stored: true }),
              }),
            )
      ).emit(
        PendingChangesEvents.Saved({
          changes: written,
          documents,
          ...(activity === undefined ? {} : { activity }),
        }),
      );
      return left > 0 ? step : step.emit(PendingChangesEvents.Emptied());
    };
    switch (message._tag) {
      case 'ClickedReview': {
        const cells = askedIn(changes, structureOnly($.props.definition), $.props.left);
        return cells.length > 0
          ? $.emit(PendingChangesEvents.FoundMissing({ cells }))
          : $.evolve({ ...calm, reviewing: true, typed: '' });
      }
      case 'ClosedReview':
        return $.evolve({ ...calm, reviewing: false, typed: '' });
      case 'TypedName':
        return $.evolve({ typed: message.value });
      case 'ClickedDiscard': {
        const n = counted(changes.length, 'change');
        return $.send(WorkKey, settled(changes, [], false))
          .send(
            WorkKey,
            WorkMessage.Offered({
              id: `discard:${place}/${collection}`,
              title: `Discarded ${n} to ${collection}`,
              done: `${n} to ${collection} queued again`,
              undo: Undo.Requeues({ place, collection, changes }),
            }),
          )
          .emit(PendingChangesEvents.Emptied());
      }
      case 'Chose':
        return $.evolve({ choices: { ...model.choices, [message.id]: message.choice } });
      case 'ChoseAll':
        return $.evolve({
          choices: Object.fromEntries(model.clashes.map((c) => [c.id, message.choice])),
        });
      case 'ConfirmedSave': {
        if (model.clashes.length === 0) {
          const batch = changes.slice(0, DATA_WRITE_MAX);
          return batch.length === 0
            ? $.evolve({ reviewing: false })
            : $.evolve({ error: null, sending: batch }).run(write(batch));
        }
        // What the person chose, on what's there now; what was to be saved beside it goes along.
        const clashes = new Map(model.clashes.map((c) => [c.id, c]));
        const kept = model.sending.map((change): Change | undefined => {
          const clash = clashes.get(change.id);
          if (clash === undefined) return change;
          if ((model.choices[change.id] ?? 'theirs') === 'theirs') return undefined;
          return carriedOver(
            change,
            clash.current === null
              ? undefined
              : { ...clash.current, id: documentId(collection, clash.current.key) },
          );
        });
        const batch = kept.filter((c) => c !== undefined);
        // With nothing left to write, what's there now is what's read next.
        const step = $.evolve({ ...calm, sending: batch, reviewing: batch.length > 0 })
          .send(WorkKey, settled(model.sending, batch, batch.length === 0))
          .emit(
            PendingChangesEvents.Found({
              documents: model.clashes.flatMap((c) => c.current ?? []),
              gone: model.clashes.filter((c) => c.current === null).map((c) => c.id),
            }),
          );
        if (batch.length > 0) return step.run(write(batch));
        return changes.length <= model.sending.length ? step.emit(PendingChangesEvents.Emptied()) : step;
      }
      case 'FinishedWrite': {
        const { written } = message;
        const { sending } = model;
        if (written._tag === 'Saved') return saved(sending, written.documents, written.activity);
        const { clashes, there, documents } = standing(collection, sending, written, $.props.definition);
        // A document that has what was asked of it already: an earlier try was written and its answer
        // lost, to a dropped connection or a page left meanwhile, or someone else did the same.
        const rest = sending.filter((change) => !there.includes(change));
        if (rest.length === 0) return saved(there, documents);
        const step =
          there.length === 0
            ? $.evolve({})
            : $.evolve({ sending: rest })
                .send(WorkKey, settled(there, [], true))
                .emit(PendingChangesEvents.Saved({ changes: there, documents }));
        return clashes.length > 0
          ? step.evolve({ clashes, exists: written.code === 'exists', choices: {} })
          : there.length > 0
            ? step.run(write(rest))
            : // Nothing it says of a document matches: the reason alone, to try again on.
              step.evolve({ error: written.message });
      }
      case 'FailedWrite':
        return $.evolve({ error: message.reason });
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, stage, collection, definition, left, returnTo } = h.props;
    const changes = changesIn(h.reads.work?.places, placeOf(app, stage), collection);
    const structure = structureOnly(definition);
    const running = h.isRunning(WriteData);
    // What's being written stays in the dialog, whatever the queue holds by then.
    const reviewed =
      (running || model.clashes.length > 0) && model.sending.length > 0
        ? model.sending
        : changes.slice(0, DATA_WRITE_MAX);
    const conflicted = model.clashes.length > 0 && !running;
    // A delete that gives way to what's there now deletes nothing.
    const deletes = reviewed.filter(
      (c) => c.kind === 'delete' && !(conflicted && isTheirs(model.clashes, model.choices, c.id)),
    ).length;
    const mine = model.sending.filter((c) => !isTheirs(model.clashes, model.choices, c.id)).length;
    const n = reviewed.length;
    const title = conflicted
      ? model.exists
        ? 'Those keys are taken'
        : `${model.clashes.length === 1 ? 'A document' : `${model.clashes.length} documents`} changed since you read ${model.clashes.length === 1 ? 'it' : 'them'}`
      : `Save ${n < changes.length ? `${n} of ${counted(changes.length, 'change')}` : counted(n, 'change')} to ${collection}${
          deletes === 0
            ? ''
            : deletes === n
              ? n === 1
                ? ': a delete'
                : ': all deletes'
              : `, including ${counted(deletes, 'delete')}`
        }`;
    const undecided = model.clashes.some((c) => model.choices[c.id] === undefined);
    return h.div.class('contents').children(
      ChangeBar(h, {
        alone: true,
        count: changes.length,
        stage,
        to: collection,
        what: partsOf(changes),
        invalid: invalidWords(changes, structure, definition, left),
        onReview: PendingMessage.ClickedReview(),
        onDiscard: PendingMessage.ClickedDiscard(),
      }),
      ReviewDialog(h, {
        key: 'review',
        open: model.reviewing,
        title,
        where: { app, stage },
        target: [
          'table ',
          h.span.class('mono').children(`${app}-${stage}`),
          ' · collection ',
          h.span.class('mono').children(collection),
        ],
        confirmLabel: conflicted
          ? mine === 0
            ? 'Keep theirs'
            : `Save ${counted(mine, 'change')}`
          : `Save ${counted(n, 'change')}`,
        danger: deletes > 0,
        running,
        error: model.error,
        notReady: conflicted && undecided ? 'Choose what stays for each document first' : undefined,
        typed:
          deletes > 0 && stage === PROD_STAGE
            ? {
                name: collection,
                value: model.typed,
                onInput: (value) => PendingMessage.TypedName({ value }),
              }
            : undefined,
        wide: conflicted,
        returnTo,
        body: conflicted
          ? conflictBody(h, model.clashes, model.sending, model.choices, collection, definition, model.exists)
          : reviewBody(h, reviewed, changes.length, collection, structure),
        onConfirm: PendingMessage.ConfirmedSave(),
        onClose: PendingMessage.ClosedReview(),
      }),
    );
  },
});

const partsOf = (changes: ReadonlyArray<Change>): string =>
  (['update', 'insert', 'delete'] as const)
    .map((kind) => ({ kind, n: changes.filter((c) => c.kind === kind).length }))
    .filter(({ n }) => n > 0)
    .map(({ kind, n }) => counted(n, kind))
    .join(' · ');

const structures = new WeakMap<CollectionDefinition, Structure>();
const NO_STRUCTURE = structureOf(undefined, []);
/** The collection's structure by its definition alone: what a change is checked with. */
const structureOnly = (definition: CollectionDefinition | undefined): Structure => {
  if (definition === undefined) return NO_STRUCTURE;
  const kept = structures.get(definition);
  if (kept !== undefined) return kept;
  const made = structureOf(definition, []);
  structures.set(definition, made);
  return made;
};

/** What a change's document is called. */
export const changeName = (change: Change, definition: CollectionDefinition | undefined): string =>
  change.kind === 'insert'
    ? nameOf(change.document, definition, 'new document')
    : nameOf(change.base, definition, change.id);

/** Each change's problems, found once: a check of a large document on every render would be felt. */
const checked = new WeakMap<
  Change,
  { readonly structure: Structure; readonly problems: ReturnType<typeof problemsOf> }
>();
const problemsFor = (change: Change, structure: Structure) => {
  const kept = checked.get(change);
  if (kept?.structure === structure) return kept.problems;
  const problems = problemsOf(change, structure);
  checked.set(change, { structure, problems });
  return problems;
};

type Left = ReadonlyArray<Cell> | undefined;
const waits = (change: Change, problem: Problem, left: Left): boolean =>
  problem.missing && left !== undefined && isAsked(left, change.id, String(problem.path[0]));
/** What new documents need that nobody was told of yet. */
const askedIn = (changes: ReadonlyArray<Change>, structure: Structure, left: Left): ReadonlyArray<Cell> =>
  changes.flatMap((change) =>
    problemsFor(change, structure)
      .filter((problem) => waits(change, problem, left))
      .map((problem) => ({ id: change.id, field: String(problem.path[0]) })),
  );

/** Why the changes can't be saved as they are: `src_43 needs feedUrl`, `and 2 more`. */
const invalidWords = (
  changes: ReadonlyArray<Change>,
  structure: Structure,
  definition: CollectionDefinition | undefined,
  left: Left,
): string | undefined => {
  const wrong = changes
    .map((change) => ({
      change,
      problems: problemsFor(change, structure).filter((problem) => !waits(change, problem, left)),
    }))
    .filter(({ problems }) => problems.length > 0);
  if (wrong.length > 0) {
    const { change, problems } = wrong[0]!;
    const words = problemWords(changeName(change, definition), problems);
    return wrong.length === 1 ? words : `${words}, and ${wrong.length - 1} more`;
  }
  if (definition === undefined) return undefined;
  const keys = new Set<string>();
  for (const change of changes) {
    if (change.kind !== 'insert') continue;
    const key = keyOf(change.document, definition);
    if (key === undefined) continue;
    const id = `${key.pk}\n${key.sk}`;
    if (keys.has(id)) return `Two new documents have the key ${changeName(change, definition)}`;
    keys.add(id);
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// The review
// ---------------------------------------------------------------------------

/** The most of a value it draws. */
const VALUE_CHARS = 400;
const line = (kind: DiffLine['kind'], field: string, value: unknown): DiffLine => ({
  kind,
  field,
  value: excerpt(valueText(value), VALUE_CHARS),
});
/** What's said of a field a document will have that the collection's schema doesn't know. */
const marksOf = (document: Document, structure: Structure) => {
  const strays = straysIn(document, structure);
  return (field: string) => unnamedWords(field, strays, structure.schemaName);
};
/** What a field held and what it will, each cut to where they differ. */
const fieldLines = (change: Update, field: string, mark: string | undefined): ReadonlyArray<DiffLine> => {
  if (change.set[field] === undefined) return [line('removed', field, change.base[field])];
  const [was = '', now = ''] = excerpts(
    [valueText(change.base[field]), valueText(change.set[field])],
    VALUE_CHARS,
  );
  return [
    { kind: 'removed', field, value: was },
    { kind: 'added', field, value: now, mark },
  ];
};
const DELETE_FIELDS = 4;
const INSERT_FIELDS = 40;

type H = Html.H<PendingMessage>;

const listOf = (h: H, names: ReadonlyArray<string>) =>
  names.flatMap((name, i) => [
    i === 0 ? '' : i === names.length - 1 ? ' and ' : ', ',
    h.span.key(name).class('mono').children(name),
  ]);

const reviewBody = (
  h: H,
  changes: ReadonlyArray<Change>,
  all: number,
  collection: string,
  structure: Structure,
) => [
  ...changes.map((change) => {
    const name = changeName(change, structure.definition);
    const mono = h.span.class('mono').children(name);
    const inOrder = (document: Document) =>
      [
        ...structure.fields.map((f) => f.name).filter((f) => document[f] !== undefined),
        ...Object.keys(document).filter((f) => !structure.fields.some((s) => s.name === f)),
      ].filter((f) => document[f] !== undefined);
    const some = (kind: 'added' | 'removed', document: Document, most: number) => {
      const fields = inOrder(document);
      const mark = kind === 'added' ? marksOf(document, structure) : () => undefined;
      return [
        ...fields.slice(0, most).map((f) => ({ ...line(kind, f, document[f]), mark: mark(f) })),
        ...(fields.length > most
          ? [
              {
                kind: 'same',
                field: '',
                value: `and ${fields.length - most} more fields`,
                prose: true,
              } as const,
            ]
          : []),
      ];
    };
    const mark = change.kind === 'update' ? marksOf(changed(change, change.base), structure) : undefined;
    const of =
      change.kind === 'update'
        ? {
            end: `update · ${touched(change).length} ${touched(change).length === 1 ? 'field' : 'fields'}`,
            note: h.span.children(
              'Only if ',
              listOf(h, touched(change)),
              touched(change).length === 1 ? ' still holds what you saw' : ' still hold what you saw',
            ),
            lines: touched(change).flatMap((f) => fieldLines(change, f, mark?.(f))),
          }
        : change.kind === 'insert'
          ? {
              end: 'insert',
              note: h.span.children('Only if ', mono, ' doesn’t exist yet'),
              lines: some('added', change.document, INSERT_FIELDS),
            }
          : {
              end: 'delete',
              note: h.span.children('Only if ', mono, ' hasn’t changed since you loaded it'),
              lines: some('removed', change.base, DELETE_FIELDS),
            };
    return h.div
      .key(change.id)
      .children(Diff(h, { head: `${collection}/${name}`, end: of.end, note: of.note, lines: of.lines }));
  }),
  h.p
    .key('all-or-none')
    .class('t-small t-secondary')
    .children(
      all > changes.length
        ? `One transaction of ${changes.length}, the most a save holds: if any condition fails, nothing is written. The other ${all - changes.length} stay queued.`
        : 'One transaction: if any condition fails, nothing is written.',
    ),
];

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

/**
 * What a refused save found, by what the server says of its documents: which someone else got to
 * first, and which are as they were asked to be, with those documents.
 */
const standing = (
  collection: string,
  sending: ReadonlyArray<Change>,
  written: Extract<Written, { _tag: 'Conflicted' }>,
  definition: CollectionDefinition | undefined,
) => {
  const clashes: Array<Clash> = [];
  const there: Array<Change> = [];
  const documents: Array<DataDocument> = [];
  for (const change of sending) {
    const key =
      change.kind !== 'insert'
        ? change.key
        : definition === undefined
          ? undefined
          : keyOf(change.document, definition);
    if (key === undefined) continue;
    const id = documentId(collection, key);
    const current = written.current.find((d) => documentId(collection, d.key) === id);
    if (current === undefined && !written.gone.some((k) => documentId(collection, k) === id)) continue;
    if (carriedOver(change, current && { ...current, id }) !== undefined)
      clashes.push({ id: change.id, current: current ?? null });
    else {
      there.push(change);
      if (current !== undefined) documents.push(current);
    }
  }
  return { clashes, there, documents };
};

const isTheirs = (
  clashes: ReadonlyArray<Clash>,
  choices: Readonly<Record<string, Choice>>,
  id: string,
): boolean => clashes.some((c) => c.id === id) && choices[id] !== 'mine';

const conflictBody = (
  h: H,
  clashes: ReadonlyArray<Clash>,
  sending: ReadonlyArray<Change>,
  choices: Readonly<Record<string, Choice>>,
  collection: string,
  definition: CollectionDefinition | undefined,
  exists: boolean,
) => {
  const others = sending.length - clashes.length;
  return [
    Flash(h, {
      tone: 'warn',
      children: [
        `Nothing was written. ${
          exists
            ? 'A document is stored under each of these keys already.'
            : 'Someone else, or the app, wrote to what you changed.'
        } Choose what stays${
          others === 0
            ? ''
            : others === 1
              ? '; your other change goes with it'
              : `; your other ${counted(others, 'change')} go with it`
        }.`,
      ],
      actions:
        clashes.length > 1
          ? [
              Button(h, { size: 's' })
                .key('theirs')
                .on('click', PendingMessage.ChoseAll({ choice: 'theirs' }))
                .children('Keep all theirs'),
              Button(h, { size: 's' })
                .key('mine')
                .on('click', PendingMessage.ChoseAll({ choice: 'mine' }))
                .children('Use all mine'),
            ]
          : undefined,
    }),
    ...clashes.map((clash) => {
      const change = sending.find((c) => c.id === clash.id)!;
      return h.div
        .key(clash.id)
        .children(conflict(h, clash, change, choices[clash.id], collection, definition));
    }),
  ];
};

/** One document: what was read, what's there now, what was asked, and which stays. */
const conflict = (
  h: H,
  clash: Clash,
  change: Change,
  choice: Choice | undefined,
  collection: string,
  definition: CollectionDefinition | undefined,
) => {
  const base: Document | undefined = change.kind === 'insert' ? undefined : change.base;
  const now = clash.current?.document;
  const mine = change.kind === 'delete' ? undefined : changed(change, base ?? {});
  const fields = [
    ...new Set([...Object.keys(base ?? {}), ...Object.keys(now ?? {}), ...Object.keys(mine ?? {})]),
  ].filter((f) =>
    now === undefined
      ? change.kind === 'update' && touched(change).includes(f)
      : base === undefined
        ? !Equal.equals(now[f], mine?.[f])
        : !Equal.equals(base[f], now[f]) || (change.kind === 'update' && touched(change).includes(f)),
  );
  const said =
    now === undefined
      ? 'Deleted since you read it'
      : base === undefined
        ? 'Stored already'
        : change.kind === 'delete'
          ? 'Changed since you read it; you marked it for deletion'
          : 'Changed since you read it';
  const labels: Readonly<Record<Choice, string>> =
    now === undefined
      ? { theirs: 'Leave it deleted', mine: 'Write it again' }
      : change.kind === 'delete'
        ? { theirs: 'Keep it', mine: 'Delete it' }
        : { theirs: 'Keep theirs', mine: 'Use mine' };
  /** The versions side by side, each cut to where they differ. */
  const texts = new Map(
    fields.map((field) => {
      const versions = [base, now, mine].filter((d) => d !== undefined);
      const cut = excerpts(
        versions.map((d) => valueText(d[field])),
        VALUE_CHARS,
      );
      return [field, new Map(versions.map((d, i) => [d, cut[i]!]))] as const;
    }),
  );
  const value = (document: Document | undefined, field: string, against?: Document) =>
    h.td
      .attr(
        'data-differs',
        document !== undefined && against !== undefined && !Equal.equals(document[field], against[field])
          ? ''
          : undefined,
      )
      .children(
        document === undefined
          ? h.span.class('t-secondary').children('—')
          : h.span.class('db-conflict-value').children(texts.get(field)?.get(document) ?? ''),
      );
  const structure = structureOnly(definition);
  const mark = mine === undefined ? undefined : marksOf(mine, structure);
  const unknown = (field: string) =>
    Equal.equals(mine?.[field], (now ?? base)?.[field]) ? undefined : mark?.(field);
  return h.section
    .class('diff db-conflict')
    .attr('aria-label', `${collection}/${changeName(change, definition)}`)
    .children(
      h.div
        .class('diff-head')
        .children(
          h.span.class('mono').children(`${collection}/${changeName(change, definition)}`),
          h.span.class('diff-end').children(said),
        ),
      fields.length === 0
        ? null
        : h.div.class('overflow-x-auto').children(
            h.table.class('tbl db-conflict-table').children(
              h.thead.children(
                h.tr.children(
                  h.th.attr('scope', 'col').children('Field'),
                  base === undefined ? null : h.th.attr('scope', 'col').children('When you read it'),
                  now === undefined ? null : h.th.attr('scope', 'col').children('Now'),
                  change.kind === 'delete' ? null : h.th.attr('scope', 'col').children('Yours'),
                ),
              ),
              h.tbody.children(
                fields.map((field) =>
                  h.tr.key(field).children(
                    h.th
                      .attr('scope', 'row')
                      .class('mono')
                      .children(
                        field,
                        unknown(field) === undefined
                          ? null
                          : h.span.class('schema-mark').children(unknown(field)),
                      ),
                    base === undefined ? null : value(base, field).key('base'),
                    now === undefined ? null : value(now, field, base ?? mine).key('now'),
                    change.kind === 'delete' ? null : value(mine, field, base ?? now).key('mine'),
                  ),
                ),
              ),
            ),
          ),
      h.div.class('db-conflict-choice').children(
        Segments(h, {
          label: `What stays of ${changeName(change, definition)}`,
          value: choice ?? '',
          choices: [
            { value: 'theirs', label: labels.theirs },
            { value: 'mine', label: labels.mine },
          ],
          onPick: (picked) =>
            PendingMessage.Chose({ id: clash.id, choice: picked === 'mine' ? 'mine' : 'theirs' }),
        }),
      ),
    );
};
