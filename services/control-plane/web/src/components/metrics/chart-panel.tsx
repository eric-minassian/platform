/**
 * A chart in a panel, with what you can do with it: open it in the Metrics
 * explorer, or start an alert rule from it. Every chart has the same menu; one
 * an alert can't watch says so in it.
 */
import { checkSeriesQuery, type MetricsView, type NamedSeriesQuery } from '@ericminassian/platform-core';
import { Link } from '@tanstack/react-router';
import { BellPlus, ChartSpline, MoreHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import type { TimeSearch } from '../../lib/time.ts';
import { plainQuery } from '../../lib/view.ts';
import { Panel } from '../page.tsx';
import { Button } from '../ui/button.tsx';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../ui/menu.tsx';
import { MetricView } from './metric-view.tsx';

/** Why an alert rule can't watch a chart's query, as a sentence for the menu; undefined when it can. */
function noAlert(q: NamedSeriesQuery | undefined): string | undefined {
  if (!q) return 'There is no series to watch.';
  if (q.stage) return `An alert rule watches its own stage, not ${q.stage}.`;
  // The API says to filter instead; here, Metrics is where a chart's query is narrowed.
  if (q.groupBy) return `An alert watches one series, not one per ${q.groupBy}. Open in Metrics to pick one.`;
  // The API's reason names the metric by its id (`page_views`); people read it as words.
  const why = checkSeriesQuery(plainQuery(q), { alert: true })?.replace(
    q.metric,
    q.metric.replaceAll('_', ' '),
  );
  return why && `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
}

export function ChartMenu({ app, title, view }: { app: string; title: string; view: MetricsView }) {
  const first = view.queries[0];
  const refusal = noAlert(first);
  return (
    <Menu>
      <MenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={`More for ${title}`} />}>
        <MoreHorizontal />
      </MenuTrigger>
      <MenuContent align="end" className="w-56">
        <MenuItem
          render={<Link to="/apps/$app/metrics" params={{ app }} search={(prev) => ({ ...prev, view })} />}
        >
          <ChartSpline />
          Open in Metrics
        </MenuItem>
        {first && !refusal ? (
          <MenuItem
            render={
              <Link
                to="/apps/$app/alerts"
                params={{ app }}
                search={(prev) => ({ ...prev, draft: plainQuery(first) })}
              />
            }
          >
            <BellPlus />
            Create alert
          </MenuItem>
        ) : (
          <>
            <MenuItem disabled>
              <BellPlus />
              Create alert
            </MenuItem>
            <p className="pr-2 pb-1.5 pl-8 text-xs text-muted-foreground">{refusal}</p>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

export function ChartPanel({
  title,
  description,
  app,
  stage,
  time,
  view,
  height = 200,
  actions,
  className,
  empty,
}: {
  title: string;
  description?: ReactNode;
  app: string;
  stage: string;
  time: TimeSearch;
  view: MetricsView;
  height?: number;
  actions?: ReactNode;
  className?: string;
  /** What the chart says when there's nothing to draw, e.g. "No runs in this range". */
  empty?: string;
}) {
  return (
    <Panel
      title={title}
      description={description}
      className={className}
      actions={
        <>
          {actions}
          <ChartMenu app={app} title={title} view={view} />
        </>
      }
    >
      <MetricView view={view} app={app} stage={stage} time={time} height={height} empty={empty} />
    </Panel>
  );
}
