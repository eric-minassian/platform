/**
 * One trace as a waterfall: the request or job that started it, every call
 * it made nested under its caller on one time axis, what the selected span
 * carried beside it, and the trace's log lines below.
 */
import { useAtomValue } from '@effect/atom-react';
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE, type TelemetryEvent } from '@ericminassian/platform-core';
import { Link } from '@tanstack/react-router';
import {
  createWaterfallController,
  visibleWaterfallRows,
  Waterfall,
  WaterfallAxis,
  WaterfallBar,
  WaterfallCell,
  WaterfallColumnHeader,
  WaterfallHeaderRow,
  WaterfallIndicator,
  WaterfallMark,
  WaterfallRow,
  WaterfallRowHeader,
  WaterfallTick,
} from '@ui-sdk/react/waterfall';
import { AsyncResult, Atom } from 'effect/reactivity';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, ScrollText } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { ValueText, valueLabel } from '../../components/analytics/filters.tsx';
import { linearAxis, tickLabel } from '../../components/charts/axis.ts';
import { stackFrames } from '../../components/logs/stack.tsx';
import {
  BackLink,
  EmptyState,
  Fact,
  Facts,
  Loaded,
  Mono,
  PageHeader,
  Panel,
  StatusPill,
  StatusText,
  type Tone,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { toast } from '../../components/ui/overlays.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { Tip } from '../../components/ui/tooltip.tsx';
import { family } from '../../data/atoms.ts';
import { fmtMs, fmtNum, shortId } from '../../format.ts';
import { useStage } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { timeFormat } from '../../lib/time.ts';
import { layoutTrace, type TraceLayout, type TraceLine, type TraceSpan } from '../../lib/trace.ts';
import { cn } from '../../lib/utils.ts';
import { traceRoute } from '../../router.tsx';

/** How far either side of a moment of a trace its lines are looked for: a trace lasts minutes at most. */
const AROUND_MS = 30 * 60_000;

// A finished trace doesn't change, and each read runs a Logs Insights query over the stage's logs
// in its window: the week, when nothing says when the trace happened.
const traceQuery = family((k: { app: string; stage: string; trace: string; at?: number | undefined }) =>
  fresh(
    ApiClient.query('observe', 'trace', {
      params: { app: k.app, trace: k.trace },
      query:
        k.at === undefined
          ? { stage: k.stage, range: '7d' }
          : { stage: k.stage, from: String(k.at - AROUND_MS), to: String(k.at + AROUND_MS) },
      timeToLive,
    }),
    { staleTime: '10 minutes' },
  ),
);

/** The trace around `at`, or over the week when it isn't there (a link's moment may be off). */
const traceAtom = family((k: { app: string; stage: string; trace: string; at?: number | undefined }) => {
  const week = traceQuery({ app: k.app, stage: k.stage, trace: k.trace });
  if (k.at === undefined) return week;
  const near = traceQuery(k);
  return Atom.make((get) => {
    const result = get(near);
    return AsyncResult.isSuccess(result) && result.value.events.length === 0 ? get(week) : result;
  });
});

const copyId = (trace: string) =>
  void navigator.clipboard.writeText(trace).then(
    () => toast.success('Copied the trace id'),
    () => toast.error("Couldn't copy to the clipboard"),
  );

const toneOf = (s: TraceSpan): Tone => (s.failed ? 'bad' : 'ok');

/** How a span's status reads: a request's code, else OK or Failed. */
const statusWord = (s: TraceSpan) => (s.event.t === 'req' ? s.status : s.failed ? 'Failed' : 'OK');

const LEVEL_TEXT: Record<string, string> = {
  error: 'text-bad',
  warn: 'text-warn',
  info: 'text-muted-foreground',
  debug: 'text-subtle',
  page: 'text-info',
  event: 'text-foreground',
};

export function TracePage() {
  const { app, trace } = traceRoute.useParams();
  const { at } = traceRoute.useSearch();
  const stage = useStage();
  const result = useAtomValue(traceAtom({ app, stage, trace, at }));
  return (
    <>
      <BackLink to="/apps/$app/traces" params={{ app }}>
        Traces
      </BackLink>
      <Loaded result={result} loading={<TraceLoading />}>
        {(t) =>
          t.events.length === 0 ? (
            <>
              <PageHeader title={<Mono className="truncate text-xl">{trace}</Mono>} />
              <Panel>
                <EmptyState title="No events with this trace id in the last 7 days">
                  Check the stage (traces are per stage), or that the id is complete.
                </EmptyState>
              </Panel>
            </>
          ) : (
            <TraceView app={app} trace={trace} events={t.events} />
          )
        }
      </Loaded>
    </>
  );
}

/** Where a span's skeleton sits: its depth, and its bar's start and width in percent. */
const SKELETON_SPANS = [
  { depth: 0, name: 'w-40', start: 0, width: 100 },
  { depth: 1, name: 'w-28', start: 2, width: 26 },
  { depth: 1, name: 'w-32', start: 30, width: 34 },
  { depth: 2, name: 'w-24', start: 32, width: 14 },
  { depth: 2, name: 'w-20', start: 48, width: 15 },
  { depth: 1, name: 'w-28', start: 66, width: 32 },
];

const FACT_CELLS =
  'grid min-w-0 grid-cols-2 overflow-hidden rounded-xl border bg-card @min-[40rem]:grid-cols-4 [&>div]:-mt-px [&>div]:-ml-px [&>div]:border-t [&>div]:border-l';

/** The trace page's shape while it loads: its header, facts, waterfall and span panel. */
function TraceLoading() {
  return (
    <div aria-busy className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 pb-1">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex h-8 items-center gap-3">
            <Skeleton className="h-4 w-9" />
            <Skeleton className="h-6 w-64 max-w-[60%]" />
          </div>
          <Skeleton className="mt-2.5 h-4 w-72 max-w-full" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-7 w-18" />
          <Skeleton className="h-7 w-22" />
        </div>
      </div>
      <div className={FACT_CELLS}>
        {['Outcome', 'Duration', 'Started', 'Deployment'].map((label) => (
          <div key={label} className="flex min-w-0 flex-col gap-1 px-5 py-3.5">
            <span className="text-[13px] text-muted-foreground">{label}</span>
            <Skeleton className="my-0.5 h-4 w-20" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 items-start gap-4 @min-[56rem]:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-w-0 flex-col rounded-xl border bg-card pb-1">
          <div className="flex min-h-12 flex-col gap-1.5 px-5 pt-4 pb-2">
            <h2 className="text-[15px] font-semibold tracking-tight">Spans</h2>
            <Skeleton className="h-3.5 w-36" />
          </div>
          <div className="grid h-8 grid-cols-[minmax(0,2fr)_4.5rem_minmax(0,3fr)] items-center gap-x-3 border-b px-5 text-xs text-muted-foreground">
            <span>Span</span>
            <span className="text-right">Duration</span>
          </div>
          {SKELETON_SPANS.map((s) => (
            <div
              key={`${s.depth}-${s.start}`}
              className="grid h-8 grid-cols-[minmax(0,2fr)_4.5rem_minmax(0,3fr)] items-center gap-x-3 px-5"
            >
              <div className="min-w-0" style={{ paddingLeft: `${s.depth + 1.5}rem` }}>
                <Skeleton className={cn('h-3 max-w-full', s.name)} />
              </div>
              <Skeleton className="h-3 w-10 justify-self-end" />
              <div className="relative h-full">
                <Skeleton
                  className="absolute inset-y-2 rounded-[3px]"
                  style={{ left: `${s.start}%`, width: `${s.width}%` }}
                />
              </div>
            </div>
          ))}
        </div>
        <div className="flex min-w-0 flex-col gap-5 rounded-xl border bg-card px-5 pt-4 pb-5">
          <div className="flex min-h-8 items-start gap-3">
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-40 max-w-full" />
              <Skeleton className="h-3.5 w-16" />
            </div>
            <Skeleton className="h-5 w-12 rounded-full" />
          </div>
          <dl className="grid grid-cols-[6rem_1fr] gap-y-2.5 text-[13px]">
            {['Starts', 'Duration'].map((label) => (
              <div key={label} className="col-span-2 grid grid-cols-subgrid items-center">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>
                  <Skeleton className="h-3.5 w-14" />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
}

function TraceView({
  app,
  trace,
  events,
}: {
  app: string;
  trace: string;
  events: readonly TelemetryEvent[];
}) {
  const { utc } = usePrefs();
  const layout = useMemo(() => layoutTrace(events), [events]);
  const root = layout.root;
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  const [selected, setSelected] = useState(root?.value ?? null);
  const span = (selected ? layout.byValue.get(selected) : undefined) ?? root;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={
          root ? (
            <>
              <span className="shrink-0 font-mono text-base font-medium text-subtle">{root.op}</span>
              <span className="min-w-0 truncate font-mono text-xl">{root.name}</span>
            </>
          ) : (
            <Mono className="truncate text-xl">{trace}</Mono>
          )
        }
        description={
          <>
            Trace <Mono className="text-foreground">{trace}</Mono>
          </>
        }
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              render={
                <Link
                  to="/apps/$app/logs"
                  params={{ app }}
                  search={(prev) => ({ ...prev, f: { trace }, range: '7d', from: undefined, to: undefined })}
                />
              }
            >
              <ScrollText />
              Logs
            </Button>
            <Button variant="outline" size="sm" onClick={() => copyId(trace)}>
              <Copy />
              Copy id
            </Button>
          </>
        }
      />

      <dl className={FACT_CELLS}>
        <HeaderFact label="Outcome">
          {root ? (
            <StatusText tone={toneOf(root)}>
              {root.event.t === 'req' ? `${root.status}${root.failed ? ' error' : ''}` : statusWord(root)}
            </StatusText>
          ) : (
            '—'
          )}
        </HeaderFact>
        <HeaderFact label="Duration">
          <span className="tabular">{fmtMs(root?.duration ?? layout.total)}</span>
        </HeaderFact>
        <HeaderFact label="Started">
          <span className="tabular">{when(layout.t0)}</span>
        </HeaderFact>
        <HeaderFact label="Deployment">
          {root ? (
            <Link
              to="/apps/$app/deployments/$deployment"
              params={{ app, deployment: root.event.rev }}
              className="rounded-sm font-mono text-[13px] hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              {shortId(root.event.rev)}
            </Link>
          ) : (
            '—'
          )}
        </HeaderFact>
      </dl>

      <div className="grid grid-cols-1 items-start gap-4 @min-[56rem]:grid-cols-[minmax(0,1fr)_24rem]">
        <SpanWaterfall layout={layout} selected={span?.value ?? null} onSelect={setSelected} />
        {span && <SpanDetails app={app} layout={layout} span={span} />}
      </div>

      {layout.lines.length > 0 && <TraceLines layout={layout} />}
    </div>
  );
}

function HeaderFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-5 py-3.5">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-sm font-medium">{children}</dd>
    </div>
  );
}

const tickMs = tickLabel(fmtMs);

function SpanWaterfall({
  layout,
  selected,
  onSelect,
}: {
  layout: TraceLayout;
  selected: string | null;
  onSelect: (value: string) => void;
}) {
  const branches = useMemo(
    () => [...layout.byValue.values()].filter((s) => s.children).map((s) => s.value),
    [layout],
  );
  const [controller] = useState(() => createWaterfallController());
  // Round ticks over the whole trace: the axis runs on to the first one at or past its end.
  const axis = useMemo(() => linearAxis(layout.total, { intervals: 4 }), [layout.total]);
  const range: [number, number] = [axis.domain[0], axis.domain[1]];
  // Traces are short enough to open whole.
  const [expanded, setExpanded] = useState(branches);
  const rows = visibleWaterfallRows(layout.spans, expanded);
  const errors = layout.lines.filter((l) => l.event.t === 'err');
  const spanCount = layout.byValue.size;
  const kept = [...layout.byValue.values()].some((s) => s.event.t === 'span');
  const unrecorded = layout.root?.unrecorded;
  // A page view and the requests its page made are always written; the note is about a call's own spans.
  const view = layout.root?.event.t === 'view';

  return (
    <Panel
      flush
      title="Spans"
      description={`${fmtNum(spanCount)} ${spanCount === 1 ? 'span' : 'spans'} over ${fmtMs(layout.total)}`}
      actions={
        branches.length > 0 && (
          <>
            <Tip label="Expand all">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Expand all spans"
                onClick={() => controller.expandAll()}
              >
                <ChevronsUpDown />
              </Button>
            </Tip>
            <Tip label="Collapse all">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Collapse all spans"
                onClick={() => controller.collapseAll()}
              >
                <ChevronsDownUp />
              </Button>
            </Tip>
          </>
        )
      }
      footer={
        !kept && !view ? (
          <span>
            This trace&rsquo;s spans were not kept
            {unrecorded
              ? ` (${fmtNum(unrecorded.calls)} ${unrecorded.calls === 1 ? 'call' : 'calls'}, ${fmtMs(unrecorded.ms)})`
              : ''}
            . Spans are kept for failures, for requests and jobs taking {SLOW_TRACE_MS / 1000}s or longer, and
            for 1 in {Math.round(1 / TRACE_SAMPLE_RATE)} traces.
          </span>
        ) : undefined
      }
    >
      <div className="overflow-x-auto">
        <Waterfall
          aria-label="Spans of this trace"
          items={layout.spans}
          range={range}
          controller={controller}
          expanded={expanded}
          onExpandedChange={setExpanded}
          value={selected}
          onValueChange={(next) => next !== null && onSelect(next)}
          format={fmtMs}
          getBarLabel={(item, { start, duration }) => {
            const s = layout.byValue.get(item.value);
            return `${s ? statusWord(s) : ''}, starts at ${start}, takes ${duration}`;
          }}
          className="relative grid min-w-[40rem] grid-cols-[minmax(13rem,2fr)_4.5rem_minmax(0,3fr)] overflow-hidden text-[13px]"
        >
          <WaterfallHeaderRow className="col-span-full grid h-8 grid-cols-subgrid items-center gap-x-3 border-b px-5 text-xs text-muted-foreground">
            <WaterfallColumnHeader>Span</WaterfallColumnHeader>
            <WaterfallColumnHeader className="text-right">Duration</WaterfallColumnHeader>
            <WaterfallColumnHeader aria-label="Timeline" className="relative h-full">
              <WaterfallAxis className="absolute inset-0">
                {() =>
                  axis.ticks.map((time) => (
                    // A zero-width anchor at the tick's time holds its gridline; the label centers on it,
                    // except at the ends, where it stays inside the column.
                    <WaterfallTick
                      key={time}
                      time={time}
                      className="group/tick absolute inset-y-0 start-(--waterfall-tick) w-0 after:absolute after:start-0 after:top-full after:h-[200vh] after:w-px after:bg-(--chart-grid)"
                    >
                      <span className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-[11px] whitespace-nowrap text-subtle tabular group-first/tick:translate-x-0 group-last/tick:-translate-x-full">
                        {tickMs(time)}
                      </span>
                    </WaterfallTick>
                  ))
                }
              </WaterfallAxis>
              {errors.map((e) => (
                <WaterfallMark
                  key={e.key}
                  time={e.at}
                  aria-hidden
                  title={e.text}
                  className="pointer-events-none absolute start-(--waterfall-mark) top-1/2 h-[200vh] w-px bg-bad-mark/70 data-outside:hidden"
                />
              ))}
            </WaterfallColumnHeader>
          </WaterfallHeaderRow>
          {rows.map(({ item }) => {
            const s = layout.byValue.get(item.value)!;
            return (
              <WaterfallRow
                key={item.value}
                value={item.value}
                className="col-span-full grid h-8 cursor-default grid-cols-subgrid items-center gap-x-3 px-5 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid data-selected:bg-accent"
              >
                <WaterfallRowHeader className="flex min-w-0 items-center gap-1.5 ps-[calc((var(--waterfall-level)_-_1)*1rem)] focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid">
                  {s.children ? (
                    <WaterfallIndicator className="grid size-5 shrink-0 place-items-center rounded text-subtle hover:bg-active hover:text-foreground data-expanded:[&>svg]:rotate-90">
                      <ChevronRight
                        aria-hidden
                        className="size-3.5 transition-transform motion-reduce:transition-none"
                      />
                    </WaterfallIndicator>
                  ) : (
                    <span aria-hidden className="size-5 shrink-0" />
                  )}
                  <span
                    className={cn(
                      'shrink-0 font-mono text-[11.5px]',
                      s.failed ? 'text-bad' : s.depth === 0 ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {s.op}
                  </span>
                  <span className="truncate">{s.name}</span>
                </WaterfallRowHeader>
                <WaterfallCell className="text-right font-mono text-[12px] text-muted-foreground tabular focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid">
                  {fmtMs(s.duration)}
                </WaterfallCell>
                <WaterfallBar
                  data-failed={s.failed || undefined}
                  className="relative h-full before:absolute before:inset-y-2 before:start-(--waterfall-start) before:w-[max(2px,var(--waterfall-size))] before:rounded-[3px] before:bg-(--chart-1) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid data-failed:before:bg-bad-mark"
                />
              </WaterfallRow>
            );
          })}
        </Waterfall>
      </div>
    </Panel>
  );
}

/** Fields every event has, or that the span's facts already show. */
const SHOWN = new Set([
  '_p',
  'app',
  'stage',
  'trace',
  'span',
  'parent',
  't',
  'ts',
  'dur',
  'start',
  'rev',
  'stack',
]);
const SHOWN_BY_KIND: Record<TraceSpan['event']['t'], readonly string[]> = {
  req: ['method', 'route', 'status', 'calls', 'callMs'],
  job: ['kind', 'name', 'status', 'calls', 'callMs'],
  span: ['op', 'name', 'status'],
  // Its facts say these in words (`ViewFacts`); the rest are the ingest's own bookkeeping.
  view: [
    'path',
    'route',
    'view',
    'sid',
    'n',
    'ref',
    'ch',
    'us',
    'um',
    'uc',
    'country',
    'dev',
    'br',
    'os',
    'sw',
    'user',
    'ttfb',
    'fcp',
    'vis',
    'entry',
    'nv',
    'nu',
    'sb',
    'unb',
  ],
};

const ROOT_KIND: Record<TraceSpan['event']['t'], string> = {
  req: 'Request',
  job: 'Job',
  span: 'Call',
  view: 'Page view',
};

function attributesOf(s: TraceSpan): Array<[string, string]> {
  const skip = new Set([...SHOWN, ...SHOWN_BY_KIND[s.event.t]]);
  return Object.entries(s.event)
    .filter(([k, v]) => !skip.has(k) && v !== undefined)
    .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
}

function SpanDetails({ app, layout, span }: { app: string; layout: TraceLayout; span: TraceSpan }) {
  const parent = span.event.parent ? layout.byValue.get(span.event.parent) : undefined;
  const attributes = attributesOf(span);
  const errors = layout.lines.filter((l) => l.span === span.value && l.event.t === 'err');
  const logs = layout.lines.filter((l) => l.span === span.value && l.event.t !== 'err').length;
  return (
    <Panel
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-xs font-medium text-subtle">{span.op}</span>
          <span className="truncate">{span.name || span.op}</span>
        </span>
      }
      description={span.depth === 0 ? ROOT_KIND[span.event.t] : `In ${parent?.label ?? 'its caller'}`}
      actions={<StatusPill tone={toneOf(span)}>{statusWord(span)}</StatusPill>}
      className="@min-[56rem]:sticky @min-[56rem]:top-4"
    >
      <div className="flex flex-col gap-5">
        <Facts className="grid-cols-[6rem_1fr] gap-y-2 text-[13px]">
          <Fact label="Starts">
            <span className="tabular">+{fmtMs(span.start)}</span>
          </Fact>
          <Fact label="Duration">
            <span className="tabular">{fmtMs(span.duration)}</span>
          </Fact>
          {span.unrecorded && (
            <Fact label="Not kept">
              <span className="tabular">
                {fmtNum(span.unrecorded.calls)} {span.unrecorded.calls === 1 ? 'call' : 'calls'},{' '}
                {fmtMs(span.unrecorded.ms)}
              </span>
            </Fact>
          )}
          {logs > 0 && (
            <Fact label="Logs">
              <span className="tabular">
                {fmtNum(logs)} {logs === 1 ? 'line' : 'lines'}
              </span>
            </Fact>
          )}
          {span.event.t === 'view' && <ViewFacts app={app} view={span.event} />}
          {span.event.span && (
            <Fact label="Span id">
              <Mono className="text-[12px] break-all">{span.event.span}</Mono>
            </Fact>
          )}
        </Facts>

        {attributes.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">Attributes</h3>
            <dl className="grid grid-cols-[6rem_1fr] rounded-lg border font-mono text-[12px]">
              {attributes.map(([k, v]) => (
                <div key={k} className="col-span-2 grid grid-cols-subgrid border-b px-3 py-1.5 last:border-0">
                  <dt className="truncate text-muted-foreground">{k}</dt>
                  <dd className="min-w-0 break-all">{v}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        {errors.map((line) => (
          <ErrorDetail key={line.key} line={line} />
        ))}
      </div>
    </Panel>
  );
}

/** A page view's facts in words: its page, session, where it came from and on what, and its paint times. */
function ViewFacts({ app, view: e }: { app: string; view: Extract<TraceSpan['event'], { t: 'view' }> }) {
  const campaign = [e.us, e.um, e.uc].filter(Boolean).join(' / ');
  const device = [e.dev && valueLabel('device', e.dev), e.br, e.os].filter(Boolean).join(' · ');
  const paint = [
    e.ttfb !== undefined && `TTFB ${fmtMs(e.ttfb)}`,
    e.fcp !== undefined && `FCP ${fmtMs(e.fcp)}`,
  ].filter(Boolean);
  return (
    <>
      <Fact label="Page">
        <Mono className="text-[12px] break-all">{e.path}</Mono>
      </Fact>
      {e.sid && (
        <Fact label="Session">
          <Link
            to="/apps/$app/sessions/$sid"
            params={{ app, sid: e.sid }}
            search={(prev) => ({ ...prev, at: e.ts })}
            className="rounded-sm font-mono text-[12px] outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
          >
            {e.sid}
          </Link>
          <span className="text-muted-foreground">
            {' '}
            · {e.n === 1 ? 'its first page' : `page ${fmtNum(e.n)}`}
          </span>
        </Fact>
      )}
      <Fact label="Came from">
        {e.ref ? <Mono className="text-[12px] break-all">{e.ref}</Mono> : valueLabel('channel', e.ch)}
      </Fact>
      {campaign && <Fact label="Campaign">{campaign}</Fact>}
      {e.country && (
        <Fact label="Where">
          <ValueText dim="country" value={e.country} />
        </Fact>
      )}
      {device && (
        <Fact label="Device">
          {device}
          {e.sw !== undefined && <span className="text-muted-foreground"> · {Math.round(e.sw)}px wide</span>}
        </Fact>
      )}
      <Fact label="User">
        {e.user ? <Mono className="text-[12px] break-all">{e.user}</Mono> : 'Anonymous'}
      </Fact>
      {paint.length > 0 && (
        <Fact label="First paint">
          <span className="tabular">{paint.join(' · ')}</span>
        </Fact>
      )}
    </>
  );
}

function ErrorDetail({ line }: { line: TraceLine }) {
  if (line.event.t !== 'err') return null;
  const e = line.event;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">
        Error at <span className="tabular">+{fmtMs(line.at)}</span>
      </h3>
      <div className="overflow-hidden rounded-lg border border-bad-mark/30">
        <p className="bg-bad-mark/8 px-3 py-2 text-[13px] break-words text-bad">
          <span className="font-medium">{e.name}</span>: {e.message}
        </p>
        {e.stack && (
          <pre className="border-t border-bad-mark/20 bg-muted px-3 py-2.5 font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
            {stackFrames(e.stack)
              .slice(1)
              .map(({ key, frame, own }) => (
                <span key={key} className={cn('block', own ? 'text-foreground' : 'text-subtle')}>
                  {frame.trim()}
                </span>
              ))}
          </pre>
        )}
      </div>
    </section>
  );
}

const LOG_BASE = new Set(['_p', 't', 'ts', 'app', 'stage', 'rev', 'trace', 'span', 'parent', 'level', 'msg']);

/** A log line's own fields, after its level and message. */
function fieldsOf(line: TraceLine): string | undefined {
  if (line.event.t !== 'log') return undefined;
  const rest = Object.fromEntries(Object.entries(line.event).filter(([k]) => !LOG_BASE.has(k)));
  return Object.keys(rest).length ? JSON.stringify(rest) : undefined;
}

function TraceLines({ layout }: { layout: TraceLayout }) {
  return (
    <Panel
      flush
      title="Logs"
      description="Lines written during the trace, with the span they were written in"
    >
      <ul aria-label="Log lines in this trace" className="font-mono text-[12px]">
        {layout.lines.map((l) => {
          const fields = fieldsOf(l);
          const owner = l.span ? layout.byValue.get(l.span) : undefined;
          return (
            <li
              key={l.key}
              className="grid grid-cols-[5rem_3.5rem_minmax(0,1fr)] gap-x-3 border-b px-5 py-1.5 last:border-0 @min-[40rem]:grid-cols-[5rem_3.5rem_minmax(0,1fr)_minmax(0,14rem)]"
            >
              <span className="text-muted-foreground tabular">+{fmtMs(l.at)}</span>
              <span className={LEVEL_TEXT[l.level] ?? 'text-muted-foreground'}>{l.level}</span>
              <span className="min-w-0 break-words">
                {l.text}
                {fields && <span className="text-subtle"> {fields}</span>}
              </span>
              <span className="hidden truncate text-right text-subtle @min-[40rem]:block">
                {owner?.label}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
