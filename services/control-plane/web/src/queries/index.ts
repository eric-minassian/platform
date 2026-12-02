/**
 * Every read's Layer, provided at the root: `Router.prefetch` starts a page's
 * reads on link intent, before its code loads, which needs them above it.
 */
import { Layer } from 'effect';
import { GetAlertHistory, ListAlertRules } from './alerts.ts';
import { GetAnalyticsSummary, GetVitals } from './analytics.ts';
import { GetAppSummary, ListApps, ListPublicApps } from './apps.ts';
import { ConfigureAreaLive } from './area-configure.ts';
import { ObserveAreaLive } from './area-observe.ts';
import { OrgAreaLive } from './area-org.ts';
import { ProductAreaLive } from './area-product.ts';
import { RunAreaLive } from './area-run.ts';
import { GetDeployment, ListDeployments } from './deployments.ts';
import { GetLogContext, GetLogStats, ListLogs, RunInsights, TailLogs } from './logs.ts';
import {
  GetCustomMetrics,
  GetLimits,
  GetRoutes,
  GetSeries,
  GetUptime,
  GetView,
  ListErrors,
} from './observe.ts';
import { GetOrg, ListMembers, ListOrgs } from './orgs.ts';
import { RefreshWindow, RetryReads } from './refresh.ts';
import { GetMe } from './session.ts';

export const QueriesLive = Layer.mergeAll(
  GetMe.layer,
  ListApps.layer,
  GetAppSummary.layer,
  ListPublicApps.layer,
  ListDeployments.layer,
  GetDeployment.layer,
  ListAlertRules.layer,
  GetAlertHistory.layer,
  ListOrgs.layer,
  GetOrg.layer,
  ListMembers.layer,
  GetView.layer.pipe(Layer.provideMerge(GetSeries.layer)),
  GetUptime.layer,
  GetRoutes.layer,
  GetCustomMetrics.layer,
  GetLimits.layer,
  ListErrors.layer,
  GetAnalyticsSummary.layer,
  GetVitals.layer,
  ListLogs.layer,
  GetLogStats.layer,
  GetLogContext.layer,
  RunInsights.layer,
  TailLogs.layer,
  RefreshWindow.layer,
  RetryReads.layer,
  ObserveAreaLive,
  ProductAreaLive,
  RunAreaLive,
  OrgAreaLive,
  ConfigureAreaLive,
);
