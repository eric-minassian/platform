/**
 * One request's telemetry: the lines its server writes, and what the platform
 * makes of them (a log row each, rollup rows, a trace). Toggle how the
 * request went to see when its spans are written. Every answer was made by
 * the platform's own code at build time (TelemetryLine.astro).
 */
import {
  CollapsiblePanel,
  Collapsible,
  CollapsibleTrigger,
} from '@ericminassian/platform-control-plane/ui/collapsible.tsx';
import { Label } from '@ericminassian/platform-control-plane/ui/label.tsx';
import { Switch } from '@ericminassian/platform-control-plane/ui/switch.tsx';
import {
  LATENCY_BUCKETS_MS,
  SLOW_TRACE_MS,
  TRACE_SAMPLE_RATE,
  traceSampled,
} from '@ericminassian/platform-core';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Breakable, Controls, Figure, PanelTitle } from './readout.tsx';
import { type Packed, unpack } from './string-table.ts';
import { caseKey, type TelemetryCase, type TelemetryReadout } from './telemetry-cases.ts';

const ONE_IN = Math.round(1 / TRACE_SAMPLE_RATE);
const ms = (v: string | number) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 1 })} ms`;

/** A latency bucket's counter (`l3`) as what it counts. */
function counterLabel(name: string): string {
  const bucket = /^l(\d+)$/.exec(name);
  if (!bucket) return name;
  const upper = LATENCY_BUCKETS_MS[Number(bucket[1])];
  return upper === undefined
    ? `${name} (over ${ms(LATENCY_BUCKETS_MS.at(-1)!)})`
    : `${name} (≤ ${ms(upper)})`;
}

function Toggle({
  id,
  checked,
  onChange,
  children,
}: {
  id: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <Switch id={id} size="sm" checked={checked} onCheckedChange={onChange} />
      <Label htmlFor={id} className="font-normal">
        {children}
      </Label>
    </div>
  );
}

function Waterfall({ c }: { c: TelemetryReadout }) {
  const total = Math.max(Number(c.root.dur), 1);
  const pct = (v: string) => `${(Number(v) / total) * 100}%`;
  const failed = Number(c.root.status) >= 500;
  const note = c.printed
    .split('\n')
    .find((l) => l.includes('not recorded'))
    ?.trim();
  return (
    <div className="mt-2 grid gap-1.5 font-mono text-[12px]">
      <Row label={`PATCH /api/todos/:id ${c.root.status}`} dur={c.root.dur}>
        <span
          className={cn(
            'absolute inset-y-0 left-0 w-full rounded-[3px]',
            failed ? 'bg-bad-mark/70' : 'bg-(--chart-1)',
          )}
        />
      </Row>
      {c.spans.map((s) => (
        <Row key={s.op + s.start} label={`${s.op} ${s.name}`} dur={s.dur} indent>
          <span
            className={cn(
              'absolute inset-y-0 min-w-[3px] rounded-[3px]',
              s.status === 'error' ? 'bg-bad-mark/70' : 'bg-(--chart-1)/45',
            )}
            style={{ left: pct(s.start), width: pct(s.dur) }}
          />
        </Row>
      ))}
      {note && <p className="mt-1 pl-3 font-sans text-[12.5px] text-muted-foreground">{note}</p>}
    </div>
  );
}

function Row({
  label,
  dur,
  indent,
  children,
}: {
  label: string;
  dur: string;
  indent?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)_4.5rem] items-center gap-2 max-sm:grid-cols-[minmax(0,1fr)_4.5rem]">
      <span className={cn('truncate', indent && 'pl-3 text-muted-foreground')}>{label}</span>
      <span className="relative h-3 max-sm:col-span-2 max-sm:row-start-2">{children}</span>
      <span className="text-right text-muted-foreground tabular max-sm:col-start-2 max-sm:row-start-1">
        {ms(dur)}
      </span>
    </div>
  );
}

export default function TelemetryLineView({
  logGroup,
  cases,
}: {
  logGroup: string;
  cases: Packed<Record<string, TelemetryReadout>>;
}) {
  const all = useMemo(() => unpack(cases), [cases]);
  const id = useId();
  const [how, setHow] = useState<TelemetryCase>({ failed: false, slow: false, sampled: false });
  const c = all[caseKey(how)]!;
  const written = c.spans.length > 0;
  const because = [
    how.failed && 'it failed',
    how.slow && `it took ${SLOW_TRACE_MS / 1000} s or longer`,
    how.sampled && `its trace is one of 1 in ${ONE_IN}`,
  ].filter(Boolean);
  const bytes = c.lines.reduce((n, l) => n + new TextEncoder().encode(`${l.json}\n`).length, 0);
  const minuteRows = c.rollups.filter((r) => r.pk.endsWith('#1m'));

  return (
    <Figure label="One request's telemetry and what the platform makes of it">
      <Controls className="gap-x-5">
        <Toggle id={`${id}-failed`} checked={how.failed} onChange={(failed) => setHow({ ...how, failed })}>
          It answers 500
        </Toggle>
        <Toggle id={`${id}-slow`} checked={how.slow} onChange={(slow) => setHow({ ...how, slow })}>
          It takes over a second
        </Toggle>
        <Toggle
          id={`${id}-sampled`}
          checked={how.sampled}
          onChange={(sampled) => setHow({ ...how, sampled })}
        >
          Its trace is sampled
        </Toggle>
      </Controls>

      <div className="border-b px-4 py-3" aria-live="polite">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className={cn(
              'inline-flex h-5 items-center rounded-full px-2 text-xs font-medium',
              written ? 'bg-info-mark/12 text-info' : 'bg-accent text-muted-foreground',
            )}
          >
            {written ? 'Spans written' : 'Spans counted, not written'}
          </span>
          <span className="text-[13px] text-muted-foreground">
            {written
              ? `because ${because.join(' and ')}.`
              : `Its line says how many calls it made and how long they took (calls, callMs).`}
          </span>
        </p>
        <p className="mt-1.5 font-mono text-xs text-subtle [overflow-wrap:anywhere]">
          traceSampled("{c.trace}") → {String(traceSampled(c.trace))}
        </p>
      </div>

      <section className="border-b p-4" aria-label="Standard output">
        <PanelTitle>What the server writes to stdout</PanelTitle>
        <ol className="mt-2 grid gap-1.5">
          {c.lines.map((l, i) => (
            <li
              key={i}
              className="grid grid-cols-[2.75rem_minmax(0,1fr)] gap-2 rounded-md border bg-muted px-2.5 py-1.5"
            >
              <span
                className={cn(
                  'font-mono text-[11.5px] font-medium',
                  l.kind === 'err'
                    ? 'text-bad'
                    : l.kind === 'req'
                      ? 'text-foreground'
                      : 'text-muted-foreground',
                )}
              >
                {l.kind}
              </span>
              <span className="min-w-0 font-mono text-[11.5px] leading-snug [overflow-wrap:anywhere] text-muted-foreground">
                {l.json}
              </span>
            </li>
          ))}
        </ol>
        <p className="mt-2 text-xs text-muted-foreground tabular">
          {c.lines.length} {c.lines.length === 1 ? 'line' : 'lines'}, {bytes.toLocaleString('en-US')} bytes,
          to <span className="font-mono">{logGroup}</span>.{' '}
          {c.lines
            .filter((l) => l.forwarded)
            .map((l) => l.kind)
            .join(' and ')}{' '}
          {c.lines.filter((l) => l.forwarded).length === 1 ? 'goes' : 'go'} on to the telemetry processor.
        </p>
      </section>

      <div className="divide-y">
        <section className="p-4" aria-label="Log rows">
          <PanelTitle>Log rows: the console's Logs, plat logs</PanelTitle>
          <ul className="mt-2 grid gap-1">
            {c.logs.map((r, i) => (
              <li
                key={i}
                className="grid grid-cols-[6.5rem_3rem_minmax(0,1fr)] gap-2 font-mono text-[12px] max-sm:grid-cols-[3rem_minmax(0,1fr)]"
              >
                <span className="text-subtle tabular max-sm:hidden">{r.time}</span>
                <span className={r.level === 'error' ? 'text-bad' : 'text-muted-foreground'}>{r.level}</span>
                <span className="min-w-0 truncate" title={r.message}>
                  {r.message}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="p-4" aria-label="Rollups">
          <PanelTitle>Rollups: the console's Metrics, plat metrics, alert rules</PanelTitle>
          <ul className="mt-2 grid gap-2">
            {minuteRows.map((r) => (
              <li key={r.pk + r.sk} className="rounded-md border px-2.5 py-1.5 font-mono text-[12px]">
                <span className="block [overflow-wrap:anywhere]">
                  <Breakable text={`${r.pk}  ${r.sk}`} />
                </span>
                <span className="mt-0.5 flex flex-wrap gap-x-3 text-muted-foreground">
                  {Object.entries(JSON.parse(r.add) as Record<string, number>).map(([k, v]) => (
                    <span key={k}>
                      {counterLabel(k)} +{v}
                    </span>
                  ))}
                </span>
              </li>
            ))}
            {c.errors.map((g) => (
              <li key={g.sk} className="rounded-md border px-2.5 py-1.5 font-mono text-[12px]">
                <span className="block [overflow-wrap:anywhere]">
                  {g.pk} {g.sk}
                </span>
                <span className="mt-0.5 block font-sans text-muted-foreground">
                  An error group for {g.name}, counted by fingerprint.
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">
            And the same rows by the hour and the day: {c.rollups.length} rollup rows in all.
          </p>
        </section>

        <section className="p-4" aria-label="Trace">
          <PanelTitle>Its trace: the console's Traces, plat traces</PanelTitle>
          <Waterfall c={c} />
          <Collapsible>
            <CollapsibleTrigger className="group mt-3 inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground outline-hidden hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              <ChevronRight
                aria-hidden
                className="size-3.5 transition-transform group-data-open:rotate-90 motion-reduce:transition-none"
              />
              As plat traces prints it
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="mt-2 overflow-x-auto rounded-lg border bg-muted px-3 py-2.5 font-mono text-[12px] leading-relaxed whitespace-pre">
                {c.printed}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </section>
      </div>
    </Figure>
  );
}
