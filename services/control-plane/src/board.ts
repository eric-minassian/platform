/**
 * The charts an app's metrics board starts with, while nobody has saved one: picked from what the
 * live deployment declares, so every one of them has something to show.
 */
import type { BoardChart, MetricsView, ResolvedManifest, SeriesQuery } from '@ericminassian/platform-core';

/** A chart of one query. */
export const chart = (
  id: string,
  title: string,
  query: SeriesQuery,
  kind: MetricsView['chart'],
  wide = false,
): BoardChart => ({
  id,
  title,
  view: { kind: 'metrics', queries: [{ id: 'a', ...query }], chart: kind },
  ...(wide ? { wide } : {}),
});

/** The platform's own choice of charts for a stage that runs `manifest` (pure). */
export function defaultBoard(manifest: ResolvedManifest | undefined): ReadonlyArray<BoardChart> {
  if (!manifest) return [];
  const server = Boolean(manifest.web?.server);
  const analytics = manifest.analytics !== undefined;
  return [
    ...(server
      ? [
          chart(
            'requests',
            'Requests by status',
            { metric: 'requests', stat: 'count', groupBy: 'status' },
            'bar',
            true,
          ),
          chart(
            'error-rate',
            '5xx rate',
            { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
            'line',
          ),
          chart('latency', 'p95 by route', { metric: 'latency', stat: 'p95', groupBy: 'route' }, 'line'),
        ]
      : manifest.web
        ? [
            chart(
              'edge-requests',
              'Requests at the edge by status',
              { metric: 'edge_requests', stat: 'count', groupBy: 'status' },
              'bar',
              true,
            ),
            chart('page-views', 'Page views', { metric: 'page_views', stat: 'count' }, 'bar'),
          ]
        : []),
    ...(manifest.worker
      ? [
          chart('jobs', 'Runs by outcome', { metric: 'jobs', stat: 'count', groupBy: 'outcome' }, 'bar'),
          chart(
            'job-duration',
            'Run time by job, p95',
            { metric: 'job_duration', stat: 'p95', groupBy: 'job' },
            'line',
          ),
        ]
      : []),
    ...(analytics
      ? [
          chart('visitors', 'Visitors', { metric: 'visitors', stat: 'count' }, 'bar'),
          chart(
            'lcp',
            'Largest contentful paint, p75',
            { metric: 'vitals', stat: 'p75', filter: { vital: 'lcp' } },
            'line',
          ),
        ]
      : []),
    ...(manifest.realtime
      ? [
          chart(
            'realtime',
            'Realtime events',
            { metric: 'realtime', stat: 'sum', filter: { measure: 'events' } },
            'bar',
          ),
        ]
      : []),
  ];
}
