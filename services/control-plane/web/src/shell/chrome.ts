/**
 * What the shell shows around a page: whether the page reads the time window
 * (the toolbar shows the picker).
 */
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

export const pageChrome = (route: AppRoute): { readonly timed: boolean } =>
  // Retention's cohorts read a window of their own (eight weeks of weekly cohorts), which its card
  // states; a picker there would change nothing it shows.
  route._tag === 'Events' && route.search.tab === 'retention'
    ? { timed: false }
    : { timed: TIMED.has(route._tag) };
