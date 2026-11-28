/**
 * Every app page: the app must exist and be visible to the member, a page
 * for a part the stage doesn't have says so instead of showing empty panels,
 * and every chart on the page shares one cursor, the stage's deployment
 * markers, and drag-to-zoom on the page's time window.
 */
import { useAtomValue } from '@effect/atom-react';
import type { DeploymentRecord } from '@ericminassian/platform-core';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useMemo } from 'react';
import { isNotFound } from '../../client.ts';
import { ChartGroup, type ChartMarker } from '../../components/charts/chart-group.tsx';
import { EmptyState, LoadError, PageHeader, Panel } from '../../components/page.tsx';
import { type NavItem, navItemOf, useAbsentPage } from '../../components/shell/nav.ts';
import { Button } from '../../components/ui/button.tsx';
import { deploymentsAtom } from '../../data/atoms.ts';
import { useAppSummary } from '../../data/hooks.ts';
import { shortId } from '../../format.ts';
import { useStage, useTime } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { appRoute } from '../../router.tsx';
import { NotFound } from '../not-found.tsx';

/** A succeeded deployment as a chart marker: when it went live, and what it was. */
export function deploymentMarker(d: DeploymentRecord): ChartMarker | undefined {
  if (d.status !== 'succeeded' && d.status !== 'rolled_back') return undefined;
  const at = Date.parse(d.finishedAt ?? d.createdAt);
  if (!Number.isFinite(at)) return undefined;
  const label = d.commit ? d.commit.slice(0, 7) : shortId(d.id);
  const what = d.computeSwitchOf
    ? `Switched to ${d.compute === 'request' ? 'request' : 'instance'} mode`
    : `Deployed ${label}${d.message ? ` · ${d.message.split('\n')[0]}` : ''}`;
  return { ts: at, label, detail: what };
}

export function AppLayout() {
  const { app } = appRoute.useParams();
  const path = useRouterState({ select: (r) => r.location.pathname });
  const result = useAppSummary(app);
  // The page renders while the summary loads, so its own reads start at once; only a failure replaces it.
  if (result._tag === 'Failure' && Option.isNone(AsyncResult.value(result))) {
    if (isNotFound(result.cause))
      return <NotFound title="App not found">There's no app named {app}.</NotFound>;
    // The page keeps its header, so the failure reads as this page's gap rather than a blank console.
    const page = navItemOf(path, app);
    return (
      <>
        <PageHeader title={page && page.page !== '/apps/$app' ? page.label : app} />
        <div className="rounded-xl border bg-card">
          <LoadError error={result.cause} />
        </div>
      </>
    );
  }
  return <AppCharts app={app} />;
}

/** A page of an app that has no such part (no jobs, no database…): one message instead of empty panels. */
function Absent({ app, stage, item, live }: { app: string; stage: string; item: NavItem; live: boolean }) {
  return (
    <>
      <PageHeader title={item.label} description={item.about ? <Code text={item.about} /> : undefined} />
      <Panel>
        <EmptyState
          icon={<item.icon />}
          title={
            live ? `${app} has no ${item.label.toLowerCase()} on ${stage}` : `Nothing is live on ${stage}`
          }
        >
          {live ? <Code text={item.absent ?? ''} /> : 'Deploy the app to see this page.'}
        </EmptyState>
      </Panel>
    </>
  );
}

/** Text with `code` in backticks. */
function Code({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, i) =>
        i % 2 ? (
          <code key={part} className="font-mono text-[13px] whitespace-nowrap text-foreground">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** A path under an app that no page answers. */
export function AppPageNotFound() {
  const { app } = appRoute.useParams();
  return (
    <NotFound
      title="Page not found"
      action={
        <Button variant="outline" render={<Link to="/apps/$app" params={{ app }} />}>
          Back to {app}
        </Button>
      }
    >
      The link may be out of date.
    </NotFound>
  );
}

function AppCharts({ app }: { app: string }) {
  const stage = useStage();
  const time = useTime();
  const { utc } = usePrefs();
  const absent = useAbsentPage(app, stage);
  const deployments = Option.getOrElse(
    AsyncResult.value(useAtomValue(deploymentsAtom({ app, stage }))),
    () => [],
  );
  const markers = useMemo(
    () => deployments.flatMap((d) => deploymentMarker(d) ?? []).toSorted((a, b) => a.ts - b.ts),
    [deployments],
  );
  if (absent) return <Absent app={app} stage={stage} item={absent.item} live={absent.live} />;
  return (
    <ChartGroup markers={markers} utc={utc} window={time.window} onZoom={time.zoom}>
      <Outlet />
    </ChartGroup>
  );
}
