/**
 * What every read shares: the invalidation tags, the stage it's of, and the
 * time window a read over time takes as its args.
 *
 * A window that moves with now (`range`) carries the viewer's auto-refresh
 * interval in its args (`live`), and those reads refetch on it while the
 * console is in view (`followLive`); the cache pauses them while the tab is
 * hidden or idle (`api/presence.ts`). A fixed window (`from`/`to`) never changes,
 * so it carries none. Changing the interval changes the args, so every live
 * read refreshes at once and keeps the new pace.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Duration, Schema } from 'effect';
import { Query } from 'effect/ui';
import { DEFAULT_RANGE, type TimeSearch } from '#domain/time';

/** Every read: Retry asks them all again. */
export const ConsoleTag = Query.Tag('console');
/** Reads of the apps list and app summaries. */
export const AppsTag = Query.Tag('apps');
/** Reads of orgs and their members. */
export const OrgsTag = Query.Tag('orgs');
/** Reads of what needs attention: a mute, a redrive or a secret set reads them again. */
export const IssuesTag = Query.Tag('issues');
/** Reads of what changed on an app: every write that's recorded adds to it. */
export const ActivityTag = Query.Tag('activity');
/** Reads of documents, and of how many there are: a save reads them again. */
export const DataTag = Query.Tag('data');

/** The args every read of a stage takes. */
export const stageArgs = { app: AppName, stage: StageName };

export const WindowArgs = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  /** Milliseconds between refreshes; 0 for none. */
  live: Schema.Finite,
});
export type WindowArgs = typeof WindowArgs.Type;

export const windowArgs = (time: TimeSearch, refreshMs: number): WindowArgs =>
  time.from !== undefined && time.to !== undefined
    ? { from: String(time.from), to: String(time.to), live: 0 }
    : { range: time.range ?? DEFAULT_RANGE, live: refreshMs };

/** The API's `range` or `from`/`to` params for a window. */
export const apiWindow = (window: WindowArgs): { range?: string; from?: string; to?: string } =>
  window.from !== undefined && window.to !== undefined
    ? { from: window.from, to: window.to }
    : { range: window.range ?? DEFAULT_RANGE };

/**
 * The moment an answer over `window`, read at `now`, runs to: now, or a fixed window's end once
 * that's past. The bucket it falls in is partial, still counting or cut short by the window.
 */
export const shownUntil = (window: WindowArgs, now: number): number =>
  window.to === undefined ? now : Math.min(now, Number(window.to));

/** A read over a window refreshes at the viewer's pace while its window moves with now. */
export const followLive = (
  _result: unknown,
  args: { readonly window: WindowArgs },
): Duration.Duration | undefined => (args.window.live > 0 ? Duration.millis(args.window.live) : undefined);
