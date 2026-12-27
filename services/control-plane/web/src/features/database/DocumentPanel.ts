/**
 * The open document, beside the grid: a form from the collection's schema, or the JSON itself, and
 * what was changed on it from the console. What's typed here is its own until it's queued with the
 * rest of the collection's changes.
 */
import { type ActivityEvent, CollectionDefinition } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Equal, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type Change, isNew } from '#domain/change';
import {
  AnyStructure,
  changed,
  differences,
  type Document,
  type Field,
  headingField,
  isCode,
  isStray,
  nameOf,
  problemsIn,
  straysIn,
  type Structure,
  touched,
} from '#domain/documents';
import { agoFormat, counted, fmtNum, momentFormat } from '#domain/format';
import { editText, isRecord, notIn, type Path, type Problem, readJson } from '#domain/shapes';
import { activityHref, collectionHref } from '../../links.ts';
import { ListActivity } from '../../queries/changes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { changesIn, placeOf, typingKey, type Typing } from '../../shell/queued.ts';
import { type Work, WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { Segments } from '../../ui/Filters.ts';
import { Icon } from '../../ui/Icon.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Badge, Button, IconButton } from '../../ui/parts.ts';
import { ActivityRow } from '../activity/ActivityLine.ts';
import { formAfter, formField, FormMessage, formOf, UnnamedNotes } from '../form/form.ts';
import type { FormState } from '../form/state.ts';

const Look = Schema.Literals(['form', 'json']);

const PanelMessage = UiSchema.TaggedEnum({
  ChangedForm: { change: FormMessage },
  TypedJson: { text: Schema.String },
  PickedView: { view: Look },
  ClickedReset: {},
  ClickedQueue: {},
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
  PickedAction: { action: Schema.String },
  ClickedKeep: {},
  RequestedClose: {},
});

export const DocumentPanelEvents = UiSchema.TaggedEnum({
  Closed: {},
  Queued: { document: Schema.Record(Schema.String, Schema.Unknown) },
  Kept: {},
  Deleted: {},
  Duplicated: {},
});

const KeepIt = Html.ref('KeepIt', 'button');

const DocumentSchema = Schema.Record(Schema.String, Schema.Unknown);

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  collection: Schema.String,
  definition: Schema.optional(CollectionDefinition),
  structure: AnyStructure,
  id: Schema.String,
  /** As it's stored; none for one that isn't yet, which is in the queue. */
  stored: Schema.optional(DocumentSchema),
  /** The fields of a new one that were left empty in the grid. */
  left: Schema.optional(Schema.Array(Schema.String)),
  /** Why it's only read here. */
  readOnly: Schema.optional(Schema.String),
});
type Props = typeof Props.Type;

/** The document with what's queued on it, and what's typed on it. */
interface Seen extends Props {
  /** What it's called: its `id`, or its key. */
  readonly name: string;
  readonly document: Document;
  readonly marked: boolean;
  /** Fields queued on it. */
  readonly queued: number;
  readonly typing: Typing;
}
const NONE: Document = {};
const UNTYPED: Typing = { form: null, json: null };
const seen = (props: Props, work: Work | undefined): Seen => {
  const place = placeOf(props.app, props.stage);
  const change = changesIn(work?.places, place, props.collection).find((c) => c.id === props.id);
  const document =
    change === undefined || change.kind === 'delete'
      ? (props.stored ?? NONE)
      : changedOnce(change, props.stored);
  return {
    ...props,
    document,
    name: nameOf(document, props.definition, isNew(props.id) ? 'New document' : props.id),
    marked: change?.kind === 'delete',
    queued: change?.kind === 'update' ? touched(change).length : 0,
    typing: work?.typing[typingKey(place, props.collection, props.id)] ?? UNTYPED,
  };
};

let last:
  | { readonly change: Change; readonly stored: Document | undefined; readonly document: Document }
  | undefined;
/** The same document for the same change: what's typed is kept against it. */
const changedOnce = (change: Change, stored: Document | undefined): Document => {
  if (last?.change === change && last.stored === stored) return last.document;
  last = { change, stored, document: changed(change, stored ?? NONE) };
  return last.document;
};

