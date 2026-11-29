/**
 * The HTTP API reference's reading of `src/generated/openapi.json`, the
 * OpenAPI document `scripts/generate/api.ts` writes from the control plane's
 * `PlatformApi`: its groups and operations, every schema as a type tree to
 * render, the sign-in schemes, the errors they share, and a `curl` call per
 * operation. Pages under `src/pages/reference/api/` render what this returns.
 */
import { slug } from 'github-slugger';
import raw from '../../generated/openapi.json';
import { type Field, hasChildren, type TypeNode, type Variant } from './tree.ts';

/** The parts of JSON Schema (2020-12, as OpenAPI 3.1 uses it) that the document can hold. */
export interface JsonSchema {
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: JsonSchema;
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly allOf?: readonly JsonSchema[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly $ref?: string;
  readonly title?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly format?: string;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly contentMediaType?: string;
  readonly contentSchema?: JsonSchema;
}

type Requirement = Readonly<Record<string, readonly string[]>>;

interface RawParameter {
  readonly name: string;
  readonly in: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly schema?: JsonSchema;
}
interface RawContent {
  readonly [mediaType: string]: { readonly schema?: JsonSchema };
}
interface RawOperation {
  readonly operationId: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly parameters?: readonly RawParameter[];
  readonly requestBody?: {
    readonly required?: boolean;
    readonly description?: string;
    readonly content?: RawContent;
  };
  readonly responses?: Readonly<
    Record<string, { readonly description?: string; readonly content?: RawContent }>
  >;
  readonly security?: readonly Requirement[];
}
interface SecurityScheme {
  readonly type: string;
  readonly scheme?: string;
  readonly in?: string;
  readonly name?: string;
  readonly description?: string;
}
interface Document {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string; readonly description?: string };
  readonly servers?: readonly { readonly url: string }[];
  readonly tags?: readonly { readonly name: string; readonly description?: string }[];
  readonly paths: Readonly<
    Record<string, Readonly<Record<string, unknown>> & { parameters?: readonly RawParameter[] }>
  >;
  readonly components?: {
    readonly schemas?: Readonly<Record<string, JsonSchema>>;
    readonly securitySchemes?: Readonly<Record<string, SecurityScheme>>;
  };
  readonly security?: readonly Requirement[];
}

const doc = raw as unknown as Document;

// ---- Type trees ------------------------------------------------------------

/** Effect's `NumberFromString`: a number written as a string, as every query parameter is. */
const NUMERIC_STRING = String.raw`^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[Ee][+-]?\d+)?$`;

