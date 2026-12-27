/**
 * A value as a form, drawn from its schema: a collection's document, a job's payload, an event for a
 * channel. A field each, by what it takes (a choice, a number, a moment, a list, an object's own
 * fields, one of several shapes), with what's wrong under it. What a schema can't be drawn as is JSON.
 *
 * The state is the document as it would be and, beside it, what's typed that doesn't read as a value
 * yet, so nothing typed is lost or rewritten under the caret.
 */
import './form.css';
import { absurd, Schema } from 'effect';
import { UiSchema, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Document } from '#domain/documents';
import {
  alternativeLabel,
  alternativesOf,
  blankOf,
  editText,
  isRecord,
  itemOf,
  notIn,
  type Path,
  type Problem,
  propertiesOf,
  readJson,
  readText,
  restOf,
  type Shape,
  suits,
  typeWords,
} from '#domain/shapes';
import { Segments } from '../../ui/Filters.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { FormState } from './state.ts';

const PathSchema = Schema.Array(Schema.Union([Schema.String, Schema.Finite]));

export const formOf = (value: Document): FormState => ({ value, texts: {}, bad: {}, left: [] });

export const FormMessage = UiSchema.TaggedEnum({
  /** What a field reads as now: `value`, none, or why it's neither. */
  TypedField: {
    path: PathSchema,
    text: Schema.String,
    value: Schema.optional(Schema.Unknown),
    problem: Schema.optional(Schema.String),
  },
  /** Left: a value reads as the console writes it again. */
  LeftField: { path: PathSchema },
  SetField: { path: PathSchema, value: Schema.Unknown },
  RemovedField: { path: PathSchema },
  /** A list's next item, typed. */
  TypedItem: { path: PathSchema, text: Schema.String },
  AddedItem: { path: PathSchema, value: Schema.Unknown },
  FailedItem: { path: PathSchema, problem: Schema.String },
});
export type FormMessage = typeof FormMessage.Type;

const at = (path: Path): string => JSON.stringify(path);
/** Where a list's next item is typed. */
const nextOf = (path: Path): Path => [...path, '+'];

const valueAt = (value: unknown, path: Path): unknown =>
  path.reduce<unknown>(
    (now, key) => (Array.isArray(now) ? now[Number(key)] : isRecord(now) ? now[String(key)] : undefined),
    value,
  );

/** `value` with what's at `path` replaced, or taken away when `to` is undefined. */
function withAt(value: unknown, path: Path, to: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return to;
  if (Array.isArray(value)) {
    const i = Number(key);
    return rest.length === 0 && to === undefined
      ? value.toSpliced(i, 1)
      : value.with(i, withAt(value[i], rest, to));
  }
  const now = isRecord(value) ? value : {};
  const name = String(key);
  if (rest.length === 0 && to === undefined) {
    const { [name]: _, ...others } = now;
    return others;
  }
  return { ...now, [name]: withAt(now[name], rest, to) };
}

const without = (record: Readonly<Record<string, string>>, gone: (key: string) => boolean) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !gone(key)));

const leftWith = ({ left }: FormState, key: string) => (left.includes(key) ? left : [...left, key]);

/** Everything typed at or under a path: it's stale once the value there is replaced. */
const under = (path: Path) => {
  const start = at(path).slice(0, -1);
  return (key: string) => key === `${start}]` || key.startsWith(`${start},`);
};