export const DocumentPanel = Html.component({
  name: 'DocumentPanel',
  props: Props,
  model: Schema.Struct({
    /** As someone picked; null until they do. */
    view: Schema.NullOr(Look),
  }),
  message: PanelMessage,
  events: DocumentPanelEvents,
  reads: { work: { owner: WorkKey, optional: true }, prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    history: {
      query: ListActivity,
      args: ({ props }) =>
        props.stored === undefined
          ? undefined
          : {
              app: props.app,
              stage: props.stage,
              target: `${props.collection}/${nameOf(props.stored, props.definition, props.id)}`,
            },
    },
  },
  restore: false,
}).make({
  init: () => ({ view: null }),
  update: ($, message) => {
    const props = seen($.props, $.reads.work);
    const { app, stage, collection, id, typing } = props;
    const now = formNow(props);
    /** `Work` has what's typed: it's still there after another tab, another document or another page. */
    const typed = (next: Typing | null) =>
      $.send(
        WorkKey,
        WorkMessage.TypedDocument({ place: placeOf(app, stage), collection, id, typing: next }),
      );
    switch (message._tag) {
      case 'ChangedForm':
        return typed({
          form: { from: props.document, state: formAfter(now, message.change) },
          json: null,
        });
      case 'TypedJson': {
        const read = readJson(message.text);
        const value = 'value' in read && isRecord(read.value) ? read.value : undefined;
        const problem =
          read.problem ?? (value === undefined ? 'A document is an object' : keysMoved(props, value));
        return problem === undefined && value !== undefined
          ? typed({
              form: { from: props.document, state: formOf(value) },
              json: { text: message.text, problem: null },
            })
          : typed({ form: typing.form, json: { text: message.text, problem: problem ?? null } });
      }
      case 'PickedView':
        // What isn't JSON can't be drawn as a form: it stays, saying why.
        if (typing.json === null) return $.evolve({ view: message.view });
        return typing.json.problem === null
          ? typed({ ...typing, json: null }).evolve({ view: message.view })
          : $.model;
      case 'ClickedReset':
        return typed(null);
      case 'ClickedQueue':
        return isDirty(props) && problemTyped(props) === undefined
          ? typed(null).emit(DocumentPanelEvents.Queued({ document: now.value }))
          : $.model;
      case 'ClickedCopy':
        return $.run(
          CopyText.make({ text: JSON.stringify(now.value, null, 2) }).pipe(
            Command.map((ok) => PanelMessage.CompletedCopy({ ok })),
          ),
        );
      case 'CompletedCopy':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: message.ok
            ? { id: 'copied:document', title: 'Copied the document as JSON', type: 'success' }
            : { id: 'copied:document', title: 'Couldn’t copy to the clipboard', type: 'error' },
        });
      case 'PickedAction':
        return message.action === 'duplicate'
          ? $.emit(DocumentPanelEvents.Duplicated())
          : // The menu goes with what can be done to it: what takes it back is what's left.
            $.run(HtmlCommand.Focus.make({ ref: KeepIt }).pipe(Command.asNoop)).emit(
              DocumentPanelEvents.Deleted(),
            );
      case 'ClickedKeep':
        return $.emit(DocumentPanelEvents.Kept());
      case 'RequestedClose':
        return $.emit(DocumentPanelEvents.Closed());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const props = seen(h.props, h.reads.work);
    const { structure, readOnly, marked, typing } = props;
    // What was typed as JSON is seen again as JSON.
    const view = model.view ?? (typing.json === null ? 'form' : 'json');
    const fresh = props.stored === undefined;
    const form = formNow(props);
    const dirty = isDirty(props);
    const stuck = problemTyped(props);
    const problems = readOnly === undefined ? problemsIn(form.value, structure) : [];
    const editable = readOnly === undefined && !marked;
    const heading = headingField(structure.fields);
    const headed = heading === undefined ? undefined : form.value[heading.name];
    const title =
      typeof headed === 'string' && headed.trim() !== '' ? headed : fresh ? 'New document' : props.name;
    const actions: ReadonlyArray<MenuEntry> = [
      { value: 'duplicate', label: 'Duplicate', icon: 'copy' },
      { value: 'delete', label: fresh ? 'Discard' : 'Delete', icon: 'trash', danger: true },
    ];
    return Inspector(h, {
      key: 'document',
      props: {
        item: props.id,
        title,
        label: 'Document',
        lead: true,
        still: true,
        ...(title === props.name && !fresh ? { mono: true } : {}),
      },
      onEmit: { RequestedClose: () => PanelMessage.RequestedClose() },
      slots: {
        actions: h.span.class('db-panel-actions').children(
          Segments(h, {
            label: 'Show as',
            value: view,
            choices: [
              { value: 'form', label: readOnly === undefined ? 'Form' : 'Fields' },
              { value: 'json', label: 'JSON' },
            ],
            onPick: (picked) => PanelMessage.PickedView({ view: picked }),
          }),
          IconButton(h, { icon: 'copy', label: 'Copy JSON', size: 's' }).on(
            'click',
            PanelMessage.ClickedCopy(),
          ),
          editable
            ? MenuButton(h, {
                key: 'more',
                props: {
                  entries: actions,
                  label: 'More actions',
                  icon: 'ellipsis',
                  look: 'icon',
                  size: 's',
                  align: 'end',
                },
                onEmit: { Picked: ({ value }) => PanelMessage.PickedAction({ action: value }) },
              })
            : null,
        ),
        body: h.div.class('db-document').children(
          h.div
            .class('db-document-meta')
            .children(
              fresh || title === props.name ? null : h.span.class('mono').children(props.name),
              h.span.children(
                [props.collection, structure.schemaName].filter((w) => w !== undefined).join(' · '),
              ),
            ),
          banner(h, props, problems, dirty),
          view === 'json'
            ? jsonView(h, typing.json, form.value, {
                // What a new one still needs is asked for in its form, and wrong once it's written here.
                problems: fresh && typing.json === null ? problems.filter((p) => !p.missing) : problems,
                strays: straysIn(form.value, structure),
                schemaName: structure.schemaName,
                editable,
              })
            : editable
              ? h.div.class('sf-form').children(
                  fieldsOf(structure, form.value).map((field) =>
                    formField(
                      h,
                      {
                        root: props.definition?.schema,
                        schemaName: structure.schemaName,
                        state: form,
                        before: props.document,
                        problems,
                        fresh,
                        on: (change) => PanelMessage.ChangedForm({ change }),
                      },
                      fieldPlace(field, structure, fresh),
                    ),
                  ),
                )
              : readView(h, fieldsOf(structure, form.value), form.value),
          history(h, props, h.reads.prefs?.utc === true),
        ),
        foot: editable
          ? h.div.class('db-panel-foot').children(
              h.span
                .class('t-small t-secondary min-w-0 flex-1 truncate')
                .children(
                  stuck ??
                    (dirty
                      ? ''
                      : fresh
                        ? 'New, not saved yet'
                        : props.queued > 0
                          ? `${counted(props.queued, 'field')} queued`
                          : ''),
                ),
              Button(h, { size: 's', variant: 'link', disabled: !dirty && typing.json === null })
                .on('click', PanelMessage.ClickedReset())
                .children('Reset'),
              Button(h, { size: 's', variant: 'primary', disabled: !dirty || stuck !== undefined })
                .attr('title', dirty ? undefined : 'Nothing to queue: edit a field first')
                .on('click', PanelMessage.ClickedQueue())
                .children('Queue change'),
            )
          : readOnly === undefined
            ? null
            : h.p.class('db-panel-why').children(Icon(h, 'lock', 's'), h.span.children(readOnly)),
      },
    });
  },
});

