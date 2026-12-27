/**
 * How a collection is made: the ways its documents are found, how a document is laid out in the
 * stage's one table, its fields, the indexes it uses of the three there are, and its declaration.
 * It comes from the app's code, which reports it (`collections.ts` in core): it's read here, and
 * changed there.
 */
import { type CollectionDefinition, documentMapper } from '@ericminassian/platform-core';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { pathsOf } from '#domain/data-query';
import { type Document, type Field, isStray, nameOf, type Structure, valueText } from '#domain/documents';
import { counted, fmtBytes } from '#domain/format';
import { notIn, typeWords } from '#domain/shapes';
import { literal, property } from '#domain/typeText';
import { Code } from '../../ui/Code.ts';
import { HeldColumns, heldHeight, heldHeights, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { Badge, EmptyState, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import type { EditorProps } from './now.ts';

const SLOTS = [1, 2, 3] as const;

export const structureView = <M>(
  h: Html.H<M>,
  options: {
    readonly table: string;
    readonly collection: string;
    readonly definition: CollectionDefinition | undefined;
    /** The definition is another deployment's than the live one. */
    readonly outdated: boolean;
    readonly structure: Structure;
    readonly size: EditorProps['size'];
    /** A document of it, to show the keys made from: undefined while it's read, null for none. */
    readonly example: Document | null | undefined;
    /** What the heights of its parts are kept under. */
    readonly held: string;
  },
) => {
  const { table, collection, definition, outdated, structure, size, example, held } = options;
  const mono = (text: string) => h.span.class('mono').children(text);
  if (definition === undefined)
    return EmptyState(h, {
      icon: 'braces',
      title: 'No definition yet',
      children: [
        'The app reports how a collection is declared the first time a deployment on a current SDK uses it.',
      ],
    });
  return h.div.class('db-structure').children(
    h.div
      .class('db-structure-facts tabular')
      .onMount(HoldsHeights({ key: `${held}:facts`, like: 'structure:facts' }))
      .children(
        h.span.children(mono(structure.schemaName ?? collection), ' in ', mono(table)),
        outdated
          ? h.span
              .key('outdated')
              .children('as another deployment declared it: the live one hasn’t used it yet')
          : null,
        size === undefined
          ? null
          : [
              h.span
                .key('documents')
                .children(`${size.exact ? '' : '~'}${counted(size.documents, 'document')}`),
              h.span.key('size').children(`${size.exact ? '' : '~'}${fmtBytes(size.bytes)}`),
              size.documents === 0
                ? null
                : h.span.key('average').children(`average ${fmtBytes(size.bytes / size.documents)}`),
            ],
      ),
    h.div.class('db-structure-cols').children(
      h.div
        .class('db-structure-main')
        .onMount(HoldsHeights(partsOf(held, 'main')))
        .children(
          Section(h, {
            title: 'Keys',
            note: HelpTip(h, {
              key: 'keys',
              props: {
                label: 'About keys',
                text: 'A document is found by the table’s own keys, or by an index. Anything else is a scan.',
              },
            }),
            children: [paths(h, definition, structure), attributes(h, definition, example, held)],
          }),
          Section(h, {
            title: 'Fields',
            count: structure.fields.length,
            note:
              definition.schema === undefined
                ? 'from the documents read; its schema can’t be written as JSON Schema'
                : structure.schemaName === undefined
                  ? undefined
                  : mono(structure.schemaName),
            children: [fields(h, structure)],
          }),
        ),
      h.div
        .class('db-structure-side')
        .onMount(HoldsHeights(partsOf(held, 'side')))
        .children(
          Section(h, {
            title: 'Indexes',
            note: `${definition.indexes.length} of ${SLOTS.length} slots`,
            children: [
              h.ul.class('db-slots').children(
                SLOTS.map((slot) => {
                  const index = definition.indexes.find((i) => i.slot === slot);
                  return h.li
                    .key(String(slot))
                    .class('db-slot')
                    .attr('data-used', index === undefined ? undefined : '')
                    .children(
                      h.span.class('db-slot-n').children(String(slot)),
                      index === undefined
                        ? h.span.class('t-secondary').children('Free')
                        : [
                            h.span.key('name').class('mono').children(index.name),
                            h.span
                              .key('fields')
                              .class('mono t-secondary min-w-0 truncate')
                              .children([...index.partition, ...index.sort].join(' / ')),
                          ],
                    );
                }),
                definition.ttl === undefined
                  ? null
                  : h.li
                      .key('ttl')
                      .class('db-slot')
                      .attr('data-used', '')
                      .children(
                        h.span.class('db-slot-n').children(Icon(h, 'clock-fading', 's')),
                        h.span.class('mono').children(definition.ttl),
                        h.span.class('t-secondary').children('TTL'),
                      ),
              ),
            ],
          }),
          Section(h, {
            title: 'Declaration',
            note: HelpTip(h, {
              key: 'declaration',
              props: {
                label: 'About the declaration',
                text: 'Written from what the live deployment’s code reports. Change it in the code; the next deploy reports it again.',
              },
            }),
            children: [
              Code(h, {
                text: declarationOf(definition, structure.schemaName),
                language: 'ts',
                label: `${collection}’s declaration`,
              }),
            ],
          }),
        ),
    ),
  );
};

/** Each way in, from the collection to a document: the table's own keys, then each index's. */
const paths = <M>(h: Html.H<M>, definition: CollectionDefinition, structure: Structure) => {
  const step = () => h.i.attr('aria-hidden', 'true');
  return h.ul.class('db-paths').children(
    pathsOf(definition).map((path) =>
      h.li
        .key(path.index ?? '')
        .class('db-path')
        .children(
          h.span
            .class(path.index === undefined ? 'db-path-name' : 'db-path-name mono')
            .children(path.index ?? 'Table'),
          h.span
            .class('db-node')
            .children(path.index === undefined ? definition.name : `${definition.name}.${path.index}`),
          path.partition.flatMap((field) => [
            step().key(`to ${field}`),
            h.span.key(field).class('db-node').attr('data-part', 'pk').children(field),
          ]),
          path.sort.flatMap((field) => [
            step().key(`to sort ${field}`),
            h.span.key(`sort ${field}`).class('db-node').attr('data-part', 'sk').children(field),
          ]),
          step().attr('data-arrow', ''),
          h.span
            .class('db-node')
            .attr('data-document', '')
            .children(structure.schemaName ?? 'document'),
        ),
    ),
  );
};

/** The attributes the SDK adds to a document in the table, and what each is made from. */
const attributes = <M>(
  h: Html.H<M>,
  definition: CollectionDefinition,
  example: Document | null | undefined,
  held: string,
) => {
  const { name } = definition;
  const item = itemOf(definition, example ?? undefined);
  const quiet = (text: string) => h.span.class('t-secondary').children(text);
  const made = (prefix: string, from: ReadonlyArray<string>): ReadonlyArray<View.Content<M> | string> => [
    ...(prefix === '' ? [] : [quiet(prefix)]),
    ...from.flatMap((field, i) => (i === 0 ? [field] : [quiet('#'), field])),
  ];
  const rows: ReadonlyArray<{
    readonly attribute: string;
    readonly role: string;
    readonly made: ReadonlyArray<View.Content<M> | string>;
  }> = [
    { attribute: 'pk', role: 'Table partition', made: made(`${name}#`, definition.partition) },
    {
      attribute: 'sk',
      role: definition.sort.length === 0 ? 'No sort key declared' : 'Table sort',
      made: definition.sort.length === 0 ? [quiet('#')] : made('', definition.sort),
    },
    ...definition.indexes.flatMap((index) => [
      {
        attribute: `gsi${index.slot}pk`,
        role: `${index.name} partition`,
        made: made(`${name}#${index.name}#`, index.partition),
      },
      {
        attribute: `gsi${index.slot}sk`,
        role: index.sort.length === 0 ? 'No sort key declared' : `${index.name} sort`,
        made: index.sort.length === 0 ? [quiet('#')] : made('', index.sort),
      },
    ]),
    ...(definition.ttl === undefined
      ? []
      : [
          {
            attribute: '_ttl',
            role: 'When DynamoDB deletes it',
            made: [definition.ttl, quiet(' in epoch seconds')],
          },
        ]),
  ];
  return h.div.class('table-frame').children(
    h.table
      .class('tbl db-attributes')
      .attr('aria-label', 'Attributes of a stored document')
      .children(
        HeldColumns(h, { key: `${held}:attributes`, reading: example === undefined }),
        h.thead.children(
          h.tr.children(
            h.th.attr('scope', 'col').children('Attribute'),
            h.th.attr('scope', 'col').children('Built from'),
            h.th
              .attr('scope', 'col')
              .children(
                ...(example === undefined || example === null || item === undefined
                  ? ['Example']
                  : ['For ', h.span.class('mono').children(nameOf(example, definition, ''))]),
              ),
          ),
        ),
        h.tbody.children(
          rows.map((row) =>
            h.tr
              .key(row.attribute)
              .children(
                h.th
                  .attr('scope', 'row')
                  .children(
                    h.span.class('mono').children(row.attribute),
                    h.span.class('db-attribute-role').children(row.role),
                  ),
                h.td.class('mono').children(row.made),
                h.td
                  .class('mono db-attribute-example')
                  .children(
                    example === undefined
                      ? SkeletonText(h, 'items#sourceId')
                      : exampleOf(item?.[row.attribute]),
                  ),
              ),
          ),
        ),
      ),
  );
};

const itemOf = (
  definition: CollectionDefinition,
  example: Document | undefined,
): Readonly<Record<string, unknown>> | undefined => {
  if (example === undefined) return undefined;
  try {
    return documentMapper(definition).toItem({ ...example });
  } catch {
    // A document from before a key field was: the app couldn't store it so either.
    return undefined;
  }
};

/** Its key's attributes are text and numbers, which read as they are. */
const exampleOf = (value: unknown): string =>
  value === undefined ? '—' : typeof value === 'string' ? value : valueText(value);

const presence = (field: Field, structure: Structure): string =>
  [
    field.role === undefined
      ? field.ttl
        ? 'TTL'
        : field.declared
          ? field.required
            ? 'Required'
            : 'Optional'
          : isStray(field, structure)
            ? notIn(structure.schemaName)
            : undefined
      : `${field.role === 'partition' ? 'Partition' : 'Sort'} key`,
    ...field.indexed,
  ]
    .filter((w) => w !== undefined)
    .join(' · ');

const fields = <M>(h: Html.H<M>, structure: Structure) =>
  h.div.class('table-frame').children(
    h.table
      .class('tbl db-fields')
      .attr('aria-label', 'Fields')
      .children(
        h.thead.children(
          h.tr.children(
            h.th.attr('scope', 'col').children('Field'),
            h.th.attr('scope', 'col').children('Type'),
            h.th.attr('scope', 'col').children('Description'),
          ),
        ),
        h.tbody.children(
          structure.fields.map((field) =>
            h.tr.key(field.name).children(
              h.th.attr('scope', 'row').children(
                h.span.class('db-field-name').children(
                  field.role === undefined
                    ? null
                    : h.span
                        .class('db-th-key')
                        .attr('aria-hidden', 'true')
                        .children(Icon(h, 'key', 's')),
                  h.span.class('mono').children(field.name),
                  field.sealed ? Badge(h, 'Sealed') : null,
                ),
                h.span.class('db-attribute-role').children(presence(field, structure)),
              ),
              h.td
                .class('mono')
                .children(
                  `${typeWords(field.shape)}${field.declared && field.shape.nullable ? ' | null' : ''}`,
                  field.shape.choices === undefined
                    ? null
                    : h.span.class('db-field-values').children(field.shape.choices.join(' | ')),
                ),
              h.td.class('db-field-says').children(field.shape.description ?? ''),
            ),
          ),
        ),
      ),
  );

const list = (names: ReadonlyArray<string>) =>
  names.length === 1 ? literal(names[0]!) : `[${names.map(literal).join(', ')}]`;

/** The collection as the app's code declares it, less its schema's own definition. */
export const declarationOf = (definition: CollectionDefinition, schemaName: string | undefined): string => {
  const { name, partition, sort, indexes, ttl } = definition;
  return [
    `db.collection(${literal(name)}, {`,
    `  schema: ${schemaName !== undefined && /^[A-Za-z_$][\w$]*$/.test(schemaName) ? schemaName : '…'},`,
    `  partition: ${list(partition)},`,
    ...(sort.length === 0 ? [] : [`  sort: ${list(sort)},`]),
    ...(indexes.length === 0
      ? []
      : [
          '  indexes: {',
          ...indexes.flatMap((i) => [
            `    ${property(i.name)}: {`,
            `      slot: ${i.slot},`,
            `      partition: ${list(i.partition)},`,
            ...(i.sort.length === 0 ? [] : [`      sort: ${list(i.sort)},`]),
            '    },',
          ]),
          '  },',
        ]),
    ...(ttl === undefined ? [] : [`  ttl: ${literal(ttl)},`]),
    '});',
  ].join('\n');
};

/** One column of its sections, whose heights are kept: this collection's, else the last one's read. */
const partsOf = (held: string, column: 'main' | 'side') => ({
  key: `${held}:${column}`,
  like: `structure:${column}`,
  parts: ':scope > *',
});

export const structureLoading = <M>(h: Html.H<M>, held: string) => {
  const column = (name: 'main' | 'side', usual: ReadonlyArray<number>) => {
    const { key, like } = partsOf(held, name);
    return h.div.class(`db-structure-${name}`).children(
      (heldHeights(key, like) ?? usual).map((height, at) =>
        h.div
          .key(String(at))
          .style({ height: `${height}px` })
          .children(Skeleton(h, 'size-full')),
      ),
    );
  };
  return h.div
    .class('db-structure')
    .attr('aria-hidden', 'true')
    .children(
      h.div
        .class('db-structure-facts')
        .style({ minHeight: heldHeight(`${held}:facts`, 'structure:facts') })
        .children(SkeletonText(h, 'Item in atlas-prod 1,204 documents 1.2 MB')),
      h.div.class('db-structure-cols').children(column('main', [420, 520]), column('side', [160, 320])),
    );
};