function deref(s: JsonSchema, seen: ReadonlySet<string>): { schema: JsonSchema; seen: ReadonlySet<string> } {
  let schema = s;
  let names = seen;
  while (schema.$ref) {
    const name = schema.$ref.replace(/^#\/components\/schemas\//, '');
    const target = doc.components?.schemas?.[name];
    if (!target || names.has(name)) break;
    names = new Set([...names, name]);
    schema = target;
  }
  if (schema.allOf?.length) {
    // Merge the parts into one object: Effect writes `allOf` for an object that also takes any other field.
    const parts = [schema, ...schema.allOf.map((p) => deref(p, names).schema)];
    const { allOf: _, ...own } = schema;
    schema = {
      ...own,
      properties: Object.fromEntries(parts.flatMap((p) => Object.entries(p.properties ?? {}))),
      required: parts.flatMap((p) => p.required ?? []),
      additionalProperties: parts
        .map((p) => p.additionalProperties)
        .find((a) => a !== undefined && a !== false),
    };
  }
  return { schema, seen: names };
}

const isEmptySchema = (s: JsonSchema) => Object.keys(s).length === 0;
const literal = (v: unknown) => JSON.stringify(v);
const paren = (label: string) => (label.includes(' | ') ? `(${label})` : label);

function literalOf(s: JsonSchema): string | undefined {
  if ('const' in s) return literal(s.const);
  if (s.enum?.length === 1) return literal(s.enum[0]);
  return undefined;
}

function notesOf(s: JsonSchema): string[] {
  const notes: string[] = [];
  const range = (min: number | undefined, max: number | undefined, unit = '') => {
    if (min !== undefined && max !== undefined) notes.push(`${min}–${max}${unit}`);
    else if (min !== undefined) notes.push(`≥ ${min}${unit}`);
    else if (max !== undefined) notes.push(`≤ ${max}${unit}`);
  };
  range(s.minimum, s.maximum);
  if (s.exclusiveMinimum !== undefined) notes.push(`> ${s.exclusiveMinimum}`);
  if (s.exclusiveMaximum !== undefined) notes.push(`< ${s.exclusiveMaximum}`);
  if (s.minLength === 1 && s.maxLength === undefined) notes.push('non-empty');
  else range(s.minLength, s.maxLength, ' chars');
  if (s.minItems !== undefined || s.maxItems !== undefined) {
    if (s.minItems === 1 && s.maxItems === undefined) notes.push('non-empty');
    else range(s.minItems, s.maxItems, ' items');
  }
  if (s.pattern && s.pattern !== NUMERIC_STRING) notes.push(`matches ${s.pattern}`);
  if (s.format) notes.push(s.format);
  if (s.default !== undefined) notes.push(`default ${literal(s.default)}`);
  return notes;
}

interface Context {
  readonly seen: ReadonlySet<string>;
  /** A query or path parameter, which is always a string on the wire. */
  readonly param: boolean;
}

function value(label: string, s: JsonSchema, extra: readonly string[] = []): TypeNode {
  return {
    label,
    notes: [...extra, ...notesOf(s)],
    ...(s.description ? { description: s.description } : {}),
  };
}

function isNull(s: JsonSchema): boolean {
  return (
    s.type === 'null' || (s.enum?.length === 1 && s.enum[0] === null) || ('const' in s && s.const === null)
  );
}

const nullable = (n: TypeNode): TypeNode => ({ ...n, label: `${n.label} | null` });

function fieldsOf(s: JsonSchema, ctx: Context): Field[] {
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties ?? {}).map(([name, p]) => ({
    name,
    required: required.has(name),
    type: typeOf(p, ctx),
  }));
}

function restOf(s: JsonSchema, ctx: Context): string | undefined {
  const ap = s.additionalProperties;
  if (ap === undefined || ap === false) return undefined;
  return ap === true || isEmptySchema(ap) ? 'any' : typeOf(ap, ctx).label;
}

function objectOf(s: JsonSchema, ctx: Context): TypeNode {
  const fields = fieldsOf(s, ctx);
  const ap = s.additionalProperties;
  if (!fields.length) {
    if (ap && ap !== true && !isEmptySchema(ap)) {
      const v = typeOf(ap, ctx);
      const inner = hasChildren(v) ? { fields: v.fields, variants: v.variants, by: v.by, rest: v.rest } : {};
      return {
        ...value(`Record<string, ${v.label}>`, s),
        ...inner,
        ...(hasChildren(v) ? { of: 'value' as const } : {}),
      };
    }
    return value(ap === undefined || ap === false ? 'object' : 'Record<string, any>', s);
  }
  const rest = restOf(s, ctx);
  return { ...value('object', s), fields, ...(rest ? { rest } : {}) };
}

function arrayOf(s: JsonSchema, ctx: Context): TypeNode {
  const item: TypeNode = s.items ? typeOf(s.items, ctx) : { label: 'any', notes: [] };
  const own = notesOf(s);
  const notes = [...own, ...item.notes.map((n) => `each ${n}`)];
  const label = `${paren(item.label)}[]`;
  if (!hasChildren(item)) return { label, notes, ...(s.description ? { description: s.description } : {}) };
  const { fields, variants, by, rest } = item;
  return {
    label,
    notes,
    ...(s.description ? { description: s.description } : {}),
    ...(fields ? { fields } : {}),
    ...(variants ? { variants } : {}),
    ...(by ? { by } : {}),
    ...(rest ? { rest } : {}),
    of: 'item',
  };
}

