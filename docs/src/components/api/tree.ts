/**
 * A schema's type tree, as `model.ts` reads it out of the OpenAPI document
 * and `TypeTree.tsx` renders it. Apart from the model so the island's
 * bundle holds these few helpers, not the document.
 */

/** A schema as the pages show it: a one-line type, and the fields under it when it has any. */
export interface TypeNode {
  /** `string`, `"admin" | "member"`, `object[]`, `Record<string, number>`, `string | null`. */
  readonly label: string;
  /** Constraints, in a few words each: `1–100`, `non-empty`, `matches ^\/`, `JSON-encoded`. */
  readonly notes: readonly string[];
  readonly description?: string;
  /** Its fields: an object's own, or (see `of`) each array item's or each record value's. */
  readonly fields?: readonly Field[];
  /** Whose fields `fields` are, when not the value's own. */
  readonly of?: 'item' | 'value';
  /** The shapes a union of objects may take, each with the fields it has besides `fields`. */
  readonly variants?: readonly Variant[];
  /** The field whose value says which variant it is, when there is one. */
  readonly by?: string;
  /** Fields beyond `fields` are allowed, of this type (`any` for anything). */
  readonly rest?: string;
}

export interface Field {
  readonly name: string;
  readonly required: boolean;
  readonly type: TypeNode;
}

export interface Variant {
  /** `t: "req"` when the union has a discriminating field, else the variant's type. */
  readonly label: string;
  readonly fields: readonly Field[];
  readonly rest?: string;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Whether a value has fields or variants to show under it. */
export function hasChildren(n: TypeNode): boolean {
  return Boolean(n.fields?.length || n.variants?.length);
}

/** What sits under a value, for the toggle that shows it: `4 fields`, `3 fields per item`, `2 variants`. */
export function childSummary(n: TypeNode): string {
  const parts: string[] = [];
  if (n.fields?.length) parts.push(plural(n.fields.length, 'field'));
  if (n.variants?.length) parts.push(plural(n.variants.length, 'variant'));
  const per = n.of === 'item' ? ' per item' : n.of === 'value' ? ' per value' : '';
  return `${parts.join(', ')}${per}`;
}
