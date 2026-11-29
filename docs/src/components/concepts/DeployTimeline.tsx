/**
 * One deploy, step by step, from `git push` to the route switch and the
 * health check (architecture/lifecycle.ts). Each step sits in the lane of
 * what runs it, so the line between them shows the deploy passing from
 * GitHub Actions to the CLI, the API, the deployer, the engine and the edge;
 * each links the code it happens in at the built commit
 * (src/generated/architecture.json).
 */
import { Badge } from '@ericminassian/platform-control-plane/ui/badge.tsx';
import { Button } from '@ericminassian/platform-control-plane/ui/button.tsx';
import { cn } from 'cn';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type CSSProperties, type KeyboardEvent, useId, useMemo, useRef, useState } from 'react';
import generated from '../../generated/architecture.json';
import { LIFECYCLE, type LifecycleStep, type Phase, PHASES } from '../architecture/lifecycle.ts';
import type { ArchitectureData } from '../architecture/model.ts';
import { Inline } from '../inline.tsx';
import { CodeLinks } from './details.tsx';
import { Wires, type WireSpec } from './wires.tsx';

const data = generated as unknown as ArchitectureData;
const LANES = Object.keys(PHASES) as Phase[];
const LAST = LIFECYCLE.length - 1;
/** The step after which users see the new deployment. */
const FLIP = LIFECYCLE.findIndex((s) => s.id === 'route');

function Detail({
  step,
  index,
  onGo,
  className,
}: {
  step: LifecycleStep;
  index: number;
  onGo: (i: number) => void;
  className?: string;
}) {
  const live = index < FLIP ? 'The live deployment, untouched' : 'This deployment';
  return (
    <section
      aria-label={`Step ${index + 1}: ${step.title}`}
      className={cn('arrive relative z-[1] grid gap-3 bg-background', className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-subtle">
          Step {index + 1} of {LIFECYCLE.length} · {PHASES[step.phase]}
        </p>
        <Badge variant={index < FLIP ? 'secondary' : 'info'}>Serving: {live}</Badge>
      </div>
      <h3 className="text-[15px] leading-6 font-semibold">{step.title}</h3>
      <p className="text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
        <Inline styled text={step.text} />
      </p>
      <CodeLinks links={data.refs[`deploy:${step.id}`] ?? []} />
      <div className="flex gap-2 pt-1">
        <Button variant="outline" size="sm" disabled={index === 0} onClick={() => onGo(index - 1)}>
          <ChevronLeft aria-hidden />
          Previous
        </Button>
        <Button variant="outline" size="sm" disabled={index === LAST} onClick={() => onGo(index + 1)}>
          Next
          <ChevronRight aria-hidden />
        </Button>
      </div>
    </section>
  );
}

export default function DeployTimeline() {
  const [current, setCurrent] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const labelId = useId();
  const step = LIFECYCLE[current]!;

  const go = (i: number, focus = false) => {
    const next = Math.min(LAST, Math.max(0, i));
    setCurrent(next);
    if (focus) list.current?.querySelectorAll<HTMLButtonElement>(':scope > li > button')[next]?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLOListElement>) => {
    const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (delta) {
      e.preventDefault();
      go(current + delta, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      go(e.key === 'Home' ? 0 : LAST, true);
    }
  };

  const wires = useMemo<WireSpec[]>(
    () =>
      LIFECYCLE.slice(1).map((s, i) => ({
        from: LIFECYCLE[i]!.id,
        to: s.id,
        state: i + 1 < current ? 'lit' : i + 1 === current ? 'active' : 'idle',
      })),
    [current],
  );

  return (
    <div className="not-prose @container my-8 overflow-hidden rounded-xl border bg-background">
      <div className="relative px-3 pt-4 pb-2 @xl:px-5 @xl:pt-5">
        <p id={labelId} className="sr-only">
          Deploy steps
        </p>
        {/* Lane names, beside the lanes on a wide screen. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-5 hidden px-5 @xl:grid"
          style={{ gridTemplateRows: `repeat(${LANES.length}, 2.25rem)` }}
        >
          {LANES.map((lane, i) => (
            <div
              key={lane}
              className={cn(
                'flex items-center border-t border-dashed text-[11.5px] text-subtle',
                i === LANES.length - 1 && 'border-b',
                step.phase === lane && 'font-medium text-foreground',
              )}
            >
              {PHASES[lane]}
            </div>
          ))}
        </div>
        <ol
          ref={list}
          aria-labelledby={labelId}
          onKeyDown={onKey}
          className="relative grid grid-cols-[minmax(0,1fr)] @xl:ml-[8.5rem] @xl:[grid-template-columns:repeat(var(--steps),minmax(0,1fr))] @xl:[grid-template-rows:repeat(var(--lanes),2.25rem)]"
          style={{ '--steps': LIFECYCLE.length, '--lanes': LANES.length } as CSSProperties}
        >
          {LIFECYCLE.map((s, i) => {
            const lane = LANES.indexOf(s.phase);
            const state = i < current ? 'done' : i === current ? 'current' : 'next';
            return (
              <li
                key={s.id}
                className="grid min-w-0 content-start @xl:h-9 @xl:[grid-column:var(--col)] @xl:[grid-row:var(--row)] @xl:place-items-center"
                style={{ '--col': i + 1, '--row': lane + 1, '--lane': lane } as CSSProperties}
              >
                <button
                  type="button"
                  tabIndex={i === current ? 0 : -1}
                  aria-current={i === current ? 'step' : undefined}
                  aria-label={`${i + 1}. ${s.title}, ${PHASES[s.phase]}`}
                  onClick={() => go(i)}
                  className="group/step flex cursor-default items-center gap-3 rounded-md py-1 text-left outline-hidden select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid @xl:rounded-full @xl:py-0"
                >
                  <span className="w-24 shrink-0 @xl:w-auto">
                    <span
                      data-node={s.id}
                      className={cn(
                        'relative z-[1] ml-[calc(var(--lane)*0.875rem)] grid size-6 place-items-center rounded-full border font-mono text-[11px] tabular-nums transition-colors @xl:ml-0',
                        state === 'done' && 'border-border-strong bg-accent text-foreground',
                        state === 'current' &&
                          'border-info bg-info text-background shadow-[0_0_0_3px_color-mix(in_oklab,var(--info)_25%,transparent)]',
                        state === 'next' &&
                          'border-border-strong bg-background text-subtle group-hover/step:border-foreground group-hover/step:text-foreground',
                      )}
                    >
                      {i + 1}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'grid min-w-0 @xl:sr-only',
                      state === 'current'
                        ? 'text-foreground'
                        : 'text-muted-foreground group-hover/step:text-foreground',
                    )}
                  >
                    <span className="text-[13.5px] leading-5 font-medium">{s.title}</span>
                    <span className="text-[11.5px] leading-4 text-subtle">{PHASES[s.phase]}</span>
                  </span>
                </button>
                {i === current && (
                  <Detail
                    step={s}
                    index={i}
                    onGo={(n) => go(n)}
                    className="my-2 rounded-lg border p-3 @xl:hidden"
                  />
                )}
              </li>
            );
          })}
          <Wires wires={wires} layout={current} />
        </ol>
      </div>
      <Detail step={step} index={current} onGo={(n) => go(n)} className="hidden border-t p-5 @xl:grid" />
    </div>
  );
}