/** A union of objects: the fields they share once, then what each variant adds, named by its tag when it has one. */
function objectUnion(members: readonly JsonSchema[], ctx: Context): TypeNode {
  const objects = members.map((m) => ({
    schema: m,
    props: m.properties ?? {},
    required: new Set(m.required ?? []),
  }));
  const first = objects[0]!;
  const tagged = Object.keys(first.props).filter((name) =>
    objects.every((o) => o.props[name] && o.required.has(name) && literalOf(o.props[name]) !== undefined),
  );
  const by = tagged.find(
    (name) => new Set(objects.map((o) => literalOf(o.props[name]!))).size === objects.length,
  );
  const shared = new Set(
    Object.keys(first.props).filter(
      (name) =>
        name !== by &&
        objects.every(
          (o) =>
            o.props[name] &&
            JSON.stringify(o.props[name]) === JSON.stringify(first.props[name]) &&
            o.required.has(name) === first.required.has(name),
        ),
    ),
  );
  const fields: Field[] = Object.keys(first.props).flatMap((name): Field[] => {
    if (name === by) {
      const values = [...new Set(objects.map((o) => literalOf(o.props[name]!)!))];
      return [{ name, required: true, type: { label: values.join(' | '), notes: [] } }];
    }
    return shared.has(name)
      ? [{ name, required: first.required.has(name), type: typeOf(first.props[name]!, ctx) }]
      : [];
  });
  const variants = objects.map((o): Variant => {
    const own = fieldsOf(o.schema, ctx).filter((f) => f.name !== by && !shared.has(f.name));
    const rest = restOf(o.schema, ctx);
    return {
      label: by ? `${by}: ${literalOf(o.props[by]!)}` : 'object',
      fields: own,
      ...(rest ? { rest } : {}),
    };
  });
  return { label: 'object', notes: [], fields, variants, ...(by ? { by } : {}) };
}

function unionOf(s: JsonSchema, members: readonly JsonSchema[], ctx: Context): TypeNode {
  // Nested unions are one union; a member that is only `null` makes the rest nullable.
  const flat = members.flatMap(function flatten(m): JsonSchema[] {
    const r = deref(m, ctx.seen).schema;
    const inner = r.anyOf ?? r.oneOf;
    return inner ? inner.flatMap(flatten) : [r];
  });
  const others = flat.filter((m) => !isNull(m));
  const withNull = others.length < flat.length;
  const unique = others.filter(
    (m, i) => others.findIndex((o) => JSON.stringify(o) === JSON.stringify(m)) === i,
  );
  let node: TypeNode;
  if (!unique.length) node = value('null', s);
  else if (unique.length === 1) node = typeOf(unique[0]!, ctx);
  else if (unique.every((m) => m.type === 'object' && m.properties && Object.keys(m.properties).length)) {
    node = objectUnion(unique, ctx);
  } else {
    const nodes = unique.map((m) => typeOf(m, ctx));
    const labels = [...new Set(nodes.map((n) => paren(n.label)))];
    const variants = nodes
      .filter(hasChildren)
      .map((n): Variant => ({ label: n.label, fields: n.fields ?? [], ...(n.rest ? { rest: n.rest } : {}) }));
    node = { label: labels.join(' | '), notes: [], ...(variants.length ? { variants } : {}) };
  }
  if (s.description && !node.description) node = { ...node, description: s.description };
  return withNull && unique.length ? nullable(node) : node;
}