export function formAfter(state: FormState, message: FormMessage): FormState {
  switch (message._tag) {
    case 'TypedField': {
      const key = at(message.path);
      const texts = { ...state.texts, [key]: message.text };
      return message.problem !== undefined
        ? { ...state, texts, bad: { ...state.bad, [key]: message.problem } }
        : {
            ...state,
            value: withAt(state.value, message.path, message.value) as Document,
            texts,
            bad: without(state.bad, (k) => k === key),
          };
    }
    case 'LeftField': {
      const key = at(message.path);
      const next =
        valueAt(state.value, message.path) === undefined ? { ...state, left: leftWith(state, key) } : state;
      return key in state.bad || !(key in state.texts)
        ? next
        : { ...next, texts: without(state.texts, (k) => k === key) };
    }
    case 'SetField':
    case 'RemovedField': {
      // What's typed in the list around a removed item is by places that have moved.
      const parent = message.path.slice(0, -1);
      const stale = under(Array.isArray(valueAt(state.value, parent)) ? parent : message.path);
      return {
        value: withAt(
          state.value,
          message.path,
          message._tag === 'SetField' ? message.value : undefined,
        ) as Document,
        texts: without(state.texts, stale),
        bad: without(state.bad, stale),
        left: message._tag === 'SetField' ? state.left : leftWith(state, at(message.path)),
      };
    }
    case 'TypedItem': {
      const key = at(nextOf(message.path));
      return {
        ...state,
        texts: { ...state.texts, [key]: message.text },
        bad: without(state.bad, (k) => k === key),
      };
    }
    case 'AddedItem': {
      const key = at(nextOf(message.path));
      const now = valueAt(state.value, message.path);
      return {
        ...state,
        value: withAt(state.value, message.path, [
          ...(Array.isArray(now) ? (now as ReadonlyArray<unknown>) : []),
          message.value,
        ]) as Document,
        texts: without(state.texts, (k) => k === key),
        bad: without(state.bad, (k) => k === key),
      };
    }
    case 'FailedItem':
      return { ...state, bad: { ...state.bad, [at(nextOf(message.path))]: message.problem } };
    default:
      return absurd<never>(message);
  }
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

/** A place in the document: a field, an object's property, a list's item. */
export interface Place {
  readonly path: Path;
  readonly name: string;
  readonly shape: Shape;
  readonly required: boolean;
  /** What's said of it at the end of its label: `partition key`, `TTL`. */
  readonly note?: string | undefined;
  /** The schema doesn't name it, which its note says. */
  readonly unnamed?: boolean | undefined;
  /** Why it can't be changed. */
  readonly locked?: string | undefined;
  /** Its words are read letter by letter: an id. */
  readonly code?: boolean | undefined;
  /** An object's fields that what's picked above it already says. */
  readonly fixed?: ReadonlyArray<string> | undefined;
}

export interface FormOptions<M> {
  /** The definition's whole schema, which `$ref`s are resolved in. */
  readonly root: unknown;
  readonly schemaName: string | undefined;
  readonly state: FormState;
  /** The document as it was opened: whether a text needs more than a line doesn't change as it's typed. */
  readonly before: Document;
  readonly problems: ReadonlyArray<Problem>;
  /** A new one: what it needs isn't wrong before its field has been left empty. */
  readonly fresh?: boolean | undefined;
  readonly on: (message: FormMessage) => M;
}

type H<M> = Html.H<M>;
/** Objects drawn inside one another; deeper ones are JSON. */
const DEEPEST = 4;

const idOf = <M>(h: H<M>, path: Path) => h.id('field', path.join('.'));

/** A new one's field, still to be filled in. */
const isAsked = <M>({ fresh, state }: FormOptions<M>, { path }: Place): boolean =>
  fresh === true && valueAt(state.value, path) === undefined && !state.left.includes(at(path));

const problemAt = <M>(options: FormOptions<M>, place: Place, whole: boolean): string | undefined => {
  const key = at(place.path);
  const typed = options.state.bad[key];
  if (typed !== undefined) return typed;
  const found = options.problems.find((p) =>
    whole
      ? place.path.every((k, i) => p.path[i] === k) && p.path.length >= place.path.length
      : p.path.length === place.path.length && place.path.every((k, i) => p.path[i] === k),
  );
  if (found === undefined) return undefined;
  if (isAsked(options, place)) return undefined;
  if (found.missing && found.path.length === place.path.length)
    return options.schemaName === undefined ? 'Required' : `Required by ${options.schemaName}`;
  const inside = found.path.slice(place.path.length).join('.');
  return `${inside === '' ? '' : `${inside}: `}${found.message}`;
};

/** Under a value's JSON, where there's no label to say it on: what's there that its schema doesn't name. */
export const UnnamedNotes = <M>(
  h: H<M>,
  unnamed: ReadonlyArray<Path>,
  schemaName: string | undefined,
): ReadonlyArray<View.Content<M>> =>
  unnamed.slice(0, 20).map((path) =>
    h.p
      .key(at(path))
      .class('field-note')
      .children(
        h.span.class('mono').children(path.join('.')),
        h.span.class('schema-mark').children(notIn(schemaName)),
      ),
  );

/** A field with its label and what's wrong with it. */
export const formField = <M>(h: H<M>, options: FormOptions<M>, place: Place, depth = 0): View.Content<M> => {
  const { shape, path, name } = place;
  const value = valueAt(options.state.value, path);
  const set = value !== undefined;
  const drawn = controlFor(h, options, place, value, depth);
  const problem = place.locked === undefined ? problemAt(options, place, drawn.whole) : undefined;
  const id = idOf(h, path);
  // What takes it away: a field that needn't be there goes, and one that may be null is.
  const clear =
    place.locked !== undefined || !set
      ? undefined
      : !place.required
        ? options.on(FormMessage.RemovedField({ path }))
        : shape.nullable && value !== null
          ? options.on(FormMessage.SetField({ path, value: null }))
          : undefined;
  const words = h.span.class('mono').attr('title', shape.description).children(name);
  // Its type is said after its name, not in it.
  const labelled = drawn.group
    ? h.span.id(`${id}-label`).class('field-label').children(words)
    : h.label.class('field-label').attr('for', id).children(words);
  return h.div
    .key(at(path))
    .class('field sf-field')
    .attrs(
      drawn.group
        ? {
            role: 'group',
            'aria-labelledby': `${id}-label`,
            'aria-describedby': problem === undefined ? `${id}-type` : `${id}-type ${id}-problem`,
          }
        : {},
    )
    .children(
      h.div.class('sf-label').children(
        labelled,
        h.span.id(`${id}-type`).class('sf-type').children(typeWords(shape)),
        h.span.class('sf-note').children(
          place.unnamed
            ? h.span.class('schema-mark').children(place.note)
            : (place.note ??
                (!place.required
                  ? 'Optional'
                  : isAsked(options, place) && place.locked === undefined
                    ? 'Required'
                    : '')),
          clear === undefined
            ? null
            : h.button
                .class('sf-clear')
                .attrs({
                  type: 'button',
                  'aria-label': place.required ? `Set ${name} to null` : `Clear ${name}`,
                  title: place.required ? 'Set to null' : 'Clear',
                })
                .on('click', clear)
                .children(Icon(h, 'x', 's')),
        ),
      ),
      drawn.control,
      problem === undefined
        ? null
        : h.p
            .id(`${id}-problem`)
            .class('field-error')
            .children(Icon(h, 'circle-exclamation-point', 's'), h.span.children(problem)),
    );
};

interface Drawn<M> {
  readonly control: View.Content<M>;
  /** Several controls under one name, rather than one the label is for. */
  readonly group?: boolean;
  /** It shows everything inside it at once, so what's wrong anywhere in it is said under it. */
  readonly whole: boolean;
}

const LONG_NAME = /(body|content|description|summary|text|notes?|message|markdown|html|bio|prompt)$/i;
const isLong = (value: unknown, name: string): boolean =>
  typeof value === 'string' ? value.length > 90 || value.includes('\n') : LONG_NAME.test(name);

const controlFor = <M>(
  h: H<M>,
  options: FormOptions<M>,
  place: Place,
  value: unknown,
  depth: number,
): Drawn<M> => {
  const { shape, path, locked } = place;
  const id = idOf(h, path);
  if (locked !== undefined)
    return {
      whole: false,
      control: h.div
        .class('ctl-wrap')
        .attr('title', locked)
        .children(
          Icon(h, 'lock', 's'),
          h.input
            .id(id)
            .class('ctl', 'mono')
            .attrs({ 'data-size': 's', readonly: '', 'data-locked': '', 'aria-describedby': `${id}-type` })
            .value(editText(shape, value)),
        ),
    };
  const fits = value === undefined || suits(shape, options.root, value);
  if (!fits || (depth >= DEEPEST && ['object', 'union', 'list'].includes(shape.kind)))
    return { whole: true, control: jsonControl(h, options, place, value) };
  switch (shape.kind) {
    case 'enum':
    case 'boolean': {
      const choices = shape.kind === 'boolean' ? [true, false] : (shape.choices ?? []);
      const words = choices.map(String);
      const pick = (word: string) =>
        options.on(FormMessage.SetField({ path, value: choices[words.indexOf(word)] }));
      const now = editText(shape, value);
      return words.length <= 4 && words.join('').length <= 34
        ? {
            whole: false,
            group: true,
            control: Segments(h, {
              label: place.name,
              value: now,
              choices: words.map((word) => ({ value: word, label: word })),
              onPick: pick,
            }),
          }
        : {
            whole: false,
            group: true,
            control: SelectField(h, {
              key: `pick:${at(path)}`,
              props: {
                label: place.name,
                size: 's',
                value: now === '' ? null : now,
                placeholder: emptyWords(place, value),
                options: words.map((word) => ({ value: word, label: word })),
              },
              onEmit: { Picked: ({ value: word }) => pick(word) },
            }),
          };
    }
    case 'list':
      return listControl(h, options, place, Array.isArray(value) ? value : [], depth);
    case 'object':
      return objectControl(h, options, place, isRecord(value) ? value : undefined, depth);
    case 'union':
      return unionControl(h, options, place, value, depth);
    case 'any':
      return { whole: true, control: jsonControl(h, options, place, value) };
    case 'string':
    case 'url':
    case 'number':
    case 'datetime':
    case 'epoch':
      return { whole: false, control: textControl(h, options, place, value) };
    default:
      return absurd<never>(shape.kind);
  }
};

const emptyWords = (place: Place, value: unknown): string =>
  value === null ? 'null' : place.shape.kind === 'url' ? 'https://' : place.required ? '' : 'Not set';

const ICONS: Partial<Record<Shape['kind'], IconName>> = {
  url: 'link',
  datetime: 'calendar-clock',
  epoch: 'calendar-clock',
};

const textControl = <M>(h: H<M>, options: FormOptions<M>, place: Place, value: unknown): View.Content<M> => {
  const { shape, path } = place;
  const id = idOf(h, path);
  const key = at(path);
  const text = options.state.texts[key] ?? editText(shape, value);
  const wrong = problemAt(options, place, false) !== undefined;
  const read = (typed: string) => {
    const result = readText(shape, typed, { required: place.required });
    return options.on(
      result.problem === undefined
        ? FormMessage.TypedField({ path, text: typed, value: result.value })
        : FormMessage.TypedField({ path, text: typed, problem: result.problem }),
    );
  };
  const attrs = {
    'aria-invalid': wrong ? 'true' : undefined,
    'aria-describedby': wrong ? `${id}-type ${id}-problem` : `${id}-type`,
    placeholder: emptyWords(place, value),
    autocomplete: 'off',
    spellcheck: 'false',
  } as const;
  if (shape.kind === 'string' && !place.code && isLong(valueAt(options.before, path), String(path.at(-1))))
    return h.textarea
      .id(id)
      .class('ctl sf-long')
      .attrs(attrs)
      .attr('rows', String(Math.min(12, Math.max(3, text.split('\n').length))))
      .value(text)
      .on('input', ({ value: typed }) => read(typed))
      .on('blur', options.on(FormMessage.LeftField({ path })));
  const icon = ICONS[shape.kind];
  const input = h.input
    .id(id)
    .class('ctl', place.code && 'mono', shape.kind === 'number' && 'tabular')
    .attrs({
      ...attrs,
      'data-size': 's',
      inputmode: shape.kind === 'number' ? 'decimal' : shape.kind === 'url' ? 'url' : undefined,
      title: icon === 'calendar-clock' ? 'UTC' : undefined,
    })
    .value(text)
    .on('input', ({ value: typed }) => read(typed))
    .on('blur', options.on(FormMessage.LeftField({ path })));
  return icon === undefined ? input : h.div.class('ctl-wrap').children(Icon(h, icon, 's'), input);
};

const jsonControl = <M>(h: H<M>, options: FormOptions<M>, place: Place, value: unknown): View.Content<M> => {
  const { path } = place;
  const id = idOf(h, path);
  const text = options.state.texts[at(path)] ?? (value === undefined ? '' : JSON.stringify(value, null, 2));
  const wrong = problemAt(options, place, true) !== undefined;
  return h.textarea
    .id(id)
    .class('ctl mono sf-json')
    .attrs({
      rows: String(Math.min(14, Math.max(2, text.split('\n').length))),
      placeholder: 'JSON',
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-invalid': wrong ? 'true' : undefined,
      'aria-describedby': wrong ? `${id}-type ${id}-problem` : `${id}-type`,
    })
    .value(text)
    .on('input', ({ value: typed }) => {
      if (typed.trim() === '' && !place.required)
        return options.on(FormMessage.TypedField({ path, text: typed, value: undefined }));
      const read = readJson(typed);
      return options.on(
        read.problem === undefined
          ? FormMessage.TypedField({ path, text: typed, value: read.value })
          : FormMessage.TypedField({ path, text: typed, problem: read.problem }),
      );
    })
    .on('blur', options.on(FormMessage.LeftField({ path })));
};

/** Kinds whose values are a few letters: a list of them is typed in one field. */
const isPlain = (shape: Shape) => !['list', 'object', 'union', 'any'].includes(shape.kind);

const listControl = <M>(
  h: H<M>,
  options: FormOptions<M>,
  place: Place,
  items: ReadonlyArray<unknown>,
  depth: number,
): Drawn<M> => {
  const { path, name } = place;
  const item = itemOf(place.shape, options.root);
  const id = idOf(h, path);
  if (isPlain(item) && items.every((v) => suits(item, options.root, v))) {
    const key = at(nextOf(path));
    const typed = options.state.texts[key] ?? '';
    const wrong = options.state.bad[key];
    const add = () => {
      if (typed.trim() === '') return undefined;
      const read = readText(item, typed.trim(), { required: true });
      return options.on(
        read.problem === undefined
          ? FormMessage.AddedItem({ path, value: read.value })
          : FormMessage.FailedItem({ path, problem: read.problem }),
      );
    };
    return {
      whole: true,
      control: h.div.class('grid gap-1.5').children(
        h.div.class('sf-list').children(
          items.map((value, i) =>
            h.span
              .key(`${i}:${String(value)}`)
              .class('sf-list-item')
              .children(
                h.span.class('truncate').children(editText(item, value)),
                h.button
                  .class('db-filter-remove')
                  .attrs({ type: 'button', 'aria-label': `Remove ${editText(item, value)}` })
                  .on('click', options.on(FormMessage.RemovedField({ path: [...path, i] })))
                  .children(Icon(h, 'x', 's')),
              ),
          ),
          h.input
            .key('next')
            .id(id)
            .class('sf-list-next')
            .attrs({
              'aria-label': `Add to ${name}`,
              placeholder: 'Add',
              autocomplete: 'off',
              spellcheck: 'false',
              'aria-invalid': wrong === undefined ? undefined : 'true',
            })
            .value(typed)
            .on('input', ({ value }) => options.on(FormMessage.TypedItem({ path, text: value })))
            .on(
              'keydown',
              ({ key: pressed, composing }) =>
                composing
                  ? undefined
                  : pressed === 'Enter' || pressed === ','
                    ? (add() ?? options.on(FormMessage.TypedItem({ path, text: '' })))
                    : pressed === 'Backspace' && typed === '' && items.length > 0
                      ? options.on(FormMessage.RemovedField({ path: [...path, items.length - 1] }))
                      : undefined,
              { preventDefault: true },
            )
            .on('blur', add),
        ),
        wrong === undefined
          ? null
          : h.p
              .class('field-error')
              .children(Icon(h, 'circle-exclamation-point', 's'), h.span.children(wrong)),
      ),
      group: true,
    };
  }
  return {
    group: true,
    whole: false,
    control: h.div.class('sf-nested').children(
      items.map((_, i) =>
        h.div
          .key(String(i))
          .class('sf-nested-item')
          .children(
            formField(
              h,
              options,
              { path: [...path, i], name: `${name}[${i}]`, shape: item, required: true, note: '' },
              depth + 1,
            ),
            IconButton(h, { icon: 'trash', label: `Remove ${name}[${i}]`, size: 's' }).on(
              'click',
              options.on(FormMessage.RemovedField({ path: [...path, i] })),
            ),
          ),
      ),
      Button(h, { size: 's', icon: 'plus' })
        .key('add')
        .on(
          'click',
          options.on(FormMessage.AddedItem({ path, value: blankOf(item, options.root) ?? emptyOf(item) })),
        )
        .children(`Add ${item.name ?? 'item'}`),
    ),
  };
};

/** Something to start a place that has no plainest value from. */
const emptyOf = (shape: Shape): unknown =>
  shape.kind === 'object' ? {} : shape.kind === 'list' ? [] : shape.kind === 'any' ? null : '';

const objectControl = <M>(
  h: H<M>,
  options: FormOptions<M>,
  place: Place,
  value: Readonly<Record<string, unknown>> | undefined,
  depth: number,
): Drawn<M> => {
  const { path, name, shape } = place;
  if (value === undefined)
    return {
      group: true,
      whole: false,
      control: Button(h, { size: 's', icon: 'plus' })
        .id(idOf(h, path))
        .class('justify-self-start')
        .on(
          'click',
          options.on(
            FormMessage.SetField({ path, value: blankOf({ ...shape, nullable: false }, options.root) ?? {} }),
          ),
        )
        .children(`Set ${name}`),
    };
  const properties = propertiesOf(shape, options.root);
  const rest = restOf(shape, options.root);
  const others = Object.keys(value).filter((k) => !properties.some((p) => p.name === k));
  // With nothing to say what's in it, it's JSON.
  if (properties.length === 0 && (rest === undefined || rest.kind === 'any'))
    return { whole: true, control: jsonControl(h, options, place, value) };
  const typed = options.state.texts[at(nextOf(path))] ?? '';
  const taken = typed.trim() !== '' && Object.hasOwn(value, typed.trim());
  const add = () =>
    typed.trim() === '' || taken || rest === undefined
      ? undefined
      : options.on(
          FormMessage.SetField({
            path: [...path, typed.trim()],
            value: blankOf(rest, options.root) ?? emptyOf(rest),
          }),
        );
  return {
    group: true,
    whole: false,
    control: h.div.class('sf-nested').children(
      properties
        .filter((p) => !place.fixed?.includes(p.name))
        .map((p) =>
          formField(
            h,
            options,
            { path: [...path, p.name], name: p.name, shape: p.shape, required: p.required },
            depth + 1,
          ),
        ),
      others.map((k) =>
        formField(
          h,
          options,
          {
            path: [...path, k],
            name: k,
            shape: rest ?? { kind: 'any', label: 'any', nullable: true, schema: {} },
            required: false,
            note: rest === undefined ? notIn(shape.name) : '',
            unnamed: rest === undefined,
          },
          depth + 1,
        ),
      ),
      rest === undefined
        ? null
        : h.div
            .key('next')
            .class('sf-entry-next')
            .children(
              h.input
                .class('ctl mono')
                .attrs({
                  'data-size': 's',
                  'aria-label': `Add a name to ${name}`,
                  placeholder: 'Add a name',
                  autocomplete: 'off',
                  spellcheck: 'false',
                  'aria-invalid': taken ? 'true' : undefined,
                })
                .value(typed)
                .on('input', ({ value: text }) => options.on(FormMessage.TypedItem({ path, text })))
                .on('keydown', ({ key: pressed }) => (pressed === 'Enter' ? add() : undefined), {
                  preventDefault: true,
                }),
              Button(h, { size: 's', disabled: typed.trim() === '' || taken })
                .on('click', add)
                .children('Add'),
            ),
    ),
  };
};

const unionControl = <M>(
  h: H<M>,
  options: FormOptions<M>,
  place: Place,
  value: unknown,
  depth: number,
): Drawn<M> => {
  const { path, name, shape } = place;
  const { root } = options;
  const some = alternativesOf(shape, root);
  const now = value === undefined || value === null ? -1 : some.findIndex((a) => suits(a, root, value));
  const labels = some.map((a) => alternativeLabel(a, root));
  const one = some[now];
  // What the picker names is fixed by it: a `type` of one value isn't a field to fill in as well.
  const fixed =
    one === undefined
      ? []
      : propertiesOf(one, root).flatMap((p) =>
          p.required &&
          p.shape.choices?.length === 1 &&
          isRecord(value) &&
          value[p.name] === p.shape.choices[0]
            ? [p.name]
            : [],
        );
  return {
    group: true,
    whole: false,
    control: h.div.class('grid gap-2').children(
      SelectField(h, {
        key: `kind:${at(path)}`,
        props: {
          label: `${name}: which`,
          size: 's',
          value: now < 0 ? null : String(now),
          placeholder: emptyWords(place, value),
          options: labels.map((label, i) => ({ value: String(i), label })),
        },
        onEmit: {
          Picked: ({ value: picked }) => {
            const next = some[Number(picked)]!;
            return options.on(FormMessage.SetField({ path, value: blankOf(next, root) ?? emptyOf(next) }));
          },
        },
      }),
      one === undefined
        ? null
        : controlFor(h, options, { ...place, shape: one, fixed }, value, depth + 1).control,
    ),
  };
};
