/**
 * A JSON Schema as a form and a table read it: what kind of value goes in a place, what it's called,
 * how a value there is written as text and read back, and why one doesn't fit. A collection's
 * documents and a queue's messages come with one (draft 2020-12, from the app's Effect schema).
 *
 *   shapeOf({ anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }] }, root)
 *   // { kind: 'url', label: 'url', nullable: true, … }
 */
import { resolveRef } from '@ericminassian/platform-core';
import {
  absurd,
  Exit,
  JsonSchema,
  Option,
  Predicate,
  Result,
  Schema,
  SchemaIssue,
  SchemaRepresentation,
} from 'effect';

type Json = Readonly<Record<string, unknown>>;

/** A choice an enum offers. */
export type Choice = string | number | boolean;

/**
 * What a place takes, which decides how it's edited. `epoch` is a time as epoch seconds (a TTL);
 * `any` is JSON of any form, and `union` one of `alternatives`.
 */
export type ShapeKind =
  | 'string'
  | 'url'
  | 'number'
  | 'epoch'
  | 'boolean'
  | 'enum'
  | 'datetime'
  | 'list'
  | 'object'
  | 'union'
  | 'any';

export interface Shape {
  readonly kind: ShapeKind;
  /** Its type in a few letters, as the app's code would: `string[]`, `Prefs`, `string | number`. */
  readonly label: string;
  /** The app's name for it, when its schema has one. */
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  /** `null` fits too. */
  readonly nullable: boolean;
  /** The resolved schema, without `null`. */
  readonly schema: Json;
  readonly choices?: ReadonlyArray<Choice> | undefined;
  readonly integer?: boolean | undefined;
}

/** Its type in the words people use: a TTL's seconds are a `datetime`. */
export const typeWords = (shape: Shape): string => (shape.kind === 'epoch' ? 'datetime' : shape.label);

export const isRecord = (u: unknown): u is Json => Predicate.isObject(u);

const isNull = (node: unknown): boolean =>
  isRecord(node) && (node['type'] === 'null' || node['const'] === null);

/** A schema with its checks (`allOf: [{ minLength: 1 }]`) beside its type, as they read together. */
const flattened = (schema: Json): Json => {
  const { allOf, ...rest } = schema;
  return Array.isArray(allOf)
    ? // Its own words win over a check's, and an earlier check's over a later one's.
      Object.fromEntries(
        [...allOf.filter(isRecord).map(flattened).toReversed(), rest].flatMap((part) => Object.entries(part)),
      )
    : schema;
};

const choicesOf = (schema: Json): ReadonlyArray<Choice> | undefined => {
  const values = 'const' in schema ? [schema['const']] : schema['enum'];
  return Array.isArray(values)
    ? values.filter((v): v is Choice => ['string', 'number', 'boolean'].includes(typeof v))
    : undefined;
};

const text = (u: unknown): string | undefined => (Predicate.isString(u) && u !== '' ? u : undefined);