function typeOf(input: JsonSchema, ctx: Context): TypeNode {
  const { schema: s, seen } = deref(input, ctx.seen);
  const inner: Context = { ...ctx, seen };
  if (s.$ref) return value(s.$ref.split('/').at(-1) ?? 'object', s);
  if (s.contentSchema) {
    const content = typeOf(s.contentSchema, inner);
    return {
      ...content,
      notes: [
        `${s.contentMediaType === 'application/json' ? 'JSON' : s.contentMediaType}-encoded`,
        ...content.notes,
      ],
    };
  }
  const members = s.anyOf ?? s.oneOf;
  if (members) return unionOf(s, members, inner);
  if ('const' in s) return value(literal(s.const), s);
  if (s.enum) return value([...new Set(s.enum.map(literal))].join(' | '), s);
  if (typeof s.type === 'object')
    return unionOf(
      s,
      s.type.map((type) => ({ ...s, type })),
      inner,
    );
  switch (s.type) {
    case 'object':
      return objectOf(s, inner);
    case 'array':
      return arrayOf(s, inner);
    case 'string':
      return s.pattern === NUMERIC_STRING
        ? value('number', s, ctx.param ? [] : ['as a string'])
        : value('string', s);
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return value(s.type, s);
    case undefined:
      return s.properties || s.additionalProperties !== undefined ? objectOf(s, inner) : value('any', s);
    default:
      return value(s.type, s);
  }
}

/** The type tree of a body, a response or a JSON parameter. */
export const typeTree = (schema: JsonSchema, param = false): TypeNode =>
  typeOf(schema, { seen: new Set(), param });

