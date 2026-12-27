/**
 * A JSON Schema as the TypeScript type it describes, to read: `{ source: string; reason: 'scheduled'
 * | 'manual' }`. The app's own source isn't here, only what its deployment reported, so this is the
 * shape, not the declaration.
 */
import { absurd } from 'effect';
import { alternativesOf, itemOf, propertiesOf, restOf, type Shape, shapeOf } from './shapes.ts';

/** Past this many levels a value is named, not drawn: a schema can hold itself. */
const DEEP = 5;

/** Whether code can say it bare: `d.title`, and not `d['due date']`. */
export const isIdentifier = (name: string): boolean => /^[A-Za-z_$][\w$]*$/.test(name);

/** A value as code says it, its text in single quotes. */
export const literal = (value: unknown): string =>
  typeof value === 'string'
    ? `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n')}'`
    : JSON.stringify(value);

/** A property's name, quoted where it has to be. */
export const property = (name: string): string => (isIdentifier(name) ? name : literal(name));

const orNull = (text: string, shape: Shape) =>
  shape.nullable && shape.kind !== 'any' ? `${text} | null` : text;

function typeOf(shape: Shape, root: unknown, depth: number): string {
  switch (shape.kind) {
    case 'string':
    case 'url':
    case 'datetime':
      return 'string';
    case 'number':
    case 'epoch':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'any':
      return 'unknown';
    case 'enum':
      return (shape.choices ?? []).map(literal).join(' | ') || 'unknown';
    case 'list': {
      const item = itemOf(shape, root);
      const text = depth >= DEEP ? 'unknown' : orNull(typeOf(item, root, depth + 1), item);
      return / \| /.test(text) && !text.startsWith('{') ? `Array<${text}>` : `${text}[]`;
    }
    case 'union':
      return alternativesOf(shape, root)
        .map((a) => (depth >= DEEP ? 'unknown' : typeOf(a, root, depth + 1)))
        .join(' | ');
    case 'object': {
      if (depth >= DEEP) return shape.name ?? 'object';
      const properties = propertiesOf(shape, root);
      const rest = restOf(shape, root);
      if (properties.length === 0)
        return rest === undefined || rest.kind === 'any'
          ? 'Record<string, unknown>'
          : `Record<string, ${orNull(typeOf(rest, root, depth + 1), rest)}>`;
      const pad = '  '.repeat(depth + 1);
      return [
        '{',
        ...properties.flatMap((p) => [
          ...(p.shape.description === undefined
            ? []
            : [`${pad}/** ${p.shape.description.replaceAll('*/', '* /').replaceAll(/\s+/g, ' ')} */`]),
          `${pad}${property(p.name)}${p.required ? '' : '?'}: ${orNull(typeOf(p.shape, root, depth + 1), p.shape)};`,
        ]),
        `${'  '.repeat(depth)}}`,
      ].join('\n');
    }
    default:
      return absurd<never>(shape.kind);
  }
}

/** `type RefreshJob = { … }`, or the type alone for a schema the app didn't name. */
export const typeText = (schema: unknown): string => {
  const shape = shapeOf(schema, schema);
  const text = orNull(typeOf(shape, schema, 0), shape);
  return shape.name !== undefined && /^[A-Za-z_$][\w$]*$/.test(shape.name)
    ? `type ${shape.name} = ${text};`
    : text;
};
