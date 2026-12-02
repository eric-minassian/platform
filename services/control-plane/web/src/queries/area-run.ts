/** The reads and writes only the Jobs, Email, Realtime, Database, Storage, Secrets, Cost and Settings pages use, provided at the root with the rest. */
import { Layer } from 'effect';
import { GetCost } from './cost.ts';
import { GetObjectUrl, ListCollections, ListItems, ListObjects, ListStores } from './data.ts';
import { GetEmail, ListSuppressed, ResumeEmail, Unsuppress } from './email.ts';
import { GetRealtime } from './realtime.ts';

export const RunAreaLive = Layer.mergeAll(
  GetCost.layer,
  GetRealtime.layer,
  ListCollections.layer,
  ListItems.layer,
  ListStores.layer,
  ListObjects.layer,
  GetObjectUrl.layer,
  GetEmail.layer,
  ListSuppressed.layer,
  Unsuppress.layer,
  ResumeEmail.layer,
);
