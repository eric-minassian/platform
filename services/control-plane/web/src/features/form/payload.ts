/**
 * What's sent by hand, as it's written: a job's message, an event, one for a channel. It's a form
 * drawn from the schema the config declares (`form.ts`), or its JSON, whichever is easier; without a
 * schema it's JSON alone. What's wrong is found by the reader the control plane checks it with, so
 * what this takes isn't refused there.
 *
 * The form edits documents, and a payload can be any JSON, so it's held as the one field of one.
 */
import './form.css';
import { JOB_PAYLOAD_MAX_BYTES } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { UiSchema, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtBytes, inSentence } from '#domain/format';
import {
  alternativesOf,
  blankOf,
  type Check,
  checkOf,
  isRecord,
  type Problem,
  propertiesOf,
  readJson,
  shapeOf,
  suits,
  type Path,
  unnamedIn,
  unnamedWords,
} from '#domain/shapes';
import { Segments } from '../../ui/Filters.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { formAfter, formField, FormMessage, formOf, UnnamedNotes } from './form.ts';
import { FormState } from './state.ts';

const ROOT = 'payload';

export const PayloadState = Schema.Struct({
  as: Schema.Literals(['form', 'json']),
  form: FormState,
  /** What it was opened with: a field's look doesn't change as it's typed in. */
  before: Schema.Record(Schema.String, Schema.Unknown),
  /** Its JSON as typed; null until it's typed in. */
  typed: Schema.NullOr(Schema.Struct({ text: Schema.String, problem: Schema.NullOr(Schema.String) })),
});
export type PayloadState = typeof PayloadState.Type;

export const PayloadMessage = UiSchema.TaggedEnum({
  PickedPayloadView: { as: PayloadState.fields.as },
  TypedPayload: { text: Schema.String },
  EditedPayload: { message: FormMessage },
});
export type PayloadMessage = typeof PayloadMessage.Type;

/** Whether a schema says enough of what's in it for a form. */
const drawable = (schema: unknown): boolean => {
  if (schema === undefined) return false;
  const shape = shapeOf(schema, schema);
  if (shape.kind === 'any') return false;
  return shape.kind !== 'object' || propertiesOf(shape, schema).length > 0;
};

/** The plainest payload the schema takes, to start from: `{}` when nothing says what's in it. */
export const blankPayload = (schema: unknown): unknown =>
  schema === undefined ? {} : (blankOf(shapeOf(schema, schema), schema) ?? {});

export const payloadState = (value: unknown, schema: unknown): PayloadState => ({
  as: drawable(schema) ? 'form' : 'json',
  form: formOf({ [ROOT]: value }),
  before: { [ROOT]: value },
  typed: null,
});

export function payloadAfter(state: PayloadState, message: PayloadMessage): PayloadState {
  switch (message._tag) {
    // Its JSON is written again from the form, and the form from what the JSON last read as.
    case 'PickedPayloadView':
      return { ...state, as: message.as, typed: null, form: formOf(state.form.value) };
    case 'EditedPayload':
      return { ...state, form: formAfter(state.form, message.message) };
    case 'TypedPayload': {
      const read = readJson(message.text);
      return read.problem === undefined
        ? {
            ...state,
            typed: { text: message.text, problem: null },
            form: formOf({ [ROOT]: read.value }),
          }
        : { ...state, typed: { text: message.text, problem: read.problem } };
    }
    default:
      return absurd<never>(message);
  }
}

/** A schema's reader is built once: every key typed checks by it. */
const checks = new WeakMap<object, { readonly check: Check | undefined }>();
const checkFor = (schema: unknown): Check | undefined => {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const known = checks.get(schema);
  if (known !== undefined) return known.check;
  const check = checkOf(schema);
  checks.set(schema, { check });
  return check;
};

export interface ReadPayload {
  readonly value: unknown;
  /** In UTF-8, as it's sent. */
  readonly bytes: number;
  readonly problems: ReadonlyArray<Problem>;
  /** What's in it that the schema doesn't name: it can be sent, and is marked. */
  readonly unnamed: ReadonlyArray<Path>;
  /** Why it can't be sent, in a few words; none when it can. */
  readonly refused: string | undefined;
}

/** Its fields in the order the schema declares them, whichever was filled in first. */
const inOrder = (value: unknown, schema: unknown): unknown => {
  if (schema === undefined || !isRecord(value)) return value;
  const shape = shapeOf(schema, schema);
  const one =
    shape.kind === 'union' ? alternativesOf(shape, schema).find((a) => suits(a, schema, value)) : shape;
  if (one === undefined) return value;
  const declared = propertiesOf(one, schema).flatMap(({ name }) =>
    name in value ? [[name, value[name]] as const] : [],
  );
  return { ...Object.fromEntries(declared), ...value };
};

/** What a payload has that its schema doesn't name. */
const unnamedPayload = (value: unknown, schema: unknown): ReadonlyArray<Path> =>
  drawable(schema) ? unnamedIn(shapeOf(schema, schema), schema, value) : [];

/** What a review says beside a payload's field its schema doesn't name (`payloadLines`). */
export const unnamedMark = (value: unknown, schema: unknown) => {
  const unnamed = unnamedPayload(value, schema);
  return (field: string) => unnamedWords(field, unnamed, schemaName(schema));
};

