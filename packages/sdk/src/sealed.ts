/**
 * `Sealed(schema)`: a field the browser seals with the signed-in user's key
 * for the app (`e2ee`), declared once in the schemas the server, the database
 * and the browser share. On the wire and in the database it is the sealed
 * string (`sealed1.<kid>.<data>`); in code it is a `Sealed<A>`, which the
 * server and the worker can store, return and compare but never read, and
 * which `Vault.open` (`@ericminassian/platform/client`) turns back into the
 * `A` it was sealed from. Browser-safe.
 */
import { isEnvelope, MAX_SEALED_LENGTH } from '@ericminassian/platform-core/vault';
import { Schema, SchemaAST, SchemaGetter } from 'effect';

const SealedTypeId = '~@ericminassian/platform/Sealed';
/** Marks a `Sealed` field's schema, so `Db` can refuse one as a key. */
const SEALED_ANNOTATION = '@ericminassian/platform/sealed';
const plainSchema = Symbol.for('@ericminassian/platform/Sealed/schema');

/**
 * A value sealed in the browser with the signed-in user's key for this app.
 * Holds no plaintext: `envelope` is all there is, and `Vault.open` in the
 * browser gives back the `A` it was sealed from.
 */
export interface Sealed<out A> {
  readonly [SealedTypeId]: { readonly plain: (_: never) => A };
  /** The sealed form, `sealed1.<kid>.<data>`: what's stored and sent. */
  readonly envelope: string;
  /** `<sealed>`, so a log line or template shows that it's sealed rather than the envelope. */
  toString(): string;
}

class SealedValue<A> implements Sealed<A> {
  declare readonly [SealedTypeId]: { readonly plain: (_: never) => A };
  readonly envelope: string;
  constructor(envelope: string, schema: Schema.Codec<A, unknown> | undefined) {
    this.envelope = envelope;
    // Not enumerable: two values with the same envelope are equal, whichever schema read them.
    Object.defineProperty(this, plainSchema, { value: schema });
  }
  /** JSON of a sealed value is its envelope, as its schema encodes it. */
  toJSON(): string {
    return this.envelope;
  }
  toString(): string {
    return '<sealed>';
  }
}

/** Whether `u` is a `Sealed` value. */
export const isSealed = (u: unknown): u is Sealed<unknown> => u instanceof SealedValue;

/** The schema a sealed value's plaintext decodes with: the one its field declared. */
export const sealedSchemaOf = <A>(value: Sealed<A>): Schema.Codec<A, unknown> | undefined =>
  (value as unknown as { readonly [plainSchema]?: Schema.Codec<A, unknown> })[plainSchema];

/** A `Sealed<A>` from an envelope `Vault.seal` made (the SDK's own constructor). */
export const makeSealed = <A>(envelope: string, schema: Schema.Codec<A, unknown>): Sealed<A> =>
  new SealedValue(envelope, schema);

/** What the plaintext of a `Sealed` field may be: a schema that encodes to JSON without services. */
export type SealableSchema = Schema.Codec<unknown, unknown>;

export interface SealedOptions {
  /**
   * The longest envelope accepted, in characters: a value sealed from about
   * three quarters as many bytes of JSON. Default 262,144 (DynamoDB items
   * hold 400 KB).
   */
  readonly maxLength?: number;
}

/**
 * A field sealed with the signed-in user's key: `title: Sealed(Title)`. The
 * server checks only that the value is a sealed one within `maxLength`;
 * what it holds is checked against `schema` when `Vault.seal` seals it and
 * when `Vault.open` opens it, in the browser. A sealed field can't be part of
 * a `Db` collection's key or an index.
 */
export const Sealed = <S extends SealableSchema>(schema: S, options: SealedOptions = {}) => {
  const max = options.maxLength ?? MAX_SEALED_LENGTH;
  const envelope = Schema.String.check(
    Schema.makeFilter((s: string) =>
      isEnvelope(s) ? undefined : 'must be a sealed value (sealed1.<kid>.<data>)',
    ),
    Schema.isMaxLength(max),
  );
  const value = Schema.declare<Sealed<S['Type']>>((u): u is Sealed<S['Type']> => u instanceof SealedValue, {
    title: 'Sealed',
    description: 'A value sealed in the browser with the signed-in user’s key',
  });
  return envelope
    .pipe(
      Schema.decodeTo(value, {
        decode: SchemaGetter.transform(
          (s: string) => new SealedValue<S['Type']>(s, schema) as Sealed<S['Type']>,
        ),
        encode: SchemaGetter.transform((v: Sealed<S['Type']>) => v.envelope),
      }),
    )
    .annotate({ [SEALED_ANNOTATION]: true });
};

const sealedAst = (ast: SchemaAST.AST): boolean =>
  SchemaAST.resolveAt<boolean>(SEALED_ANNOTATION)(ast) === true ||
  (SchemaAST.isUnion(ast) && ast.types.some(sealedAst));

/** Whether a field's schema is `Sealed(…)`, or optional or nullable `Sealed(…)`. */
export const isSealedSchema = (schema: { readonly ast: SchemaAST.AST } | undefined): boolean =>
  schema !== undefined && sealedAst(schema.ast);