/** A short inline type, for a small object such as the error body: `{ error: { code: string, message: string } }`. */
export function inlineType(schema: JsonSchema): string {
  const show = (n: TypeNode): string => {
    if (!n.fields?.length || n.variants?.length) return n.label;
    const body = n.fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${show(f.type)}`).join(', ');
    return n.of === 'item' ? `{ ${body} }[]` : `{ ${body} }`;
  };
  return show(typeTree(schema));
}

// ---- Operations ------------------------------------------------------------

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'] as const;

export interface Parameter {
  readonly name: string;
  readonly in: string;
  readonly required: boolean;
  readonly description: string;
  readonly type: TypeNode;
  readonly schema: JsonSchema;
}

export interface Body {
  readonly mediaType: string;
  readonly schema: JsonSchema | undefined;
}

export interface Outcome extends Body {
  readonly status: string;
  /** The response's description: `Success`, or an error's class (`NotFound`). */
  readonly description: string;
}

export interface Operation {
  readonly id: string;
  /** github-slugger's slug of the id, as `operationUrl` in `scripts/generate/api.ts` links it. */
  readonly slug: string;
  readonly href: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly description: string;
  readonly tag: string;
  /** The ways to sign in, any one of which will do; each way is one or more schemes together. Empty: none needed. */
  readonly security: readonly (readonly string[])[];
  readonly parameters: readonly Parameter[];
  readonly body: (Body & { readonly required: boolean }) | undefined;
  /** What it answers when it works (statuses below 400). */
  readonly responses: readonly Outcome[];
  /** What it answers when it fails (400 and up). */
  readonly errors: readonly Outcome[];
}

const firstContent = (content: RawContent | undefined): Body | undefined => {
  const [mediaType, media] = Object.entries(content ?? {})[0] ?? [];
  return mediaType ? { mediaType, schema: media?.schema } : undefined;
};

function readOperation(
  path: string,
  method: string,
  op: RawOperation,
  shared: readonly RawParameter[],
): Operation {
  const own = op.parameters ?? [];
  const params = [...shared.filter((p) => !own.some((o) => o.name === p.name && o.in === p.in)), ...own];
  const security = (op.security ?? doc.security ?? [])
    .map((req) => Object.keys(req))
    .filter((schemes) => schemes.length > 0);
  // `security: [{}]` (an empty requirement) means signing in is optional, which is the same as none here.
  const optional = (op.security ?? doc.security ?? []).some((req) => Object.keys(req).length === 0);
  const responses = Object.entries(op.responses ?? {}).map(([status, r]) => ({
    status,
    description: r.description ?? '',
    ...(firstContent(r.content) ?? { mediaType: '', schema: undefined }),
  }));
  const body = op.requestBody && firstContent(op.requestBody.content);
  return {
    id: op.operationId,
    slug: slug(op.operationId),
    href: `/reference/api/operations/${slug(op.operationId)}/`,
    method: method.toUpperCase(),
    path,
    summary: op.summary?.trim() || `${method.toUpperCase()} ${path}`,
    description: op.description?.trim() ?? '',
    tag: op.tags?.[0] ?? '',
    security: optional ? [] : security,
    parameters: params.map((p) => ({
      name: p.name,
      in: p.in,
      required: p.in === 'path' || Boolean(p.required),
      description: p.description ?? '',
      type: typeTree(p.schema ?? {}, true),
      schema: p.schema ?? {},
    })),
    body: body ? { ...body, required: Boolean(op.requestBody?.required) } : undefined,
    responses: responses.filter((r) => !/^[45]/.test(r.status)),
    errors: responses.filter((r) => /^[45]/.test(r.status)),
  };
}

export const operations: readonly Operation[] = Object.entries(doc.paths).flatMap(([path, item]) =>
  METHODS.flatMap((m) => {
    const op = item[m] as RawOperation | undefined;
    return op ? [readOperation(path, m, op, item.parameters ?? [])] : [];
  }),
);

export interface Group {
  readonly name: string;
  /** The name as a title: `deployments` → `Deployments`. */
  readonly title: string;
  readonly description: string;
  readonly href: string;
  readonly operations: readonly Operation[];
}

export const groupTitle = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
export const groupHref = (name: string) => `/reference/api/${name.toLowerCase()}/`;

/** The document's tags in its order, each with its operations; a tag only operations name comes last. */
export const groups: readonly Group[] = [
  ...(doc.tags ?? []),
  ...[...new Set(operations.map((o) => o.tag))]
    .filter((name) => !(doc.tags ?? []).some((t) => t.name === name))
    .map((name) => ({ name, description: '' })),
].map((t) => ({
  name: t.name,
  title: groupTitle(t.name),
  description: t.description ?? '',
  href: groupHref(t.name),
  operations: operations.filter((o) => o.tag === t.name),
}));

export const groupOf = (op: Operation): Group | undefined => groups.find((g) => g.name === op.tag);

// ---- The document as a whole -----------------------------------------------

export const info = doc.info;
export const openapiVersion = doc.openapi;
export const baseUrl = doc.servers?.[0]?.url ?? '';

/** Sign-in schemes' names as the pages say them; any other scheme is named from its key. */
const SCHEME_LABELS: Readonly<Record<string, string>> = {
  platformToken: 'Platform token',
  githubOidc: 'GitHub OIDC token',
  consoleSession: 'Console session',
};

export interface Scheme {
  readonly key: string;
  readonly label: string;
  /** How a request carries it: `Authorization: Bearer <token>`, or the cookie it is in. */
  readonly sentAs: string;
  readonly description: string;
  readonly bearer: boolean;
}

export const schemes: readonly Scheme[] = Object.entries(doc.components?.securitySchemes ?? {}).map(
  ([key, s]) => {
    const bearer = s.type === 'http' && s.scheme?.toLowerCase() === 'bearer';
    const sentAs = bearer
      ? 'Authorization: Bearer <token>'
      : s.type === 'http'
        ? `Authorization: ${s.scheme ?? ''}`
        : s.type === 'apiKey'
          ? s.in === 'header'
            ? `${s.name}: <key>`
            : s.in === 'query'
              ? `?${s.name}=<key>`
              : `Cookie: ${s.name}=…`
          : s.type;
    const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    return {
      key,
      label: SCHEME_LABELS[key] ?? words.charAt(0).toUpperCase() + words.slice(1),
      sentAs,
      description: s.description ?? '',
      bearer,
    };
  },
);

export const schemeLabel = (key: string) => schemes.find((s) => s.key === key)?.label ?? key;

/** `deployments.create` → its operation, for the pages that point at a particular one. */
export const operationById = (id: string) => operations.find((o) => o.id === id);

const REASONS: Readonly<Record<string, string>> = {
  '200': 'OK',
  '201': 'Created',
  '202': 'Accepted',
  '204': 'No Content',
  '301': 'Moved Permanently',
  '302': 'Found',
  '304': 'Not Modified',
  '400': 'Bad Request',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Not Found',
  '409': 'Conflict',
  '422': 'Unprocessable Content',
  '429': 'Too Many Requests',
  '500': 'Internal Server Error',
};
/** The status's standard reason phrase: `201` → `Created`. */
export const reason = (status: string) => REASONS[status] ?? '';

export interface ErrorStatus {
  readonly status: string;
  /** The error's class, from the response's description: `NotFound` → `Not found`. */
  readonly name: string;
  readonly schema: JsonSchema | undefined;
  /** The codes the document names for the status, each with the operation whose description names it (if only one does). */
  readonly codes: readonly { readonly code: string; readonly operation: Operation | undefined }[];
}

const sentence = (name: string) => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** `400 \`bad_request\`` in a description: a status and the code it comes with. */
const CODE_MENTION = /\b([45]\d\d) `([a-z][a-z0-9_]*)`/g;

function namedCodes(): Map<string, Map<string, Set<Operation | undefined>>> {
  const out = new Map<string, Map<string, Set<Operation | undefined>>>();
  const add = (text: string, op: Operation | undefined) => {
    for (const [, status, code] of text.matchAll(CODE_MENTION)) {
      const byCode = out.get(status!) ?? new Map<string, Set<Operation | undefined>>();
      out.set(status!, byCode);
      byCode.set(code!, (byCode.get(code!) ?? new Set()).add(op));
    }
  };
  add(doc.info.description ?? '', undefined);
  for (const t of doc.tags ?? []) add(t.description ?? '', undefined);
  for (const op of operations) add(op.description, op);
  return out;
}

/** Every error status any operation answers, with its class and the codes the document names for it. */
export const errorStatuses: readonly ErrorStatus[] = (() => {
  const codes = namedCodes();
  const statuses = [...new Set(operations.flatMap((o) => o.errors.map((e) => e.status)))].toSorted();
  return statuses.map((status) => {
    const first = operations.flatMap((o) => o.errors).find((e) => e.status === status);
    const named = [...(codes.get(status) ?? new Map<string, Set<Operation | undefined>>())]
      .map(([code, ops]) => ({ code, operation: ops.size === 1 ? [...ops][0] : undefined }))
      .toSorted((a, b) => a.code.localeCompare(b.code));
    return {
      status,
      name: sentence(first?.description || reason(status)),
      schema: first?.schema,
      codes: named,
    };
  });
})();

/** The error body, when every error status answers the same one (it does: `{ error: { code, message } }`). */
export const sharedErrorBody: JsonSchema | undefined = (() => {
  const bodies = operations.flatMap((o) =>
    o.errors.map((e) => JSON.stringify(e.schema && deref(e.schema, new Set()).schema)),
  );
  return new Set(bodies).size === 1 ? errorStatuses[0]?.schema : undefined;
})();

/** The codes an operation's description names, by status: `409` → `has_stages`. */
export function codesOf(op: Operation): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const [, status, code] of op.description.matchAll(CODE_MENTION)) {
    const list = out.get(status!) ?? [];
    if (!list.includes(code!)) list.push(code!);
    out.set(status!, list);
  }
  return out;
}

