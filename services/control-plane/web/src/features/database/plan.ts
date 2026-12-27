/**
 * The line under the query bar: how the documents are read and what that cost, or will. A scan reads
 * the stage's whole table, so one that would find a few documents in a large one asks first
 * (`scanChoice`), beside an index that could answer instead.
 */
import type { CollectionDefinition, DataQueryResponse } from '@ericminassian/platform-core';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import {
  type Cost,
  type DataQuery,
  filterSign,
  isGet,
  type KeyPath,
  pathOf,
  pathsOf,
  roughly,
  scanCost,
  smallUsd,
  spanWords,
  takesValue,
  unanswered,
  UNIT_BYTES,
  unitWords,
  valueWords,
} from '#domain/data-query';
import type { Structure } from '#domain/documents';
import { counted, fmtBytes, fmtCount, fmtMs } from '#domain/format';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Button } from '../../ui/parts.ts';
import { EditorMessage } from './editorModel.ts';

type H = Html.H<EditorMessage>;

/** The stage's table, which a scan reads all of. */
export interface TableSize {
  readonly documents: number;
  readonly bytes: number;
}

export interface PlanState {
  readonly collection: string;
  readonly query: DataQuery;
  readonly definition: CollectionDefinition | undefined;
  readonly structure: Structure;
  /** What the pages read so far cost; none before the first. */
  readonly pages: ReadonlyArray<DataQueryResponse> | undefined;
  readonly loading: boolean;
  /** It couldn't be read. */
  readonly failed: boolean;
  /** Documents found so far, and whether there may be more. */
  readonly found: number;
  readonly more: boolean;
  readonly table: TableSize | undefined;
  /** The scan waits for someone to agree to it. */
  readonly asks: boolean;
  /** It goes on reading by itself, looking for more. */
  readonly searching: boolean;
  readonly code: string | undefined;
}

const costOf = (pages: ReadonlyArray<DataQueryResponse>) =>
  pages.reduce(
    (all, { read }) => ({
      units: all.units + read.units,
      scanned: all.scanned + read.scanned,
      bytes: all.bytes + read.bytes,
      ms: all.ms + read.ms,
    }),
    { units: 0, scanned: 0, bytes: 0, ms: 0 },
  );

const pathWords = (h: H, path: KeyPath) =>
  path.index === undefined
    ? 'table keys, one partition'
    : ['index ', h.span.class('mono').children(path.index), ', one partition'];

/**
 * An index one partition of which holds what the scan's filters look for: `status = failing` has `byStatus`.
 */
export const indexFor = (
  query: DataQuery,
  definition: CollectionDefinition | undefined,
): KeyPath | undefined =>
  definition === undefined
    ? undefined
    : pathsOf(definition).find((path) =>
        path.partition.every((field) =>
          query.filters?.some(
            (f) => f.field === field && f.op === 'eq' && ['string', 'number'].includes(typeof f.value),
          ),
        ),
      );

/** The scan's query, read through `path` instead: the filters its key answers are its key. */
export function throughIndex(query: DataQuery, path: KeyPath): DataQuery {
  const partition: Record<string, string | number> = {};
  const rest = (query.filters ?? []).filter((f) => {
    if (!path.partition.includes(f.field) || f.op !== 'eq' || f.field in partition) return true;
    if (typeof f.value !== 'string' && typeof f.value !== 'number') return true;
    partition[f.field] = f.value;
    return false;
  });
  return {
    ...(path.index === undefined ? {} : { index: path.index }),
    partition,
    ...(rest.length === 0 ? {} : { filters: rest }),
  };
}