type H = Html.H<typeof PanelMessage.Type> & {
  readonly queries: {
    readonly history: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<ActivityEvent> }, unknown>;
  };
};

/** The form as it stands: what's typed in it, over the document as it is now. */
const formNow = (props: Seen): FormState => {
  const state = typedNow(props);
  return props.left === undefined ? state : { ...state, left: [...state.left, ...props.left] };
};
const typedNow = ({ document, typing: { form } }: Seen): FormState => {
  if (form === null) return formOf(document);
  if (form.from === document || Equal.equals(form.from, document)) return form.state;
  // Queued from the grid meanwhile, or read again: what's typed keeps the fields it changed.
  return { ...form.state, value: rebased(form.from, form.state.value, document) };
};
const rebased = (from: Document, to: Document, now: Document): Document =>
  changed({ kind: 'update', id: '', key: { pk: '', sk: '' }, base: from, ...differences(from, to) }, now);

const isDirty = (props: Seen): boolean => {
  const { form, json } = props.typing;
  return (
    json?.problem != null ||
    (form !== null &&
      (Object.keys(form.state.bad).length > 0 || !Equal.equals(formNow(props).value, props.document)))
  );
};

/** Why what's typed can't be queued: some of it isn't a value yet. */
const problemTyped = (props: Seen): string | undefined => {
  const { json } = props.typing;
  if (json !== null && json.problem !== null) return json.problem;
  const bad = Object.keys(formNow(props).bad);
  if (bad.length === 0) return undefined;
  const path = JSON.parse(bad[0]!) as ReadonlyArray<string | number>;
  return `Fix ${path.filter((p) => p !== '+').join('.')} first`;
};