/** What `node` takes, its `$ref` followed in `root`. */
export function shapeOf(node: unknown, root: unknown): Shape {
  const written = isRecord(node) ? node : {};
  const resolved = resolveRef(node, root);
  const schema = flattened(resolved.schema);
  const alternatives = schema['anyOf'] ?? schema['oneOf'];
  const description = text(written['description']) ?? text(schema['description']);
  const said = {
    ...(resolved.name === undefined ? {} : { name: resolved.name }),
    ...(description === undefined ? {} : { description }),
  };
  if (Array.isArray(alternatives)) {
    const some = alternatives.filter((a) => !isNull(a));
    const nullable = some.length < alternatives.length;
    if (some.length === 1) {
      const only = shapeOf(some[0], root);
      return { ...only, ...said, name: said.name ?? only.name, nullable: nullable || only.nullable };
    }
    const each = some.map((a) => shapeOf(a, root));
    // Literals one by one are a choice, as an enum is.
    if (each.length > 0 && each.every((s) => s.kind === 'enum')) {
      const choices = each.flatMap((s) => s.choices ?? []);
      return { kind: 'enum', label: 'enum', ...said, nullable, schema: { enum: choices }, choices };
    }
    return {
      kind: 'union',
      label: said.name ?? [...new Set(each.map((s) => s.label))].join(' | '),
      ...said,
      nullable: nullable || each.some((s) => s.nullable),
      schema: { ...schema, anyOf: some, oneOf: undefined },
    };
  }
  const base = { ...said, nullable: false, schema };
  const choices = choicesOf(schema);
  if (choices !== undefined && choices.length > 0) return { kind: 'enum', label: 'enum', ...base, choices };
  const types = Array.isArray(schema['type']) ? schema['type'] : [schema['type']];
  const nullable = types.includes('null');
  const type = types.filter((t) => t !== 'null');
  if (type.length !== 1) {
    return type.length === 0 || type[0] === undefined
      ? { kind: 'any', label: said.name ?? 'any', ...base, nullable: true }
      : { kind: 'any', label: said.name ?? type.join(' | '), ...base, nullable };
  }
  switch (type[0]) {
    case 'string': {
      const format = schema['format'];
      const kind =
        format === 'uri' || format === 'uri-reference'
          ? 'url'
          : format === 'date-time'
            ? 'datetime'
            : 'string';
      return { kind, label: kind, ...base, nullable };
    }
    case 'number':
    case 'integer':
      return {
        kind: 'number',
        label: 'number',
        ...base,
        nullable,
        ...(type[0] === 'integer' ? { integer: true } : {}),
      };
    case 'boolean':
      return { kind: 'boolean', label: 'boolean', ...base, nullable };
    case 'array': {
      const items =
        'items' in schema && schema['items'] !== false ? shapeOf(schema['items'], root).label : undefined;
      return {
        kind: Array.isArray(schema['prefixItems']) ? 'any' : 'list',
        label:
          said.name ?? (items === undefined ? 'list' : items.includes(' ') ? `(${items})[]` : `${items}[]`),
        ...base,
        nullable,
      };
    }
    case 'object':
      return { kind: 'object', label: said.name ?? 'object', ...base, nullable };
    default:
      return { kind: 'any', label: said.name ?? 'any', ...base, nullable: true };
  }
}

/** One of an object's own places: a declared property, or an entry of a record. */
export interface Property {
  readonly name: string;
  readonly shape: Shape;
  readonly required: boolean;
  /** Its schema names it. An entry of a record, or a value the schema says nothing of, isn't. */
  readonly declared: boolean;
}

/** What an object's schema names, in its order. */
export function propertiesOf(shape: Shape, root: unknown): ReadonlyArray<Property> {
  const properties = shape.schema['properties'];
  const required = shape.schema['required'];
  return isRecord(properties)
    ? Object.entries(properties).map(([name, node]) => ({
        name,
        shape: shapeOf(node, root),
        required: Array.isArray(required) && required.includes(name),
        declared: true,
      }))
    : [];
}

/**
 * What a name the schema doesn't list takes: a record's value, or undefined when it has no others.
 * `additionalProperties: true` beside named ones is how an app's struct says it lets others through
 * unread, not that it's a place for them.
 */
export function restOf(shape: Shape, root: unknown): Shape | undefined {
  const { additionalProperties: rest, patternProperties: patterns, properties } = shape.schema;
  if (isRecord(rest)) return shapeOf(rest, root);
  const first = isRecord(patterns) ? Object.values(patterns)[0] : undefined;
  if (first !== undefined) return shapeOf(first, root);
  return rest === false || isRecord(properties) ? undefined : shapeOf({}, root);
}

/** What a list holds. */
export const itemOf = (shape: Shape, root: unknown): Shape => shapeOf(shape.schema['items'] ?? {}, root);

/** What a union is one of. */
export const alternativesOf = (shape: Shape, root: unknown): ReadonlyArray<Shape> => {
  const some = shape.schema['anyOf'];
  return Array.isArray(some) ? some.map((a) => shapeOf(a, root)) : [];
};

/** What tells an alternative from its siblings, for a union's picker: its name, or its fixed fields. */
export function alternativeLabel(shape: Shape, root: unknown): string {
  if (shape.name !== undefined) return shape.name;
  if (shape.kind === 'object') {
    const fixed = propertiesOf(shape, root).filter((p) => p.shape.choices?.length === 1);
    if (fixed.length > 0) return fixed.map((p) => String(p.shape.choices![0])).join(' ');
  }
  return shape.kind === 'enum' && shape.choices?.length === 1 ? String(shape.choices[0]) : shape.label;
}