export const planLine = (h: H, plan: PlanState) => {
  const { query, definition, pages, loading } = plan;
  const path = pathOf(query, definition);
  const get = isGet(query, path);
  const missing = unanswered(query, path);
  const line = (
    icon: IconName,
    kind: string,
    parts: ReadonlyArray<View.Content<EditorMessage> | null>,
    options: {
      readonly warn?: boolean;
      readonly end?: ReadonlyArray<View.Content<EditorMessage> | null>;
    } = {},
  ) =>
    h.div
      .class('db-plan')
      .attrs({
        'data-tone': options.warn ? 'warn' : undefined,
        role: 'status',
        'aria-busy': loading ? 'true' : undefined,
      })
      .children(
        Icon(h, icon, 's'),
        h.b.children(kind),
        h.span.class('db-plan-parts').children(parts),
        options.end ?? null,
        plan.code === undefined
          ? null
          : Button(h, { size: 'xs', variant: 'link', icon: 'code' })
              .attrs({ title: plan.code, 'aria-label': 'Copy as code' })
              .on('click', EditorMessage.ClickedCode())
              .children(h.span.class('db-wide').children('Copy as code')),
      );
  const part = (...children: ReadonlyArray<View.Content<EditorMessage> | string>) =>
    h.span.class('db-plan-part').children([...children]);
  const cost = pages === undefined ? undefined : costOf(pages);
  const unread = () =>
    part(plan.failed ? 'couldn’t be read' : h.span.class('skeleton inline-block h-2.5 w-40 align-middle'));
  const read = (scan: boolean) =>
    cost === undefined
      ? [unread()]
      : [
          part(
            h.b.children(`${plan.more && scan ? 'first ' : ''}${fmtCount(plan.found)}`),
            ` ${plan.found === 1 ? 'document' : 'documents'}`,
          ),
          part(fmtBytes(cost.bytes)),
          part(unitWords(cost.units)),
          part(fmtMs(cost.ms)),
        ];
  if (path !== undefined && missing !== undefined)
    return line(
      get ? 'key' : 'zap',
      get ? 'Get' : 'Query',
      [part('needs a value for ', h.span.class('mono').children(missing)), part('not run yet')],
      {},
    );
  if (path !== undefined && get)
    return line('zap', 'Get', [
      part('one document by key'),
      ...(cost === undefined ? [unread()] : [part(unitWords(cost.units)), part(fmtMs(cost.ms))]),
    ]);
  if (path !== undefined) return line('zap', 'Query', [part(...flat(pathWords(h, path))), ...read(false)]);
  if (plan.asks && plan.table !== undefined) {
    const k = scanCost(plan.table.bytes);
    return line(
      'triangle-exclamation-point',
      `Scan reads all ${fmtCount(plan.table.documents)} documents`,
      [
        part(`about ${roughly(k.units)} read units (${smallUsd(k.usd)})`),
        part(spanWords(k.seconds)),
        part('not run yet'),
      ],
      { warn: true },
    );
  }
  const filtered = (query.filters?.length ?? 0) > 0;
  const costly = filtered && cost !== undefined && cost.scanned > SCAN_NOTED;
  const index = costly ? indexFor(query, definition) : undefined;
  return line(
    'scan-search',
    'Scan',
    cost !== undefined && filtered
      ? [
          part(`read ${fmtCount(cost.scanned)} documents, ${fmtBytes(cost.units * UNIT_BYTES)}`),
          part('kept ', h.b.children(fmtCount(plan.found))),
          part(unitWords(cost.units)),
          part(fmtMs(cost.ms)),
        ]
      : [part(`all of ${plan.collection}`), ...read(true)],
    {
      warn: costly,
      end: [
        plan.searching
          ? Button(h, { size: 'xs', variant: 'link' })
              .key('stop')
              .on('click', EditorMessage.StoppedScan())
              .children('Stop')
          : null,
        index === undefined
          ? null
          : Button(h, { size: 'xs', variant: 'link', icon: 'network' })
              .key('index')
              .on('click', EditorMessage.ChangedQuery({ query: throughIndex(query, index) }))
              .children(index.index === undefined ? 'Use its key instead' : `Use ${index.index} instead`),
      ],
    },
  );
};
/** A filtered scan past this many documents says what it took, and that an index would have been less. */
const SCAN_NOTED = 1_000;

/** The same in a few words, under a phone's query: `45 documents · 12 read units`. */
export const planWords = (plan: PlanState): string => {
  const { query, definition, pages } = plan;
  if (unanswered(query, pathOf(query, definition)) !== undefined) return 'not run yet';
  if (plan.asks && plan.table !== undefined) return `reads all ${fmtCount(plan.table.documents)} documents`;
  if (pages === undefined) return plan.loading ? 'reading…' : '';
  return `${plan.more ? 'first ' : ''}${counted(plan.found, 'document')} · ${unitWords(costOf(pages).units)}`;
};

const flat = (
  parts: string | ReadonlyArray<View.Content<EditorMessage> | string>,
): ReadonlyArray<View.Content<EditorMessage> | string> => (typeof parts === 'string' ? [parts] : parts);

