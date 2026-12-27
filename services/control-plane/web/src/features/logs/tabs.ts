/** Logs' four views, which one an address asks for, and the address of each with what's searched for kept. */
import { isPattern, lineFilters, requestFilters } from '#domain/logs';
import type { SearchOf } from '../../links.ts';
import type { AppRoute, LogsFilters } from '../../routes.ts';

export type LogsTab = 'requests' | 'lines' | 'live' | 'insights';

type LogsRoute = Extract<AppRoute, { _tag: 'Logs' }>;

/** Filters that, in a link written before requests were here, meant lines. */
const readsLines = (f: LogsFilters | undefined) =>
  f !== undefined &&
  [f.levels, f.streams, f.status, f.revs, f.trace, f.error].some((filter) => filter !== undefined);

/**
 * `view` says which rows; without it (a link from before requests were here), text to find or a
 * filter only lines had asks for lines, and anything else for requests.
 */
export const logsTabOf = ({ search }: LogsRoute): LogsTab => {
  if (search.insights !== undefined) return 'insights';
  if (search.live) return 'live';
  if (search.view !== undefined) return search.view === 'lines' ? 'lines' : 'requests';
  return search.q !== undefined || readsLines(search.f) ? 'lines' : 'requests';
};

/** The filters as a view reads them. */
export const filtersOf = (tab: LogsTab, f: LogsFilters | undefined): LogsFilters =>
  tab === 'requests' ? requestFilters(f) : lineFilters(f);

/**
 * A view's part of the address: the text and the filters go with it, in its own words. A filter
 * pattern stays behind where requests are listed, which can't be searched by one.
 */
export const searchFor = (tab: LogsTab, { search }: LogsRoute): SearchOf<'Logs'> => {
  const f = tab === 'insights' ? (search.f ?? {}) : filtersOf(tab, search.f);
  const q = tab === 'requests' && isPattern(search.q) ? undefined : search.q;
  const kept = {
    ...(q === undefined ? {} : { q }),
    ...(Object.keys(f).length === 0 ? {} : { f }),
  };
  // Kept for the way back: a query has its own words for them.
  if (tab === 'insights') return { insights: '', ...kept };
  if (tab === 'live') return { live: true, ...kept };
  if (tab === 'lines') return { view: 'lines', ...kept };
  return Object.keys(kept).length === 0 ? {} : { view: 'traces', ...kept };
};
