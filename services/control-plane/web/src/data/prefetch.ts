/**
 * Starting a page's reads from its route, before its code has loaded: on a
 * hover or focus of a link to it (the router's `intent` preload) and as the
 * navigation starts, side by side with the page's chunk. The page's own
 * reads are the same atoms, so they find them under way or answered.
 */
import type { AppSummary } from '@ericminassian/platform-core';
import { Option } from 'effect';
import { AsyncResult, type Atom, type AtomRegistry } from 'effect/reactivity';
import { appAtom, deploymentAtom } from './atoms.ts';

/** What the router hands its loaders: the atom registry the pages read through. */
export interface RouterContext {
  readonly registry?: AtomRegistry.AtomRegistry | undefined;
}

/**
 * How long a prefetch holds its reads: long enough for the page to mount and
 * take them over. Queries keep their answer for `timeToLive` after.
 */
const HOLD_MS = 15_000;

/** Starts `atoms`' reads in `registry`. */
export function prefetch(
  registry: AtomRegistry.AtomRegistry | undefined,
  atoms: ReadonlyArray<Atom.Atom<unknown>>,
): void {
  if (!registry || typeof window === 'undefined') return;
  for (const atom of atoms) setTimeout(registry.mount(atom), HOLD_MS);
}

/**
 * An app's summary, then its stage's live deployment (the manifest every app
 * page reads), which the summary names: read as soon as it does, rather than
 * once the page has rendered with the summary.
 */
export function prefetchApp(
  registry: AtomRegistry.AtomRegistry | undefined,
  app: string,
  stage: string,
): void {
  if (!registry || typeof window === 'undefined') return;
  const summary = appAtom(app);
  prefetch(registry, [summary]);
  let done = false;
  let stop: (() => void) | undefined;
  const onSummary = (result: AsyncResult.AsyncResult<AppSummary, unknown>) => {
    if (done) return;
    const value = AsyncResult.value(result);
    if (Option.isSome(value)) {
      const live = value.value.stages.find((s) => s.stage === stage)?.currentDeployment;
      if (live) prefetch(registry, [deploymentAtom(live)]);
    } else if (result._tag !== 'Failure') return;
    done = true;
    stop?.();
  };
  // Called at once when the summary is already known.
  stop = registry.subscribe(summary, onSummary, { immediate: true });
  if (done) stop();
  else setTimeout(stop, HOLD_MS);
}