/** Where `value` could go by its form alone, which is what picks a union's alternative. */
export function suits(shape: Shape, root: unknown, value: unknown): boolean {
  if (value === null) return shape.nullable;
  switch (shape.kind) {
    case 'any':
      return true;
    case 'enum':
      return shape.choices?.includes(value as Choice) === true;
    case 'number':
    case 'epoch':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'list':
      return Array.isArray(value);
    case 'union':
      return alternativesOf(shape, root).some((a) => suits(a, root, value));
    case 'object':
      // The fields that name an alternative (`kind: 'rss'`) decide; the rest may be half written.
      return (
        isRecord(value) &&
        propertiesOf(shape, root).every(
          (p) =>
            p.shape.kind !== 'enum' ||
            !p.required ||
            value[p.name] === undefined ||
            suits(p.shape, root, value[p.name]),
        )
      );
    case 'string':
    case 'url':
    case 'datetime':
      return typeof value === 'string';
    default:
      return absurd<never>(shape.kind);
  }
}

/**
 * Where `value` has what its schema doesn't name. That's no problem, since the app lets it through, but
 * nothing there reads it: more often a name mistyped than one meant.
 */
export function unnamedIn(shape: Shape, root: unknown, value: unknown, path: Path = []): ReadonlyArray<Path> {
  switch (shape.kind) {
    case 'list': {
      const item = itemOf(shape, root);
      return Array.isArray(value) ? value.flatMap((v, i) => unnamedIn(item, root, v, [...path, i])) : [];
    }
    case 'union': {
      // The alternative it's closest to, of those it could be.
      const each = alternativesOf(shape, root)
        .filter((a) => suits(a, root, value))
        .map((a) => unnamedIn(a, root, value, path));
      return each.toSorted((a, b) => a.length - b.length)[0] ?? [];
    }
    case 'object': {
      if (!isRecord(value)) return [];
      const named = new Map(propertiesOf(shape, root).map((p) => [p.name, p.shape]));
      const rest = restOf(shape, root);
      return Object.entries(value).flatMap(([name, v]) => {
        const of = named.get(name) ?? rest;
        return of === undefined ? [[...path, name]] : unnamedIn(of, root, v, [...path, name]);
      });
    }
    case 'any':
    case 'boolean':
    case 'datetime':
    case 'enum':
    case 'epoch':
    case 'number':
    case 'string':
    case 'url':
      return [];
    default:
      return absurd<never>(shape.kind);
  }
}

/** Said of what a schema doesn't name: `Not in Item`. */
export const notIn = (schemaName: string | undefined): string => `Not in ${schemaName ?? 'the schema'}`;

/** The same of a field, by itself or for something inside it: `Not in Item: prefs.colour`. */
export const unnamedWords = (
  field: string,
  unnamed: ReadonlyArray<Path>,
  schemaName: string | undefined,
): string | undefined => {
  const here = unnamed.filter((path) => path[0] === field);
  return here.length === 0
    ? undefined
    : here.some((path) => path.length === 1)
      ? notIn(schemaName)
      : `${notIn(schemaName)}: ${here.map((path) => path.join('.')).join(', ')}`;
};

/** A shape for a value no schema describes. */
export function shapeOfValue(value: unknown): Shape {
  const of = (kind: ShapeKind, label: string = kind): Shape => ({ kind, label, nullable: true, schema: {} });
  if (typeof value === 'string') return of(isMoment(value) ? 'datetime' : isUrl(value) ? 'url' : 'string');
  if (typeof value === 'number') return of('number');
  if (typeof value === 'boolean') return of('boolean');
  if (Array.isArray(value)) {
    const kinds = new Set(value.map((v) => typeof v));
    return kinds.size === 1 && !kinds.has('object')
      ? { ...of('list', `${[...kinds][0]}[]`), schema: { items: { type: [...kinds][0] } } }
      : of('list', 'list');
  }
  return of(value === null || value === undefined ? 'any' : 'object');
}

// ---------------------------------------------------------------------------
// Values as text
// ---------------------------------------------------------------------------

/** A moment as JSON holds one: `2026-11-28T16:17:00.000Z`. */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
export const isMoment = (value: string): boolean => MOMENT.test(value);
const isUrl = (value: string): boolean => /^https?:\/\/\S+$/.test(value) && URL.canParse(value);

