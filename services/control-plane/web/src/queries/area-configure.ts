/** The reads and writes only the Jobs, Secrets and Settings pages use, provided at the root with the rest. */
import { Layer } from 'effect';
import { Discard, ListDeadLetters, ListQueues, Redrive, RefreshJobs, RunCron } from './jobs.ts';
import { DeleteSecret, ListSecrets, PutSecret } from './secrets.ts';
import { RemoveApp, SetAccess, UpdateApp } from './settings.ts';

export const ConfigureAreaLive = Layer.mergeAll(
  ListQueues.layer,
  ListDeadLetters.layer,
  RunCron.layer,
  RefreshJobs.layer,
  Redrive.layer,
  Discard.layer,
  ListSecrets.layer,
  PutSecret.layer,
  DeleteSecret.layer,
  UpdateApp.layer,
  SetAccess.layer,
  RemoveApp.layer,
);