/** A read in words: `tags contains "search"`, `tag = search`. */
const conditionWords = (query: DataQuery, structure: Structure): string => {
  const shape = (field: string) => structure.fields.find((f) => f.name === field)?.shape;
  return [
    ...Object.entries(query.partition ?? {}).map(([f, v]) => `${f} = ${valueWords(shape(f), v)}`),
    ...(query.filters ?? []).map(({ field, op, value }) =>
      takesValue(op)
        ? `${field} ${filterSign(op)} ${typeof value === 'string' ? JSON.stringify(valueWords(shape(field), value)) : valueWords(shape(field), value)}`
        : `${field} ${filterSign(op)}`,
    ),
  ].join(' · ');
};

/** Before a costly scan runs: what it reads, beside the index that answers the same question. */
export const scanChoice = (h: H, plan: PlanState & { readonly table: TableSize }) => {
  const { query, collection, definition, table, structure } = plan;
  const cost = scanCost(table.bytes);
  const index = indexFor(query, definition);
  const names = [...new Set((query.filters ?? []).map((f) => f.field))];
  const mono = (text: string) => h.span.class('mono').children(text);
  return h.div.class('db-choice').children(
    h.div.class('db-choice-head').children(
      h.h2.children('This scan reads every document'),
      h.p.children(
        names.flatMap((name, i) => [i === 0 ? '' : i === names.length - 1 ? ' and ' : ', ', mono(name)]),
        index === undefined
          ? [
              ` ${names.length === 1 ? 'isn’t a key' : 'aren’t a key'} of `,
              mono(collection),
              ' or of an index, so all ',
            ]
          : [` ${names.length === 1 ? 'is' : 'are'} only looked at after the read, so all `],
        `${fmtCount(table.documents)} documents in the table are read, then filtered.`,
      ),
    ),
    h.div.class('db-choice-options').children(
      index === undefined ? null : indexOption(h, plan, index),
      option(h, {
        icon: 'scan-search',
        title: ['Run the scan'],
        query: conditionWords(query, structure),
        figures: figuresOf(table, cost),
        action: Button(h, { size: 's', variant: index === undefined ? 'primary' : undefined })
          .on('click', EditorMessage.ConfirmedScan())
          .children('Run scan'),
      }),
    ),
  );
};

const figuresOf = (table: TableSize, cost: Cost): ReadonlyArray<readonly [string, string]> => [
  ['Reads', fmtBytes(table.bytes)],
  ['Read units', `~${roughly(cost.units)}`],
  ['Cost', smallUsd(cost.usd)],
  ['Time', spanWords(cost.seconds)],
];

const indexOption = (h: H, plan: PlanState, path: KeyPath) => {
  const through = throughIndex(plan.query, path);
  const name = path.index;
  return option(h, {
    icon: name === undefined ? 'key' : 'network',
    title: name === undefined ? ['Query its key'] : ['Query index ', h.span.class('mono').children(name)],
    query: conditionWords(through, plan.structure),
    figures: [['Reads', '1 partition']],
    note:
      path.sort.length === 0
        ? undefined
        : `Documents without ${path.sort.join(' or ')} aren’t in ${name === undefined ? 'it' : name}.`,
    action: Button(h, { size: 's', variant: 'primary' })
      .on('click', EditorMessage.ChangedQuery({ query: through }))
      .children(name === undefined ? 'Use its key' : `Use index ${name}`),
  });
};

const option = (
  h: H,
  options: {
    readonly icon: IconName;
    readonly title: ReadonlyArray<string | View.Content<EditorMessage>>;
    readonly query: string;
    readonly figures: ReadonlyArray<readonly [string, string]>;
    readonly note?: string | undefined;
    readonly action: View.Content<EditorMessage>;
  },
) =>
  h.section
    .class('db-option')
    .children(
      h.h3.class('db-option-title').children(Icon(h, options.icon), h.span.children([...options.title])),
      h.div.class('db-option-query mono').children(options.query),
      h.dl
        .class('db-option-figures')
        .children(
          options.figures.map(([term, value]) =>
            h.div.key(term).children(h.dt.children(term), h.dd.children(value)),
          ),
        ),
      options.note === undefined ? null : h.p.children(options.note),
      options.action,
    );
