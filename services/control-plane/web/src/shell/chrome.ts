import { RETENTION_SPANS } from '#domain/analytics';
/**
 * What the shell shows around a page: whether the page reads the time window
 * (the toolbar shows the picker), and the least span a view reads.
 */
import type { AtLeast } from '#domain/time';
import type { AppRoute } from '../routes.ts';

const TIMED: ReadonlySet<string> = new Set([
  'Overview',
  'Logs',
  'Traces',
  'Metrics',
  'Errors',
  'Alerts',
  'Vitals',
  'Analytics',
  'Events',
  'Sessions',
  'Jobs',
  'Email',
  'Realtime',
]);

export const pageChrome = (route: AppRoute): { readonly timed: boolean; readonly atLeast?: AtLeast } => {
  if (route._tag === 'Events' && route.search.tab === 'retention') {
    return { timed: true, atLeast: RETENTION_SPANS[route.search.period ?? 'week'] };
  }
  return { timed: TIMED.has(route._tag) };
};
