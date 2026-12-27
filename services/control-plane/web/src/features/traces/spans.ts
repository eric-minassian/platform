/** How a trace's spans and lines read wherever they're drawn: in place in Logs, on the trace's page. */
import type { TelemetryEvent } from '@ericminassian/platform-core';
import type { TraceSpan } from '#domain/trace';
import type { IconName } from '../../ui/Icon.ts';
import { runStatus } from '../logs/rows.ts';

/** How a span ended: a request's code, a run's outcome (one to be tried again says so), else OK or Failed. */
export const outcomeOf = (
  s: Pick<TraceSpan, 'event' | 'failed' | 'status'>,
): { readonly tone: 'ok' | 'warn' | 'bad'; readonly word: string } =>
  s.event.t === 'job'
    ? runStatus(s.failed, s.event.next)
    : { tone: s.failed ? 'bad' : 'ok', word: s.event.t === 'req' ? s.status : s.failed ? 'Failed' : 'OK' };

export const statusWord = (s: Pick<TraceSpan, 'event' | 'failed' | 'status'>): string => outcomeOf(s).word;

/** What a trace is called: `GET /api/search`, `queue refresh`, `view /items`, as its list names it. */
export const traceTitle = (root: Pick<TraceSpan, 'event' | 'op' | 'name'>): string =>
  `${root.op} ${root.event.t === 'job' ? root.event.name : root.name}`.trim();

const OP_ICONS: Readonly<Record<string, IconName>> = {
  db: 'database',
  storage: 'hard-drive',
  fetch: 'globe',
  queue: 'list-checks',
  events: 'zap',
  jobs: 'list-checks',
  email: 'mail',
  realtime: 'radio-tower',
};

/** What kind of work a span was, as an icon: its request, run or page view, or the family of its call. */
export const spanIcon = (s: Pick<TraceSpan, 'op' | 'event'>): IconName =>
  s.event.t === 'req'
    ? 'globe'
    : s.event.t === 'job'
      ? 'list-checks'
      : s.event.t === 'view'
        ? 'app-window'
        : (OP_ICONS[s.op.split('.')[0] ?? ''] ?? 'code');

/** A log line's own fields, after its level and message. */
const LOG_BASE = new Set(['_p', 't', 'ts', 'app', 'stage', 'rev', 'trace', 'span', 'parent', 'level', 'msg']);

/** The fields a log line carried beside its message, as JSON; undefined for one with none. */
export const extraFields = (event: TelemetryEvent): string | undefined => {
  if (event.t !== 'log') return undefined;
  const rest = Object.entries(event).filter(([key]) => !LOG_BASE.has(key));
  return rest.length === 0 ? undefined : JSON.stringify(Object.fromEntries(rest));
};