/** A stored document keeps its key: a new one is another document. */
const keysMoved = (props: Seen, value: Document): string | undefined => {
  const { definition } = props;
  if (props.stored === undefined || definition === undefined) return undefined;
  const moved = [...definition.partition, ...definition.sort].find(
    (f) => !Equal.equals(value[f], props.stored![f]),
  );
  return moved === undefined
    ? undefined
    : `${moved} is part of the key, which can’t change. Duplicate the document to give it a new one.`;
};

/** The schema's fields, and any this document has besides. */
const fieldsOf = (structure: Structure, document: Document): ReadonlyArray<Field> =>
  structure.fields.filter((f) => f.declared || f.role !== undefined || Object.hasOwn(document, f.name));

const fieldPlace = (field: Field, structure: Structure, fresh: boolean) => ({
  path: [field.name],
  name: field.name,
  shape: field.shape,
  required: field.required,
  code: isCode(field),
  note:
    field.role !== undefined
      ? `${field.role} key`
      : field.ttl
        ? 'TTL'
        : field.declared
          ? undefined
          : isStray(field, structure)
            ? notIn(structure.schemaName)
            : '',
  unnamed: isStray(field, structure),
  locked:
    field.role !== undefined && !fresh
      ? 'Keys can’t change. Duplicate the document to give it a new one.'
      : field.sealed
        ? 'Sealed in its reader’s browser: only they can open it.'
        : undefined,
});

const banner = (h: H, props: Seen, problems: ReadonlyArray<Problem>, dirty: boolean) => {
  const { structure, app, stage, collection } = props;
  if (props.marked)
    return h.div
      .class('flash')
      .attrs({ 'data-tone': 'warn', role: 'status' })
      .children(
        Icon(h, 'trash'),
        h.div
          .class('flash-body')
          .children(
            h.div.class('flash-title').children('Marked for deletion'),
            h.div.children('It’s deleted when the queued changes are saved.'),
          ),
        h.div
          .class('flash-actions')
          .children(
            Button(h, { size: 's' }).ref(KeepIt).on('click', PanelMessage.ClickedKeep()).children('Keep it'),
          ),
      );
  // Someone filling in a new one, or fixing it, has it under each field.
  if (problems.length === 0 || dirty || props.stored === undefined) return null;
  const mono = (text: string) => h.span.class('mono').children(text);
  const missing = problems.filter((p) => p.missing);
  const other = problems.find((p) => !p.missing);
  return h.div
    .class('flash')
    .attrs({ 'data-tone': 'warn', role: 'status' })
    .children(
      Icon(h, 'triangle-exclamation-point'),
      h.div.class('flash-body').children(
        h.div.class('flash-title').children(`Doesn’t match ${structure.schemaName ?? 'the schema'}`),
        h.div.children(
          missing.flatMap((p, i) => [i === 0 ? null : ', ', mono(p.path.join('.'))]),
          missing.length === 0
            ? null
            : missing.length === 1
              ? ' is required and missing.'
              : ' are required and missing.',
          missing.length > 0 && other !== undefined ? ' ' : null,
          other === undefined ? null : [mono(other.path.join('.')), `: ${other.message}`],
        ),
        h.div.class('mt-1').children(
          h.a
            .class('link')
            .attr('href', collectionHref(app, { time: {}, stage }, collection, { tab: 'structure' }))
            .children(structure.schemaName === undefined ? 'The schema' : `${structure.schemaName} schema`),
        ),
      ),
    );
};

