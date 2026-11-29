/**
 * A job that fails, run with the platform's own rules from core's jobs.ts:
 * `DEFAULT_ATTEMPTS` and `MAX_ATTEMPTS`, the backoff `retryDelaySeconds`,
 * the one-shot schedule each retry is (`jobScheduleName`), the payload an
 * event or cron firing becomes (`toJob`) and what a redrive sends
 * (`readDeadLetter`). Each step links the code it happens in.
 */
import { Button } from '@ericminassian/platform-control-plane/ui/button.tsx';
import { NumberInput } from '@ericminassian/platform-control-plane/ui/number-input.tsx';
import { Segmented } from '@ericminassian/platform-control-plane/ui/segmented.tsx';
import {
  DEFAULT_ATTEMPTS,
  type DeadLetter,
  type HandlerKind,
  JOB_MARKER,
  type JobPayload,
  jobScheduleName,
  MAX_ATTEMPTS,
  names,
  readDeadLetter,
  retryDelaySeconds,
  toJob,
} from '@ericminassian/platform-core';
import { cn } from 'cn';
import { CircleCheck, CircleX, Ellipsis, Inbox, RotateCcw, Send } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import generated from '../../generated/architecture.json';
import type { ArchitectureData } from '../architecture/model.ts';
import type { JobRef } from '../architecture/refs.ts';
import { Inline } from '../inline.tsx';
import { CodeLinks } from './details.tsx';

const data = generated as unknown as ArchitectureData;

// DESIGN.md's example app: a queue, an event and a cron, none in a function of its own.
const APP = 'todo';
const STAGE = 'prod';
const WORKER = names.workerFunction(APP, STAGE);
const DEAD = names.deadLetters(APP, STAGE);
const HANDLERS: Record<HandlerKind, string> = { queue: 'emails', event: 'todo.created', cron: 'cleanup' };
/** Fixed, so the page renders the same on the server and in the browser. */
const SENT_AT = Date.UTC(2026, 10, 29, 9, 0, 0);
const TRACE = '4f1c2a9e7b3d5f60a8c1e2d3b4a59687';
const SCHEDULE_ID = '01kcpr7f3n2w8x6v4m9q5t1y3z';
const ERROR = { name: 'TypeError', message: "Cannot read properties of undefined (reading 'email')" };

/** The job as it reaches the worker the first time. */
function firstPayload(kind: HandlerKind): JobPayload {
  const name = HANDLERS[kind];
  if (kind === 'queue')
    // What `Queues.send` builds (packages/sdk/src/runtime/queue.ts).
    return {
      __platform: JOB_MARKER,
      kind,
      name,
      id: 'm01kcpq2x8v5n3w7r4t6y9z1a2',
      attempt: 1,
      sentAt: SENT_AT,
      body: { to: 'ada@example.com', template: 'welcome' },
      trace: TRACE,
    };
  // Events and cron firings arrive in EventBridge's and Scheduler's shapes; the wrapper normalizes them.
  const input =
    kind === 'event'
      ? {
          'detail-type': name,
          id: 'e7c1d3f5-2a4b-4c6d-8e9f-0a1b2c3d4e5f',
          time: new Date(SENT_AT).toISOString(),
          detail: { data: { id: 't01kcpq3', title: 'Write the docs' }, trace: TRACE },
        }
      : // The cron schedule's input (packages/engine/src/stage.ts).
        { __platform: 'cron', name };
  return toJob(input, 'c01kcpq4b7n2m5x8v1w3r6t9y0', SENT_AT)!;
}

// ---------------------------------------------------------------------------
// What happens, row by row.

type Row =
  | { readonly kind: 'send' }
  | {
      readonly kind: 'run';
      readonly attempt: number;
      readonly ok: boolean;
      readonly at: number;
      readonly wait: number;
    }
  | {
      readonly kind: 'skip';
      readonly from: number;
      readonly to: number;
      readonly at: number;
      readonly wait: number;
    }
  | { readonly kind: 'dead'; readonly at: number }
  | { readonly kind: 'redrive' }
  | { readonly kind: 'rerun' };

/** Runs past this many collapse into one row; from the seventh retry on, they're all an hour apart. */
const SHOWN_RUNS = 9;

