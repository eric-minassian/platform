/**
 * A dead letter's own runs. It doesn't say which they were: they're its job's failed runs that were
 * given what it carries, up to when it was given up on. None where the job keeps payloads out of its
 * logs (`logPayload: false`), or once its lines are gone.
 */
import type { DeadLetterItem, TraceSummary } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { windowArgs } from '../../queries/window.ts';

const MINUTE = 60_000;

/** Looked for this far before it was given up on: the longest a job waits to retry, and more. */
const RETRIES_MS = 6 * 60 * MINUTE;

/** `ListTraces` for them; undefined for a letter that can't have any. */
export const attemptsArgs = (options: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly letter: DeadLetterItem;
}) => {
  const { app, stage, letter } = options;
  if (letter.failedAt === null || letter.kind === 'unknown') return undefined;
  const failed = Date.parse(letter.failedAt);
  return {
    app,
    stage,
    window: windowArgs({ from: failed - RETRIES_MS, to: failed + 5 * MINUTE }, 0),
    f: { jobs: [`${letter.kind}:${letter.name}`], outcome: 'error' as const },
    limit: 100,
  };
};

/** Each is cut at a length of its own. */
const samePayload = (a: string, b: string) => a !== '' && b !== '' && (a.startsWith(b) || b.startsWith(a));

/** Its attempts among those runs, the first of them first. */
export const attemptsOf = (
  letter: DeadLetterItem,
  runs: ReadonlyArray<TraceSummary>,
): ReadonlyArray<TraceSummary> =>
  runs
    .filter((run) => run.payload !== undefined && samePayload(run.payload, letter.preview))
    // The same payload may have failed again since; only what ran before it was given up on is its own.
    .filter((run) => letter.failedAt !== null && Date.parse(run.ts) <= Date.parse(letter.failedAt))
    .toSorted((a, b) => a.ts.localeCompare(b.ts))
    .slice(-(letter.attempts ?? 5));