const jsonView = (
  h: H,
  /** As it's typed; none until it is. */
  typed: Typing['json'],
  value: Document,
  options: {
    readonly problems: ReadonlyArray<Problem>;
    /** What it has that its schema doesn't name. */
    readonly strays: ReadonlyArray<Path>;
    readonly schemaName: string | undefined;
    readonly editable: boolean;
  },
): View.Content<typeof PanelMessage.Type> => {
  const { problems, strays, schemaName, editable } = options;
  const text = typed?.text ?? JSON.stringify(value, null, 2);
  const problem = typed?.problem ?? null;
  const area = h.textarea
    .id(h.id('json'))
    .class('ctl mono sf-json')
    .attrs({
      'aria-label': 'Document as JSON',
      spellcheck: 'false',
      autocomplete: 'off',
      rows: String(Math.min(40, Math.max(10, text.split('\n').length + 1))),
      'aria-invalid': problem === null ? undefined : 'true',
      'aria-describedby': h.id('json-problems'),
      readonly: editable ? undefined : '',
    })
    .value(text);
  return h.div.class('grid gap-2').children(
    editable ? area.on('input', ({ value: now }) => PanelMessage.TypedJson({ text: now })) : area,
    h.div
      .id(h.id('json-problems'))
      .class('grid gap-1')
      .children(
        problem !== null
          ? h.p
              .key('json')
              .class('field-error')
              .attr('role', 'alert')
              .children(Icon(h, 'circle-exclamation-point', 's'), problem)
          : problems.slice(0, 20).map((p, i) =>
              h.p
                .key(String(i))
                .class('field-error')
                .children(
                  Icon(h, 'circle-exclamation-point', 's'),
                  h.span.children(
                    h.span.class('mono').children(p.path.length === 0 ? 'document' : p.path.join('.')),
                    `: ${p.missing ? 'required' : p.message.charAt(0).toLowerCase() + p.message.slice(1)}`,
                  ),
                ),
            ),
        problem === null ? UnnamedNotes(h, strays, schemaName) : null,
      ),
  );
};

/** Its fields to read, where they can't be changed. */
const readView = (h: H, fields: ReadonlyArray<Field>, document: Document) =>
  h.dl.class('db-read').children(
    fields
      .filter((f) => document[f.name] !== undefined)
      .map((field) => {
        const value = document[field.name];
        const text = editText(field.shape, value);
        return h.div
          .key(field.name)
          .children(
            h.dt.children(
              h.span.class('mono').children(field.name),
              h.span
                .class('sf-note')
                .children(field.role === undefined ? (field.ttl ? 'TTL' : '') : `${field.role} key`),
            ),
            h.dd
              .class(typeof value === 'object' && value !== null && 'db-read-json', isCode(field) && 'mono')
              .children(
                field.sealed ? Badge(h, 'Sealed') : value === null ? 'null' : text === '' ? '""' : text,
              ),
          );
      }),
  );

/** What was changed on it from the console, newest first. */
const history = (h: H, props: Seen, utc: boolean) => {
  const result = h.queries.history;
  const events = AsyncResult.isSuccess(result) ? result.value.items : [];
  if (events.length === 0) return null;
  const { app, stage, collection, name } = props;
  const [ago, when] = [agoFormat(utc), momentFormat(utc)];
  return h.section.class('db-history').children(
    h.h3
      .class('t-heading-xs')
      .children('History', h.span.class('t-secondary font-normal').children(fmtNum(events.length))),
    h.ul.class('activity').children(
      events.slice(0, 8).map((event) =>
        ActivityRow(h, event, {
          href: activityHref(app, { time: {}, stage }, { q: `${collection}/${name}`, item: event.id }),
          ago,
          when,
        }),
      ),
    ),
  );
};