/** A moment in UTC to the second, or as finely as it's kept: `2026-11-28 16:17:00`. */
export function momentText(ms: number): string {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return String(ms);
  return new Date(ms)
    .toISOString()
    .replace('T', ' ')
    .replace(/(\.000)?Z$/, '');
}

/** What was typed as a moment, in UTC unless it says otherwise; undefined when it isn't one. */
export function momentOf(typed: string): number | undefined {
  const parts =
    /^(\d{4}-\d{2}-\d{2})(?:[T ]+(\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|UTC|[+-]\d{2}:?\d{2})?$/i.exec(
      typed.trim(),
    );
  if (parts === null) return undefined;
  const zone = parts[3] === undefined || /^(z|utc)$/i.test(parts[3]) ? 'Z' : parts[3];
  const time = (parts[2] ?? '00:00').padStart(parts[2]?.indexOf(':') === 1 ? parts[2].length + 1 : 0, '0');
  const ms = Date.parse(`${parts[1]}T${time}${zone}`);
  // Feb 31 rolls over to Mar 3: a day that doesn't exist isn't one.
  return Number.isNaN(ms) ||
    Number.isNaN(Date.parse(`${parts[1]}T00:00Z`)) ||
    new Date(`${parts[1]}T00:00Z`).toISOString().slice(0, 10) !== parts[1]
    ? undefined
    : ms;
}

/** A value as its field shows it for editing. */
export function editText(shape: Shape, value: unknown): string {
  if (value === undefined || value === null) return '';
  if (shape.kind === 'epoch' && typeof value === 'number') return momentText(value * 1000);
  if (shape.kind === 'datetime' && typeof value === 'string' && isMoment(value))
    return momentText(Date.parse(value));
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2);
}

/** What typed text stands for in a place: a value, `undefined` for none, or why it's neither. */
export type Read = { readonly value: unknown; readonly problem?: undefined } | { readonly problem: string };

/** Reads `typed` back as the value `shape` takes. An empty field is null where that fits, else no value. */
export function readText(shape: Shape, typed: string, options: { readonly required: boolean }): Read {
  const trimmed = typed.trim();
  if (trimmed === '') {
    if (!options.required) return { value: undefined };
    if (shape.nullable) return { value: null };
    if (shape.kind === 'string') return { value: typed };
    return { problem: 'Required' };
  }
  switch (shape.kind) {
    case 'string':
      return { value: typed };
    case 'url':
      return URL.canParse(trimmed) ? { value: trimmed } : { problem: 'A URL, such as https://example.com' };
    case 'number': {
      if (!/^-?(\d[\d,]*)?(\.\d+)?(e[+-]?\d+)?$/i.test(trimmed) || !/\d/.test(trimmed))
        return { problem: 'Must be a number' };
      const number = Number(trimmed.replaceAll(',', ''));
      return !Number.isFinite(number)
        ? { problem: 'Must be a number' }
        : shape.integer === true && !Number.isInteger(number)
          ? { problem: 'Must be a whole number' }
          : { value: number };
    }
    case 'datetime':
    case 'epoch': {
      if (shape.kind === 'epoch' && /^\d{9,11}$/.test(trimmed)) return { value: Number(trimmed) };
      const ms = momentOf(trimmed);
      return ms === undefined
        ? { problem: 'A date and time, such as 2026-12-03 15:40:00' }
        : { value: shape.kind === 'epoch' ? Math.floor(ms / 1000) : new Date(ms).toISOString() };
    }
    case 'boolean':
      return trimmed === 'true' || trimmed === 'false'
        ? { value: trimmed === 'true' }
        : { problem: 'true or false' };
    case 'enum': {
      const choice = shape.choices?.find((c) => String(c) === trimmed);
      return choice === undefined
        ? { problem: `One of ${(shape.choices ?? []).map(String).join(', ')}` }
        : { value: choice };
    }
    case 'union':
    case 'list':
    case 'object':
    case 'any':
      return readJson(typed);
    default:
      return absurd<never>(shape.kind);
  }
}

/** JSON as typed, or where it stops being JSON. */
export function readJson(typed: string): Read {
  try {
    return { value: JSON.parse(typed) as unknown };
  } catch (e) {
    const at = /position (\d+)/.exec(e instanceof Error ? e.message : '');
    const line = at === null ? undefined : typed.slice(0, Number(at[1])).split('\n').length;
    return { problem: line === undefined ? 'Not JSON' : `Not JSON: line ${line}` };
  }
}

