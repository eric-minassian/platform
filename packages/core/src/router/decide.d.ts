import type { RouteRecord } from '../router.ts';

export type RouteDecision =
  | { t: 'server' }
  | { t: 'static'; key: string }
  | { t: 'health' }
  | { t: 'realtime' }
  | { t: 'storage'; key: string }
  | { t: 'agent'; key: string }
  | { t: 'beacon' }
  | { t: 'notfound' };

export declare function decide(
  rec: RouteRecord | null | undefined,
  uri: string,
  method?: string,
): RouteDecision;

export declare function pin(rec: RouteRecord, d: string, o: string): RouteRecord;