/** The payload as it stands, and why it can't be sent. */
export function readPayload(
  state: PayloadState,
  schema: unknown,
  max: number = JOB_PAYLOAD_MAX_BYTES,
): ReadPayload {
  const value = inOrder(state.form.value[ROOT], schema);
  const problems = checkFor(schema)?.(value) ?? [];
  const bytes = new TextEncoder().encode(JSON.stringify(value) ?? '').length;
  const name = schemaName(schema);
  const refused =
    state.typed?.problem !== null && state.typed !== null
      ? 'It isn’t valid JSON'
      : Object.keys(state.form.bad).length > 0
        ? 'Some fields don’t read as values yet'
        : problems.length > 0
          ? problems.every((problem) => problem.missing)
            ? `Needs ${inSentence(problems.map(({ path }) => path.join('.') || 'a payload'))}`
            : `It doesn’t match ${name ?? 'the schema'}`
          : bytes > max
            ? `It’s ${fmtBytes(bytes)}, and at most ${fmtBytes(max)} can be sent`
            : undefined;
  return { value, bytes, problems, unnamed: unnamedPayload(value, schema), refused };
}

/** The app's own name for a payload's schema, when it gave one. */
export const schemaName = (schema: unknown): string | undefined =>
  schema === undefined ? undefined : shapeOf(schema, schema).name;

const problemWords = (problem: Problem): string =>
  problem.missing ? 'required' : `${problem.message.charAt(0).toLowerCase()}${problem.message.slice(1)}`;

/** The payload's editor under its heading, with a switch between the form and JSON where there's a form. */
export const PayloadEditor = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    /** What sending it does, behind a mark beside the title. */
    readonly help?: string | undefined;
    readonly state: PayloadState;
    readonly read: ReadPayload;
    readonly schema: unknown;
    /** Nothing's been written yet: what's still to fill in isn't marked as wrong. */
    readonly untouched?: boolean | undefined;
    readonly on: (message: PayloadMessage) => M;
  },
): View.Content<M> => {
  const { state, schema, on } = options;
  const read = options.untouched ? { ...options.read, problems: [] } : options.read;
  return h.section
    .class('payload')
    .attr('aria-label', options.title)
    .children(
      h.div.class('payload-head').children(
        h.h3.class('t-heading-xs').children(options.title),
        options.help === undefined
          ? null
          : HelpTip(h, { key: 'help', props: { label: 'About what’s sent', text: options.help } }),
        drawable(schema)
          ? Segments(h, {
              label: 'Edit as',
              value: state.as,
              choices: [
                { value: 'form', label: 'Form' },
                { value: 'json', label: 'JSON' },
              ],
              onPick: (as) => on(PayloadMessage.PickedPayloadView({ as })),
            })
          : null,
      ),
      state.as === 'form' ? form(h, { ...options, read }) : json(h, { ...options, read }),
      read.refused === undefined
        ? schema === undefined
          ? null
          : h.p
              .key('fits')
              .class('payload-fits')
              .children(`Matches ${schemaName(schema) ?? 'the schema'}`)
        : // Untouched, no field says what it's missing yet: this is why it can't be sent.
          options.untouched
          ? h.p.key('needs').class('payload-fits').children(`${read.refused}.`)
          : null,
    );
};

type EditorOptions<M> = Parameters<typeof PayloadEditor<M>>[1];

const form = <M>(h: Html.H<M>, options: EditorOptions<M>): View.Content<M> => {
  const { state, read, schema } = options;
  const shape = shapeOf(schema, schema);
  const value = state.form.value[ROOT];
  const fields = {
    root: schema,
    schemaName: schemaName(schema),
    state: state.form,
    before: state.before,
    problems: read.problems.map((p) => ({ ...p, path: [ROOT, ...p.path] })),
    on: (message: FormMessage) => options.on(PayloadMessage.EditedPayload({ message })),
  };
  // An object's own fields are the form's; anything else is one field.
  const properties = shape.kind === 'object' ? propertiesOf(shape, schema) : [];
  const known = new Set(properties.map((p) => p.name));
  const whole =
    properties.length === 0 ||
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !known.has(k));
  return h.div
    .key('form')
    .class('sf-form')
    .children(
      whole
        ? formField(h, fields, { path: [ROOT], name: 'payload', shape, required: true })
        : properties.map((p) =>
            formField(h, fields, {
              path: [ROOT, p.name],
              name: p.name,
              shape: p.shape,
              required: p.required,
            }),
          ),
    );
};

const json = <M>(h: Html.H<M>, options: EditorOptions<M>): View.Content<M> => {
  const { state, read } = options;
  const text = state.typed?.text ?? JSON.stringify(read.value, null, 2) ?? '';
  const problem = state.typed?.problem ?? null;
  return h.div
    .key('json')
    .class('grid gap-2')
    .children(
      h.textarea
        .id(h.id('payload-json'))
        .class('ctl mono payload-json')
        .attrs({
          'aria-label': `${options.title} as JSON`,
          spellcheck: 'false',
          autocomplete: 'off',
          autocapitalize: 'off',
          rows: String(Math.min(24, Math.max(6, text.split('\n').length + 1))),
          'aria-invalid': problem === null && read.problems.length === 0 ? undefined : 'true',
          'aria-describedby': h.id('payload-problems'),
        })
        .value(text)
        .on('input', ({ value }) => options.on(PayloadMessage.TypedPayload({ text: value }))),
      h.div
        .id(h.id('payload-problems'))
        .class('grid gap-1')
        .children(
          problem !== null
            ? h.p
                .key('json')
                .class('field-error')
                .children(Icon(h, 'circle-exclamation-point', 's'), problem)
            : read.problems.slice(0, 20).map((p, i) =>
                h.p
                  .key(String(i))
                  .class('field-error')
                  .children(
                    Icon(h, 'circle-exclamation-point', 's'),
                    h.span.children(
                      h.span.class('mono').children(p.path.length === 0 ? 'payload' : p.path.join('.')),
                      `: ${problemWords(p)}`,
                    ),
                  ),
              ),
          problem === null ? UnnamedNotes(h, read.unnamed, schemaName(options.schema)) : null,
        ),
    );
};