/**
 * The value a new place starts with: what a person would otherwise have to type, or undefined to ask for it.
 */
export function blankOf(shape: Shape, root: unknown, depth = 0): unknown {
  if (shape.nullable && shape.kind !== 'list') return null;
  switch (shape.kind) {
    case 'enum':
      return shape.choices?.[0];
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'list':
      return [];
    case 'object':
      // A schema that holds itself would never end.
      return depth > 4
        ? {}
        : Object.fromEntries(
            propertiesOf(shape, root)
              .filter((p) => p.required)
              .map((p) => [p.name, blankOf(p.shape, root, depth + 1)])
              .filter(([, value]) => value !== undefined),
          );
    case 'union': {
      const first = alternativesOf(shape, root)[0];
      return first === undefined ? undefined : blankOf(first, root, depth + 1);
    }
    case 'string':
    case 'url':
    case 'datetime':
    case 'epoch':
    case 'any':
      return undefined;
    default:
      return absurd<never>(shape.kind);
  }
}

// ---------------------------------------------------------------------------
// Whether a value fits
// ---------------------------------------------------------------------------

/** Where a value inside another is. */
export type Path = ReadonlyArray<string | number>;
export interface Problem {
  readonly path: Path;
  readonly message: string;
  /** Nothing is there, and something has to be. */
  readonly missing: boolean;
}
export type Check = (value: unknown) => ReadonlyArray<Problem>;

const MISSING = 'Required';

/** The reader's sentences that a form says its own way; the rest are said as they are. */
const WORDINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^Expected a (?:string with at least 1 code points|value with a length (?:of )?at least 1)$/,
    'Can’t be empty',
  ],
  [/^Expected a string with (.+) code points$/, '$1 characters'],
  [/^Expected a value with a length (?:of )?(.+)$/, '$1 items'],
  [/^Expected a value with (at .+)$/, '$1'],
  [/^Expected a value less than or equal to (.+)$/, 'at most $1'],
  [/^Expected a value greater than or equal to (.+)$/, 'at least $1'],
  [/^Expected a value greater than (.+)$/, 'more than $1'],
  [/^Expected a value (?:that is )?(a multiple of .+|less than .+|between .+)$/, '$1'],
  [/^Expected an integer$/, 'a whole number'],
  [/^Expected a string matching the RegExp (.+)$/, 'has to match $1'],
];
const worded = (message: string): string => {
  const wording = WORDINGS.find(([read]) => read.test(message));
  if (wording === undefined) return message;
  const said = message.replace(wording[0], wording[1]).replace(/\b1 (character|item)s$/, '1 $1');
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
};

/**
 * What checks a value against `schema`, by the reader the control plane checks a write with
 * (`payloads.ts`): what passes here isn't refused there, and what the schema doesn't name passes in
 * both (`unnamedIn`). None for a schema it can't read whole, whose values aren't checked there either.
 */
export function checkOf(schema: unknown): Check | undefined {
  if (!isRecord(schema)) return undefined;
  const read = Result.try(() =>
    SchemaRepresentation.fromJsonSchemaDocument(
      JsonSchema.fromSchemaDraft2020_12(schema as JsonSchema.JsonSchema),
      // The app's own patterns, from its own code.
      { patterns: 'apply' },
    ),
  );
  if (Result.isFailure(read)) return undefined;
  const decode = Schema.decodeUnknownExit(read.success as Schema.Codec<unknown>);
  const format = SchemaIssue.makeFormatterStandardSchemaV1({
    leafHook: (leaf) => (leaf._tag === 'MissingKey' ? MISSING : SchemaIssue.defaultLeafHook(leaf)),
  });
  return (value) => {
    const result = decode(value, { errors: 'all' });
    const issue = Exit.isFailure(result)
      ? Option.getOrUndefined(Exit.findErrorOption(result))?.issue
      : undefined;
    return issue === undefined
      ? []
      : format(issue).issues.map(({ message, path = [] }) => ({
          path: path.map((p) => (typeof p === 'object' ? p.key : p)) as Path,
          message: worded(message),
          missing: message === MISSING,
        }));
  };
}