function rowsFor(attempts: number, failing: number): Row[] {
  const runs: Array<Extract<Row, { kind: 'run' }>> = [];
  let at = 0;
  for (let a = 1; a <= attempts; a++) {
    const ok = a > failing;
    const wait = !ok && a < attempts ? retryDelaySeconds(a) : 0;
    runs.push({ kind: 'run', attempt: a, ok, at, wait });
    if (ok) break;
    at += wait;
  }
  const rows: Row[] = [{ kind: 'send' }];
  if (runs.length > SHOWN_RUNS) {
    const middle = runs.slice(6, -2);
    rows.push(...runs.slice(0, 6));
    rows.push({
      kind: 'skip',
      from: middle[0]!.attempt,
      to: middle.at(-1)!.attempt,
      at: middle[0]!.at,
      wait: middle.at(-1)!.wait,
    });
    rows.push(...runs.slice(-2));
  } else rows.push(...runs);
  const last = runs.at(-1)!;
  if (!last.ok) rows.push({ kind: 'dead', at: last.at }, { kind: 'redrive' }, { kind: 'rerun' });
  return rows;
}

const minutes = (s: number) => {
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
};

// ---------------------------------------------------------------------------

interface Told {
  readonly title: string;
  readonly text: string;
  readonly json?: unknown;
  /** What the JSON is. */
  readonly what?: string;
  readonly ref: JobRef;
  readonly extraRef?: JobRef;
}

function tell(row: Row, kind: HandlerKind, attempts: number): Told {
  const name = HANDLERS[kind];
  const first = firstPayload(kind);
  const at = (attempt: number): JobPayload => ({ ...first, attempt });
  const letter: DeadLetter = {
    v: 1,
    job: at(attempts),
    failedAt: SENT_AT + (row.kind === 'dead' ? row.at * 1000 : 0),
    error: ERROR,
  };
  switch (row.kind) {
    case 'send':
      return kind === 'queue'
        ? {
            title: 'Sent',
            text: `\`Queues.send('${name}', body)\` is an async invoke of the function the queue's handler runs in, \`${WORKER}\`. Nothing polls, so a stage with no messages costs nothing.`,
            json: first,
            what: 'What the worker receives',
            ref: 'send',
          }
        : kind === 'event'
          ? {
              title: 'Published',
              text: `\`Events.publish('${name}', detail)\` puts the event on the stage's bus, and the rule \`${names.eventRule(APP, STAGE, name)}\` invokes \`${WORKER}\`. The wrapper turns the event into the platform's job payload on arrival, so retries treat it as they treat a queue message.`,
              json: first,
              what: 'What the handler gets, after `toJob`',
              ref: 'arrive',
            }
          : {
              title: 'Fired',
              text: `The cron's schedule, \`${names.schedule(name)}\` in the group \`${names.scheduleGroup(APP, STAGE)}\`, invokes \`${WORKER}\`, and the wrapper turns the firing into the platform's job payload.`,
              json: first,
              what: 'What the handler gets, after `toJob`',
              ref: 'arrive',
            };
    case 'run':
      if (row.ok)
        return {
          title: `Attempt ${row.attempt} succeeds`,
          text: 'The handler returns. Every run writes a `job` line, so the console, `plat metrics` and alert rules count its runs, failures and duration.',
          json: at(row.attempt),
          what: `What attempt ${row.attempt} ran with`,
          ref: 'run',
        };
      if (row.attempt < attempts)
        return {
          title: `Attempt ${row.attempt} fails`,
          text: `The handler throws, with attempts left, so the SDK schedules attempt ${row.attempt + 1} for ${minutes(row.wait)} later, as a one-shot schedule, \`${jobScheduleName(kind, name, SCHEDULE_ID)}\`, and the invocation succeeds, so Lambda doesn't retry it as well. Scheduler fires within about a minute of the time.`,
          json: at(row.attempt + 1),
          what: `What the schedule delivers for attempt ${row.attempt + 1}`,
          ref: 'run',
          extraRef: 'retry',
        };
      return {
        title: `Attempt ${row.attempt} fails, the last`,
        text: 'The handler throws, and this was its last attempt.',
        json: at(row.attempt),
        what: `What attempt ${row.attempt} ran with`,
        ref: 'run',
      };
    case 'skip':
      return {
        title: `Attempts ${row.from} to ${row.to} fail`,
        text: `From the seventh retry on, \`retryDelaySeconds\` stays at its cap of an hour, so each of these ${row.to - row.from + 1} attempts waits an hour for the next.`,
        json: at(row.to),
        what: `What attempt ${row.to} ran with`,
        ref: 'retry',
      };
    case 'dead':
      return {
        title: 'Dead-lettered',
        text: `The SDK writes the job and its error to \`${DEAD}\`, an SQS queue nothing polls, which keeps it 14 days. The console's Jobs page and \`plat jobs dead\` list it.`,
        json: letter,
        what: 'The dead letter',
        ref: 'dead',
      };
    case 'redrive':
      return {
        title: 'Redriven',
        text: "From the console or `plat jobs redrive`, the platform reads the letter and invokes the function the job's handler runs in now, from attempt 1.",
        json: readDeadLetter(JSON.stringify(letter))?.redrive,
        what: 'What the redrive sends, from `readDeadLetter`',
        ref: 'redrive',
      };
    // The last kind; `default` keeps every path returning.
    case 'rerun':
    default:
      return {
        title: 'Attempt 1 succeeds',
        text: 'Redriven after a fix is deployed, the job runs from its first attempt again, with all its attempts ahead of it.',
        json: at(1),
        what: 'What attempt 1 runs with',
        ref: 'run',
      };
  }
}

