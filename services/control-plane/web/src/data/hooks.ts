/** Reads of an app's summary and its stage's live manifest, shared by the shell and the pages. */
import { useAtomValue } from '@effect/atom-react';
import type {
  AppSummary,
  DeploymentRecord,
  ResolvedManifest,
  StageRecord,
} from '@ericminassian/platform-core';
import { Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import { isNotFound } from '../client.ts';
import { useAppName } from '../lib/hooks.ts';
import { alertRulesAtom, appAtom, deploymentAtom, orgAtom } from './atoms.ts';

/** Stands in for a query that has nothing to ask yet (no app, no live deployment). */
const nothing = Atom.make(AsyncResult.initial());

export function useAppSummary(app: string | undefined) {
  return useAtomValue(app ? appAtom(app) : nothing);
}

export function stageOf(summary: AppSummary | undefined, stage: string): StageRecord | undefined {
  return summary?.stages.find((s) => s.stage === stage);
}

/** Where visitors find a stage: prod's first host in platform.config.ts `hosts`, else its own. */
export function visitOf(summary: AppSummary | undefined, stage: StageRecord): { host: string; url: string } {
  const host = stage.stage === 'prod' ? summary?.hosts?.[0] : undefined;
  return host ? { host, url: `https://${host}` } : { host: stage.host, url: stage.url };
}

/** The manifest of the stage's live deployment, once both are loaded. */
export function useLiveManifest(app: string | undefined, stage: string): ResolvedManifest | undefined {
  return useLiveManifestState(app, stage).manifest;
}

/**
 * The stage's live manifest, and whether that's known yet: `loaded` without a
 * manifest means nothing is live on the stage.
 */
export function useLiveManifestState(
  app: string | undefined,
  stage: string,
): {
  readonly loaded: boolean;
  readonly manifest?: ResolvedManifest | undefined;
  /** A read on the way failed, so whether the stage has a part can't be told. */
  readonly failed: boolean;
} {
  const summaryResult = useAppSummary(app);
  const summary = Option.getOrUndefined(AsyncResult.value(summaryResult));
  const deployment = stageOf(summary, stage)?.currentDeployment;
  const deploymentResult = useAtomValue(deployment ? deploymentAtom(deployment) : nothing);
  const manifest = Option.getOrUndefined(AsyncResult.value(deploymentResult))?.manifest;
  return {
    loaded: summary !== undefined && (deployment === undefined || manifest !== undefined),
    manifest,
    failed:
      (summaryResult._tag === 'Failure' && summary === undefined) ||
      (deploymentResult._tag === 'Failure' && manifest === undefined),
  };
}

/** The app in the URL, unless the API answered that there's no such app. */
export function useKnownApp(): string | undefined {
  const app = useAppName();
  const result = useAppSummary(app);
  return result._tag === 'Failure' && isNotFound(result.cause) ? undefined : app;
}

/** Whether the API answered that there's no such org (or none the viewer may see). */
export function useMissingOrg(org: string | undefined): boolean {
  const result = useAtomValue(org ? orgAtom(org) : nothing);
  return result._tag === 'Failure' && isNotFound(result.cause);
}

/** A deployment by id, once loaded (nothing is fetched without an id). */
export function useDeployment(id: string | undefined): DeploymentRecord | undefined {
  return Option.getOrUndefined(AsyncResult.value(useAtomValue(id ? deploymentAtom(id) : nothing)));
}

/**
 * How many of the stage's own alert rules are firing. The app summary counts
 * every stage's, so a preview would show prod's alarm and link to an empty
 * page; it stands in for prod only until the rules arrive.
 */
export function useFiringAlerts(app: string, stage: string): number {
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const rules = Option.getOrUndefined(AsyncResult.value(useAtomValue(alertRulesAtom({ app, stage }))));
  if (rules) return rules.filter((r) => r.stage === stage && r.state === 'alarm').length;
  return stage === 'prod' ? (summary?.alerts?.alarm ?? 0) : 0;
}
