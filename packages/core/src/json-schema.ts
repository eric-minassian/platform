import { Schema, SchemaAST } from 'effect';
import type { PayloadSchema } from './manifest.ts';

/**
 * JSON Schemas (draft 2020-12, with their `$defs`) of what an app's Effect schemas write, for the
 * console: it checks what it writes and offers the right fields without running app code. A check
 * JSON Schema can't express is left out, so passing one isn't proof the app would accept the value.
 * Each answers undefined for a schema that has no JSON form; none of them throws.
 *
 * `Schema.toJsonSchemaDocument` only, never `SchemaRepresentation`: the SDK bundles this, and that
 * module brings 38 KB more into every app's cold start.
 */

type Json = Record<string, unknown>;

/** What a queue message, event or channel event travels as: the JSON `Schema.toCodecJson` encodes to. */
export const payloadJsonSchema = (schema: PayloadSchema): Json | undefined => jsonSchemaOf(() => schema);

/**
 * What a collection stores: the schema's encoded form itself. Unlike a payload's JSON, a stored
 * document has no `null` standing for an absent optional field (reading one back would fail), so
 * `undefined` alternatives are left out instead of written as `null`.
 */
export const documentJsonSchema = (schema: { readonly ast: SchemaAST.AST }): Json | undefined =>
  jsonSchemaOf(() => Schema.make(withoutUndefined(SchemaAST.toEncoded(schema.ast))));

function jsonSchemaOf(schema: () => Schema.Constraint): Json | undefined {
  try {
    const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema());
    return finiteNumbers(Object.keys(definitions).length ? { ...root, $defs: definitions } : root) as Json;
  } catch {
    return undefined;
  }
}

/** `NaN` and the infinities have JSON forms of their own (strings), which nobody writes by hand. */
function finiteNumbers(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(finiteNumbers);
  if (node === null || typeof node !== 'object') return node;
  const { anyOf, ...rest } = node as Json;
  if (!Array.isArray(anyOf))
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, finiteNumbers(value)]));
  const kept = anyOf.filter((alternative) => !isNonFinite(alternative)).map(finiteNumbers);
  return kept.length === 1 ? { ...rest, ...(kept[0] as Json) } : { ...rest, anyOf: kept };
}

const isNonFinite = (node: unknown): boolean =>
  JSON.stringify(node) === '{"type":"string","enum":["Infinity","-Infinity","NaN"]}';

/** One result per node, so a recursive schema's definitions stay one definition each. */
function withoutUndefined(root: SchemaAST.AST): SchemaAST.AST {
  const seen = new WeakMap<SchemaAST.AST, SchemaAST.AST>();
  const strip = (ast: SchemaAST.AST): SchemaAST.AST => {
    const known = seen.get(ast);
    if (known) return known;
    const stripped = rebuild(ast, strip);
    seen.set(ast, stripped);
    return stripped;
  };
  return strip(root);
}

function rebuild(ast: SchemaAST.AST, strip: (ast: SchemaAST.AST) => SchemaAST.AST): SchemaAST.AST {
  const { annotations, checks, context } = ast;
  if (SchemaAST.isUnion(ast)) {
    const types = ast.types.filter((type) => !SchemaAST.isUndefined(type)).map(strip);
    return new SchemaAST.Union(types, ast.options, annotations, checks, undefined, context);
  }
  if (SchemaAST.isObjects(ast))
    return new SchemaAST.Objects(
      ast.propertySignatures.map((p) => new SchemaAST.PropertySignature(p.name, strip(p.type))),
      ast.indexSignatures.map((s) => new SchemaAST.IndexSignature(s.parameter, strip(s.type))),
      annotations,
      checks,
      undefined,
      context,
    );
  if (SchemaAST.isArrays(ast))
    return new SchemaAST.Arrays(
      ast.isMutable,
      ast.elements.map(strip),
      ast.rest.map(strip),
      annotations,
      checks,
      undefined,
      context,
    );
  if (SchemaAST.isSuspend(ast))
    return new SchemaAST.Suspend(() => strip(ast.thunk()), annotations, undefined, undefined, context);
  return ast;
}