function rowTitle(row: Row, attempts: number): string {
  switch (row.kind) {
    case 'send':
      return 'Sent';
    case 'run':
      return row.ok ? `Attempt ${row.attempt} succeeds` : `Attempt ${row.attempt} fails`;
    case 'skip':
      return `Attempts ${row.from}–${row.to} fail`;
    case 'dead':
      return `Dead letter, after ${attempts} attempts`;
    case 'redrive':
      return 'Redrive';
    case 'rerun':
    default:
      return 'Attempt 1 succeeds';
  }
}

function rowNote(row: Row): string | undefined {
  if ((row.kind === 'run' || row.kind === 'skip') && row.wait) return `next in ${minutes(row.wait)}`;
  return undefined;
}

function Marker({ row }: { row: Row }) {
  const cls = 'size-4';
  if (row.kind === 'send') return <Send aria-hidden className={cn(cls, 'text-muted-foreground')} />;
  if (row.kind === 'run' || row.kind === 'rerun')
    return row.kind === 'rerun' || row.ok ? (
      <CircleCheck aria-hidden className={cn(cls, 'text-ok')} />
    ) : (
      <CircleX aria-hidden className={cn(cls, 'text-bad')} />
    );
  if (row.kind === 'skip') return <Ellipsis aria-hidden className={cn(cls, 'text-bad')} />;
  if (row.kind === 'dead') return <Inbox aria-hidden className={cn(cls, 'text-bad')} />;
  return <RotateCcw aria-hidden className={cn(cls, 'text-muted-foreground')} />;
}

const KINDS = [
  { value: 'queue', label: 'Queue' },
  { value: 'event', label: 'Event' },
  { value: 'cron', label: 'Cron' },
] as const;

