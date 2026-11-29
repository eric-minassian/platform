/**
 * Define a collection's keys and see the item `put` writes to the stage's one
 * table, and the Query each `query` sends. The answers are the SDK's own
 * (`createKeyMapper`), computed at build time by CollectionKeys.astro.
 */
import { Label } from '@ericminassian/platform-control-plane/ui/label.tsx';
import { Segmented } from '@ericminassian/platform-control-plane/ui/segmented.tsx';
import { Switch } from '@ericminassian/platform-control-plane/ui/switch.tsx';
import { useId, useMemo, useState } from 'react';
import {
  type Choice,
  choiceKey,
  COLLECTION,
  collectionOptions,
  DOC,
  INDEX_NAMES,
  type IndexName,
  type Outcome,
  PARTITIONS,
  type Slot,
  SLOTS,
  SORTS,
} from './collection-keys.ts';
import { Breakable, Control, Controls, Figure, PanelTitle } from './readout.tsx';
import { type Packed, unpack } from './string-table.ts';

const fieldsLabel = (fields: readonly string[]) => (fields.length ? fields.join(' + ') : 'None');
const PARTITION_OPTIONS = PARTITIONS.map((p, i) => ({ value: String(i), label: fieldsLabel(p) }));
const SORT_OPTIONS = SORTS.map((s, i) => ({ value: String(i), label: fieldsLabel(s) }));
const SLOT_OPTIONS = SLOTS.map((s) => ({ value: String(s), label: s === 0 ? 'Off' : `Slot ${s}` }));

/** `db.collection(...)` as app code writes it for a choice. */
function definition(c: Choice): string {
  const o = collectionOptions(c);
  const v = (x: string | readonly string[]) =>
    typeof x === 'string' ? `'${x}'` : `[${x.map((f) => `'${f}'`).join(', ')}]`;
  const lines = [
    `const todos = db.collection('${COLLECTION}', {`,
    '  schema: Todo,',
    `  partition: ${v(o.partition)},`,
  ];
  if (o.sort) lines.push(`  sort: ${v(o.sort)},`);
  if (o.indexes) {
    lines.push('  indexes: {');
    for (const [name, ix] of Object.entries(o.indexes)) {
      const sort = 'sort' in ix && ix.sort !== undefined ? `, sort: ${v(ix.sort)}` : '';
      lines.push(`    ${name}: { slot: ${ix.slot}, partition: ${v(ix.partition)}${sort} },`);
    }
    lines.push('  },');
  }
  if (o.ttl) lines.push(`  ttl: '${o.ttl}',`);
  lines.push('});');
  return lines.join('\n');
}

/** What each attribute the SDK adds is for. */
function noteFor(attr: string, c: Choice): string {
  const slot = /^gsi(\d)(pk|sk)$/.exec(attr);
  if (slot) {
    const name = INDEX_NAMES.find((n) => String(c.slots[n]) === slot[1]);
    return slot[2] === 'pk'
      ? `${name}: collection, index and its partition values`
      : `${name}: its sort values, or #`;
  }
  switch (attr) {
    case 'pk':
      return 'Collection, then the partition values, joined by #';
    case 'sk':
      return 'The sort values, or # without a sort key';
    case '_c':
      return 'The collection';
    case '_ttl':
      return 'Copied from expiresAt: DynamoDB deletes the item after this time';
    default:
      return '';
  }
}

