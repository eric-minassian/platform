/** The reads and writes only the Traces, Trace, Metrics, Errors, Alerts and Vitals pages use, provided at the root with the rest. */
import { Layer } from 'effect';
import { CreateAlertRule, RemoveAlertRule, UpdateAlertRule } from './alerts.ts';
import { GetErrorOccurrences, GetErrorSession, ListErrorOccurrences, SetErrorStatus } from './errors.ts';
import { ListEventNames } from './metrics.ts';
import { GetTrace, ListJobStats, ListTraces } from './traces.ts';

export const ObserveAreaLive = Layer.mergeAll(
  ListTraces.layer,
  ListJobStats.layer,
  GetTrace.layer,
  ListEventNames.layer,
  ListErrorOccurrences.layer,
  GetErrorOccurrences.layer,
  GetErrorSession.layer,
  SetErrorStatus.layer,
  CreateAlertRule.layer,
  UpdateAlertRule.layer,
  RemoveAlertRule.layer,
);