export default function JobRetries() {
  const id = useId();
  const [kind, setKind] = useState<HandlerKind>('queue');
  const [attempts, setAttempts] = useState<number>(DEFAULT_ATTEMPTS.queue);
  const [failing, setFailing] = useState<number>(DEFAULT_ATTEMPTS.queue);
  const [shown, setShown] = useState(1);
  const [picked, setPicked] = useState<number | undefined>();

  const rows = useMemo(() => rowsFor(attempts, Math.min(failing, attempts)), [attempts, failing]);
  const current = picked ?? shown - 1;
  const row = rows[current]!;
  const told = tell(row, kind, attempts);
  const next = rows[shown];
  const lastRun = rows.findLast((r) => r.kind === 'run');
  const outcome =
    lastRun?.kind === 'run' && lastRun.ok
      ? lastRun.attempt === 1
        ? 'succeeds on its first attempt'
        : `succeeds on attempt ${lastRun.attempt}, ${minutes(lastRun.at)} after it was sent`
      : `is dead-lettered about ${minutes(lastRun?.kind === 'run' ? lastRun.at : 0)} after it was sent`;

  const restart = () => {
    setShown(1);
    setPicked(undefined);
  };
  const nextLabel = (r: Row | undefined) => {
    if (!r) return 'Done';
    if (r.kind === 'run') return `Run attempt ${r.attempt}`;
    if (r.kind === 'skip') return `Run attempts ${r.from}–${r.to}`;
    if (r.kind === 'dead') return 'Next: dead letter';
    if (r.kind === 'redrive') return 'Redrive';
    if (r.kind === 'rerun') return 'Run it again';
    return 'Send';
  };

  const refs = [
    ...(data.refs[`jobs:${told.ref}`] ?? []),
    ...(told.extraRef ? (data.refs[`jobs:${told.extraRef}`] ?? []) : []),
  ];

  return (
    <div className="not-prose @container my-8 overflow-hidden rounded-xl border bg-background">
      <div className="grid gap-3 border-b p-3 @xl:grid-cols-[auto_11rem_11rem] @xl:items-end @xl:gap-4 @xl:p-4">
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-subtle">Handler</span>
          <Segmented
            label="Handler"
            size="default"
            value={kind}
            onChange={(k) => {
              setKind(k);
              setAttempts(DEFAULT_ATTEMPTS[k]);
              setFailing(DEFAULT_ATTEMPTS[k]);
              restart();
            }}
            options={KINDS}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${id}-attempts`} className="text-xs font-medium text-subtle">
            <code className="font-mono">maxAttempts</code> (default {DEFAULT_ATTEMPTS[kind]})
          </label>
          <NumberInput
            id={`${id}-attempts`}
            min={1}
            max={MAX_ATTEMPTS}
            value={attempts}
            onValueChange={(v) => {
              const n = Math.min(MAX_ATTEMPTS, Math.max(1, Math.round(v ?? 1)));
              setAttempts(n);
              setFailing((f) => Math.min(f, n));
              restart();
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${id}-failing`} className="text-xs font-medium text-subtle">
            Attempts that fail
          </label>
          <NumberInput
            id={`${id}-failing`}
            min={0}
            max={attempts}
            value={Math.min(failing, attempts)}
            onValueChange={(v) => {
              setFailing(Math.min(attempts, Math.max(0, Math.round(v ?? 0))));
              restart();
            }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 @xl:px-4">
        <p className="text-[13px] text-muted-foreground" aria-live="polite">
          <Inline styled text={`The \`${HANDLERS[kind]}\` ${kind} job ${outcome}.`} />
        </p>
        <div className="flex gap-1.5">
          <Button variant="ghost" size="sm" onClick={restart} disabled={shown === 1 && picked === undefined}>
            Start over
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setShown(rows.length);
              setPicked(undefined);
            }}
            disabled={!next}
          >
            Show all
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setShown((s) => Math.min(rows.length, s + 1));
              setPicked(undefined);
            }}
            disabled={!next}
          >
            {nextLabel(next)}
          </Button>
        </div>
      </div>

      <ol aria-label="What happens to the job" className="grid px-3 py-3 @xl:px-4">
        {rows.slice(0, shown).map((r, i) => {
          const at =
            r.kind === 'run' || r.kind === 'skip' || r.kind === 'dead'
              ? minutes(r.at)
              : r.kind === 'send'
                ? '0 min'
                : '';
          const note = rowNote(r);
          return (
            <li
              key={`${r.kind}-${i}`}
              className="arrive relative grid grid-cols-[4.75rem_1.25rem_minmax(0,1fr)] gap-x-3"
            >
              <span className="pt-2 text-right font-mono text-[11.5px] leading-5 whitespace-nowrap text-subtle tabular-nums">
                {at}
              </span>
              <span className="relative flex justify-center pt-2.5">
                {i < shown - 1 && (
                  <span aria-hidden className="absolute top-7 bottom-[-0.5rem] w-px bg-border-strong" />
                )}
                <Marker row={r} />
              </span>
              <button
                type="button"
                aria-current={i === current ? 'step' : undefined}
                onClick={() => setPicked(i)}
                className={cn(
                  'my-0.5 grid cursor-default rounded-md px-2 py-1.5 text-left outline-hidden transition-colors focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid',
                  i === current ? 'bg-accent' : 'hover:bg-muted',
                )}
              >
                <span className="text-[13.5px] leading-5 font-medium">{rowTitle(r, attempts)}</span>
                {note && <span className="font-mono text-[11.5px] leading-4 text-subtle">{note}</span>}
              </button>
            </li>
          );
        })}
      </ol>

      <section
        aria-label={told.title}
        className="grid gap-3 border-t bg-muted/40 p-4 @xl:p-5"
        key={`${kind}-${current}-${attempts}-${failing}`}
      >
        <h3 className="text-[15px] leading-6 font-semibold">{told.title}</h3>
        <p className="max-w-[65ch] text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
          <Inline styled text={told.text} />
        </p>
        {told.what && (
          <p className="-mb-1 text-xs font-medium text-subtle">
            <Inline styled text={told.what} />
          </p>
        )}
        {told.json !== undefined && (
          <code className="block overflow-x-auto rounded-md border bg-background px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre text-foreground">
            {JSON.stringify(told.json, null, 2)}
          </code>
        )}
        <CodeLinks links={refs} />
      </section>
    </div>
  );
}
