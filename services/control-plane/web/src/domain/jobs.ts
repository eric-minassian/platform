/** A job's kind in words, and how a job is doing over the window. */
import type { DeadLetterItem, JobKind } from '@ericminassian/platform-core';
import type { IconName } from '#ui/icons';
import type { Tone } from './format.ts';

export const JOB_KINDS: Readonly<Record<JobKind, { readonly label: string; readonly icon: IconName }>> = {
  queue: { label: 'Queue', icon: 'list-checks' },
  event: { label: 'Event', icon: 'radio' },
  cron: { label: 'Cron', icon: 'calendar-clock' },
  invoke: { label: 'Invoke', icon: 'circle-play' },
};

/** What gave up on a dead letter, and put it with the others. */
export const GAVE_UP: Readonly<Record<DeadLetterItem['source'], string>> = {
  sdk: 'The SDK, after its last attempt',
  lambda: 'Lambda, after its last attempt',
  scheduler: 'EventBridge Scheduler',
  eventbridge: 'EventBridge',
  unknown: 'Unknown',
};

/** The share of runs that failed past which a job is failing, not only having failures. */
const FAILING = 0.05;

/**
 * From its own runs and what it gave up on: failing, some failures, healthy, or nothing to judge by.
 * One an alert is firing for is failing, whatever its share over the range.
 */
export const jobHealth = (job: {
  readonly ok: number;
  readonly error: number;
  readonly dead: number;
  readonly firing?: boolean | undefined;
}): { readonly tone: Tone; readonly text: string } => {
  const runs = job.ok + job.error;
  if (job.firing) return { tone: 'bad', text: 'Failing' };
  if (runs === 0 && job.dead === 0) return { tone: 'muted', text: 'No runs' };
  if (runs > 0 && job.error / runs > FAILING) return { tone: 'bad', text: 'Failing' };
  return job.error > 0 || job.dead > 0
    ? { tone: 'warn', text: 'Some failures' }
    : { tone: 'ok', text: 'Healthy' };
};
