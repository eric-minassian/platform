/** The reads and writes only the Analytics, Vitals, Events, Sessions, Session and Flags pages use, provided at the root with the rest. */
import { Layer } from 'effect';
import { RemoveFlag, StartExperiment, StopExperiment, UpdateFlag } from '../features/flags/commands.ts';
import { GetBreakdown } from './analytics.ts';
import { GetEventPropNames, GetEventProps, GetFunnel, GetRetention, ListEvents } from './events.ts';
import { GetExperiment, ListExperiments, ListFlags } from './flags.ts';
import { GetReplay, GetSession, ListSessions } from './sessions.ts';
import { GetVitalElements } from './vitals.ts';

export const ProductAreaLive = Layer.mergeAll(
  GetBreakdown.layer,
  GetVitalElements.layer,
  ListEvents.layer,
  GetEventPropNames.layer,
  GetEventProps.layer,
  GetFunnel.layer,
  GetRetention.layer,
  ListSessions.layer,
  GetSession.layer,
  GetReplay.layer,
  ListFlags.layer,
  ListExperiments.layer,
  GetExperiment.layer,
  UpdateFlag.layer,
  RemoveFlag.layer,
  StartExperiment.layer,
  StopExperiment.layer,
);