/** `outcomes`: every choice's `Outcome` by `choiceKey`, packed (string-table.ts). */
export default function CollectionKeysView({
  table,
  outcomes,
}: {
  table: string;
  outcomes: Packed<Record<string, Outcome>>;
}) {
  const all = useMemo(() => unpack(outcomes), [outcomes]);
  const id = useId();
  const [partition, setPartition] = useState(0);
  const [sort, setSort] = useState(2);
  const [slots, setSlots] = useState<Record<IndexName, Slot>>({ byOwner: 1, byStatus: 0 });
  const [ttl, setTtl] = useState(true);
  const choice: Choice = { partition, sort, slots, ttl };
  const outcome = all[choiceKey(choice)];

  return (
    <Figure label="How a collection's documents map onto the stage's table">
      <Controls className="grid grid-cols-1 items-start gap-x-6 sm:grid-cols-2">
        <Control label="Partition key" labelId={`${id}-partition`}>
          <Segmented
            label="Partition key"
            value={String(partition)}
            onChange={(v) => setPartition(Number(v))}
            options={PARTITION_OPTIONS}
            className="w-fit"
          />
        </Control>
        <Control label="Sort key" labelId={`${id}-sort`}>
          <Segmented
            label="Sort key"
            value={String(sort)}
            onChange={(v) => setSort(Number(v))}
            options={SORT_OPTIONS}
            className="w-fit"
          />
        </Control>
        {INDEX_NAMES.map((name) => (
          <Control key={name} label={`Index ${name}`}>
            <Segmented
              label={`Index ${name}`}
              value={String(slots[name])}
              onChange={(v) => setSlots({ ...slots, [name]: Number(v) as Slot })}
              options={SLOT_OPTIONS}
              className="w-fit"
            />
          </Control>
        ))}
        <div className="flex items-center gap-2 sm:col-span-2">
          <Switch id={`${id}-ttl`} size="sm" checked={ttl} onCheckedChange={setTtl} />
          <Label htmlFor={`${id}-ttl`} className="font-normal">
            Expire documents at <span className="font-mono text-[12.5px]">expiresAt</span>
          </Label>
        </div>
      </Controls>

      <div className="divide-y">
        <div className="min-w-0 p-4">
          <PanelTitle>The collection, in app code</PanelTitle>
          {/* Not a <pre>: the site gives every `.prose pre` a copy button, which hydration would trip on. */}
          <div className="mt-2 overflow-x-auto rounded-lg border bg-muted px-3 py-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre">
            {definition(choice)}
          </div>
        </div>
        <div className="min-w-0 p-4">
          <span className="sr-only" aria-live="polite">
            {outcome && 'added' in outcome
              ? outcome.added
                  .filter(([attr]) => attr === 'pk' || attr === 'sk')
                  .map(([attr, value]) => `${attr} ${value}`)
                  .join(', ')
              : outcome?.error}
          </span>
          {outcome && 'added' in outcome ? (
            <>
              <PanelTitle>
                The item <span className="font-mono">todos.put(todo)</span> writes to{' '}
                <span className="font-mono">{table}</span>
              </PanelTitle>
              <dl className="mt-2 divide-y rounded-lg border font-mono text-[12.5px]">
                {outcome.added.map(([attr, value]) => (
                  <div
                    key={attr}
                    className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 px-3 py-1.5 sm:grid-cols-[4.5rem_minmax(0,1fr)_minmax(0,1fr)]"
                  >
                    <dt className="font-medium">{attr}</dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">
                      <Breakable text={value} />
                    </dd>
                    <dd className="col-start-2 font-sans text-xs text-subtle sm:col-start-3 sm:pt-px">
                      {noteFor(attr, choice)}
                    </dd>
                  </div>
                ))}
                {Object.entries(DOC).map(([field, value]) => (
                  <div
                    key={field}
                    className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 px-3 py-1 text-muted-foreground"
                  >
                    <dt>{field}</dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">{JSON.stringify(value)}</dd>
                  </div>
                ))}
              </dl>
              <PanelTitle className="mt-4">What each query reads</PanelTitle>
              <ul className="mt-2 grid gap-2">
                {outcome.queries.map((q) => (
                  <li key={q.call} className="rounded-lg border px-3 py-2 font-mono text-[12.5px]">
                    <span className="block [overflow-wrap:anywhere]">{q.call}</span>
                    <span className="mt-0.5 block text-muted-foreground [overflow-wrap:anywhere]">
                      → Query{q.index ? ` ${q.index}` : ''} where <Breakable text={q.condition} />
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : outcome ? (
            <>
              <PanelTitle>The SDK refuses this collection</PanelTitle>
              <p className="mt-2 rounded-lg border border-bad/30 bg-bad-mark/8 px-3 py-2 font-mono text-[12.5px] text-bad">
                {outcome.error}
              </p>
              <p className="mt-2 text-[13px] text-muted-foreground">
                Each slot is one of the table's three secondary indexes, shared by every collection, so one
                collection can use a slot once.
              </p>
            </>
          ) : null}
        </div>
      </div>
    </Figure>
  );
}