/** The query parameters the operation's group explains (as `?name=`), for its page to point there. */
export function explainedByGroup(op: Operation): readonly string[] {
  const text = groupOf(op)?.description ?? '';
  return op.parameters.filter((p) => p.in === 'query' && text.includes(`?${p.name}=`)).map((p) => p.name);
}

// ---- Text ------------------------------------------------------------------

/** A description's paragraphs. */
export const paragraphs = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

/** A description's first sentence, for a list: up to the first full stop outside `code`. */
export function firstSentence(text: string): string {
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '`') inCode = !inCode;
    else if (c === '.' && !inCode && (i === text.length - 1 || /\s/.test(text[i + 1]!)))
      return text.slice(0, i + 1);
  }
  return text;
}

// ---- curl --------------------------------------------------------------------

/** A value of the schema's type to send: the first of an enum, the required fields of an object. */
function skeleton(input: JsonSchema, depth = 0, seen: ReadonlySet<string> = new Set()): unknown {
  const { schema: s, seen: names } = deref(input, seen);
  if (depth > 8) return null;
  if ('const' in s) return s.const;
  if (s.enum?.length) return s.enum[0];
  if (s.default !== undefined) return s.default;
  const members = s.anyOf ?? s.oneOf;
  if (members) {
    const pick = members.find((m) => !isNull(deref(m, names).schema)) ?? members[0];
    return pick ? skeleton(pick, depth, names) : null;
  }
  if (s.contentSchema) return JSON.stringify(skeleton(s.contentSchema, depth, names));
  const type = typeof s.type === 'object' ? s.type.find((t) => t !== 'null') : s.type;
  switch (type) {
    case 'object':
    case undefined: {
      const props = Object.entries(s.properties ?? {});
      // A record, or any value: an empty object either way.
      if (!props.length) return {};
      const required = new Set(s.required ?? []);
      // An object with nothing required still shows what it takes.
      const shown = props.some(([name]) => required.has(name))
        ? props.filter(([name]) => required.has(name))
        : props;
      return Object.fromEntries(shown.map(([name, p]) => [name, skeleton(p, depth + 1, names)]));
    }
    case 'array':
      return s.items && (s.minItems ?? 0) > 0 ? [skeleton(s.items, depth + 1, names)] : [];
    case 'string':
      if (s.pattern === NUMERIC_STRING) return String(s.minimum ?? 0);
      if (s.pattern?.startsWith('^\\/')) return '/';
      return 'string';
    case 'number':
    case 'integer':
      return s.minimum ?? 0;
    case 'boolean':
      return true;
    default:
      return null;
  }
}

/** A shell word: in single quotes when it holds anything the shell would read. */
const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * The operation as a `curl` call: its method and URL with `{placeholders}`
 * for the path, the token header when it takes one, its required query
 * parameters, and a JSON body of the fields it requires.
 */
export function curl(op: Operation): string {
  const query = op.parameters.filter((p) => p.in === 'query' && p.required);
  const headers = op.parameters.filter((p) => p.in === 'header' && p.required);
  const stream = op.responses.some((r) => r.mediaType === 'text/event-stream');
  const way = op.security[0] ?? [];
  const bearer = way.some((key) => schemes.find((s) => s.key === key)?.bearer);
  const cookie = way.map((key) => schemes.find((s) => s.key === key)).find((s) => s && !s.bearer);
  const body = op.body?.schema ? skeleton(op.body.schema) : undefined;
  const queryValue = (p: Parameter) => {
    if (p.schema.contentSchema) return JSON.stringify(skeleton(p.schema.contentSchema));
    if (p.schema.enum?.length || 'const' in p.schema) return String(skeleton(p.schema));
    return `{${p.name}}`;
  };
  // Query parameters go through `--data-urlencode` (with `-G`), so curl encodes them; a call with a body puts them in the URL.
  const inUrl = body !== undefined && query.length > 0;
  const url = `${baseUrl}${op.path}${inUrl ? `?${query.map((p) => `${p.name}={${p.name}}`).join('&')}` : ''}`;
  const flags = [
    op.method === 'GET' ? '' : `-X ${op.method}`,
    query.length && !inUrl ? '-G' : '',
    stream ? '-N' : '',
  ].filter(Boolean);
  const lines = [`curl ${[...flags, `"${url}"`].join(' ')}`];
  if (bearer) lines.push('-H "Authorization: Bearer $PLATFORM_TOKEN"');
  else if (cookie)
    lines.push(`-H "Cookie: ${cookie.sentAs.replace(/^Cookie: /, '').replace('…', '$SESSION')}"`);
  if (stream) lines.push('-H "Accept: text/event-stream"');
  for (const h of headers) lines.push(`-H "${h.name}: {${h.name}}"`);
  if (!inUrl)
    for (const p of query) lines.push(`--data-urlencode ${shellQuote(`${p.name}=${queryValue(p)}`)}`);
  if (body !== undefined) {
    lines.push('-H "Content-Type: application/json"');
    const json = JSON.stringify(body, null, 2).replace(/\n/g, '\n  ');
    lines.push(`-d ${shellQuote(json)}`);
  }
  return lines.join(' \\\n  ');
}
