/**
 * Item layout of the `platform` state table. Pure (no AWS clients) so the
 * foundation can register the control plane's own deployment with the same
 * keys the store reads.
 *
 *   pk              sk                gsi1pk                gsi1sk           what
 *   APP#<name>      META              APPS                  <name>           AppItem
 *   ORG#<name>      META              ORGS                  <name>           OrgItem
 *   APP#<name>      STAGE#<stage>     STAGES                <name>#<stage>   StageItem
 *   APP#<name>      DEP#<id>          DEPS#<name>#<stage>   <id>             DeploymentSummary
 *   DEP#<id>        MANIFEST          -                     -                its manifest, and its app
 *   DEP#<id>        LOG#<ts>#<n>      -                     -                a batch of its event log
 *   DEP#<id>        LOG               -                     -                how many entries the log holds
 *   APP#<name>      ALERT#<id>        ALERTS                <name>#<id>      AlertRule (repos/alert-rules.ts)
 *   APP#<name>      FLAG#<stage>#<f>  -                     -                FlagItem (a flag's rules on a stage)
 *   APP#<name>      EXP#<stage>#<id>  -                     -                ExperimentItem
 *   APP#<name>      MUTE#<stage>#<id> -                     -                MuteItem (an issue someone muted)
 *   APP#<name>      BOARD             -                     -                BoardItem (its metrics board)
 *   PLATFORM        EDGE_FLOOR        -                     -                EdgeFloorItem
 *   PLATFORM        LAYOUT            -                     -                which layout every item is in
 *
 * A deployment's own item is small (pages list up to 200 of them, newest
 * first, by app or through `gsi1` by stage); its manifest and event log are
 * items of their own, so appending to the log never rewrites it, and a
 * deployment's id finds its app (`MANIFEST`) with a consistent read. The log
 * keeps its first `DEPLOYMENT_LOG_MAX` entries: an append counts its entries
 * on `LOG` first, and writes only those that fit.
 * Deployments recorded before that kept both on their own item, with `gsi1`
 * `DEP#<id>`/`DEP`; the store reads them as they are until
 * `Deployments.migrate` has moved them, which `LAYOUT` records.
 *
 * An app's `org` names the org whose members manage it, and the org's
 * `apps` (a string set, absent when empty) names it back; the two change
 * together in one transaction. Apps registered before orgs also keep the
 * `owners` list they had, which nothing reads.
 *
 * Required table schema (created by the foundation): string keys `pk`/`sk`,
 * GSI `gsi1` on `gsi1pk`/`gsi1sk` projecting ALL.
 */
import {
  type AlertRule,
  AppRecord,
  Board,
  DeploymentRecord,
  Experiment,
  FlagState,
  IssueMute,
  OrgRecord,
  personalOrgName,
  RouteRecordSchema,
  StageRecord,
  validateOrgName,
  type WebCompute,
} from '@ericminassian/platform-core';
import { Schema, Struct } from 'effect';

/**
 * An app as the table keeps it: who manages it is its org's, so the API adds
 * `owners` from the org. `accessEpoch` goes into its stages' access keys
 * (access.ts): a new one ends everyone's access cookies.
 */
export const AppItem = Schema.Struct({
  ...AppRecord.mapFields(Struct.omit(['owners'])).fields,
  accessEpoch: Schema.optional(Schema.Finite),
});
export type AppItem = typeof AppItem.Type;

/**
 * An org as the store reads it: `apps` from the item's string set, and the
 * `version` each change to its members, description or GitHub account
 * moves, so two changes made at once can't undo each other.
 */
export const OrgItem = Schema.Struct({ ...OrgRecord.fields, version: Schema.Finite });
export type OrgItem = typeof OrgItem.Type;

/**
 * A route record as the store keeps it, for rollbacks: all of it, since a
 * rollback writes it back as the route (decoding drops fields a schema
 * doesn't name, such as realtime's or public stores').
 */
const StoredRoute = RouteRecordSchema;

/** Stage record plus what rollback and the uptime pinger need. */
export const StageItem = Schema.Struct({
  ...StageRecord.fields,
  route: Schema.optional(StoredRoute),
  previousRoute: Schema.optional(StoredRoute),
  /**
   * Set (to the deployment going live) before a deploy or rollback can write
   * the stage's route, and cleared when `route` records what it wrote: while
   * set, `route` may not be what the edge serves (the job died, or recording
   * failed, in between), so the next one reads the route store instead.
   */
  routePending: Schema.optional(Schema.String),
  /** Last uptime check result (prod), used for up/down transition alerts. */
  up: Schema.optional(Schema.Boolean),
  upChangedAt: Schema.optional(Schema.String),
  /** Consecutive failed uptime checks. */
  failures: Schema.optional(Schema.Finite),
  /** Whether SES had paused the stage's sending at the last check (prod stages that send email). */
  emailPaused: Schema.optional(Schema.Boolean),
  /** When `emailPaused` last changed. */
  emailChangedAt: Schema.optional(Schema.String),
});
export type StageItem = typeof StageItem.Type;

/** Deployment record plus what a later rollback to it needs. */
export const DeploymentItem = Schema.Struct({
  ...DeploymentRecord.fields,
  route: Schema.optional(StoredRoute),
  /** Its server build: a Web Function revision (instance mode) or a function version (request mode). */
  revisionId: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  /** The response headers its route's pieces held (engine `DeployStageResult.responseHeaders`), for a rollback. */
  responseHeaders: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type DeploymentItem = typeof DeploymentItem.Type;

/** A deployment without its manifest and event log: what its own item holds, and lists show. */
export const DeploymentSummary = DeploymentItem.mapFields(Struct.omit(['manifest', 'events']));
export type DeploymentSummary = typeof DeploymentSummary.Type;

/** A deployment and its manifest, without its event log: what reading the live one needs. */
export type DeploymentWithManifest = Omit<DeploymentItem, 'events'>;

/**
 * The edge floor as the control plane last set it (edge-floor.ts): on or
 * off, since when and why. The distribution and the web ACL are brought back
 * to it when something else changed them.
 */
export const EdgeFloorItem = Schema.Struct({
  on: Schema.Boolean,
  since: Schema.String,
  why: Schema.String,
});
export type EdgeFloorItem = typeof EdgeFloorItem.Type;

export const edgeFloorKey = { pk: 'PLATFORM', sk: 'EDGE_FLOOR' } as const;

/**
 * A flag's rules on one stage, and who changed them last. The stage's
 * `FlagsDocument` (what the SDK and the ingest read) is built from these.
 */
export const FlagItem = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  name: Schema.String,
  state: FlagState,
  updatedAt: Schema.String,
  updatedBy: Schema.String,
});
export type FlagItem = typeof FlagItem.Type;

/** An experiment, running or past, of one of an app's flags on a stage. */
export const ExperimentItem = Schema.Struct({ app: Schema.String, ...Experiment.fields });
export type ExperimentItem = typeof ExperimentItem.Type;

/** An issue someone muted (issues.ts): the only thing kept about one. */
export const MuteItem = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  issue: Schema.String,
  ...IssueMute.fields,
});
export type MuteItem = typeof MuteItem.Type;

/** An app's metrics board as someone saved it. */
export const BoardItem = Schema.Struct({
  charts: Board.fields.charts,
  updatedAt: Schema.String,
  updatedBy: Schema.String,
});
export type BoardItem = typeof BoardItem.Type;

/**
 * How a stage's server runs. Stages deployed before servers had modes
 * recorded none: their route tells (only request-mode routes carry `c`).
 */
export function stageCompute(stage: Pick<StageItem, 'compute' | 'route'>): WebCompute | undefined {
  if (stage.compute) return stage.compute;
  if (!stage.route?.o) return undefined;
  return stage.route.c === 'r' ? 'request' : 'instance';
}

export const appKey = (name: string) => ({ pk: `APP#${name}`, sk: 'META' });
export const orgKey = (name: string) => ({ pk: `ORG#${name}`, sk: 'META' });
export const stageKey = (app: string, stage: string) => ({ pk: `APP#${app}`, sk: `STAGE#${stage}` });
export const deploymentKey = (app: string, id: string) => ({ pk: `APP#${app}`, sk: `DEP#${id}` });
/** A stage's deployments in `gsi1`, sorted by id (time-sortable). */
export const stageDeploymentsKey = (app: string, stage: string) => `DEPS#${app}#${stage}`;
export const deploymentManifestKey = (id: string) => ({ pk: `DEP#${id}`, sk: 'MANIFEST' });
export const DEPLOYMENT_LOG_PREFIX = 'LOG#';
/** The item counting a deployment's log entries (`entries`), which the batches' prefix doesn't match. */
export const deploymentLogCountKey = (id: string) => ({ pk: `DEP#${id}`, sk: 'LOG' });
/** Entries a deployment's log keeps; later ones aren't written. */
export const DEPLOYMENT_LOG_MAX = 500;
/**
 * A batch of a deployment's event log, after the batches before it: by the
 * time of its first entry, then `seq` (zero-padded or otherwise sortable)
 * among batches of one millisecond.
 */
export const deploymentLogKey = (id: string, firstTs: number, seq: string) => ({
  pk: `DEP#${id}`,
  sk: `${DEPLOYMENT_LOG_PREFIX}${String(Math.max(0, Math.floor(firstTs))).padStart(13, '0')}#${seq}`,
});
export const layoutKey = { pk: 'PLATFORM', sk: 'LAYOUT' } as const;
/** `LAYOUT`'s `deployments` once every deployment is in the layout above. */
export const DEPLOYMENTS_LAYOUT = 2;
export const alertRuleKey = (app: string, id: string) => ({ pk: `APP#${app}`, sk: `ALERT#${id}` });
export const flagKey = (app: string, stage: string, name: string) => ({
  pk: `APP#${app}`,
  sk: `FLAG#${stage}#${name}`,
});
/** Sort key prefix of a stage's flags (`#` ends the stage name, so `pr-1` doesn't match `pr-12`). */
export const flagPrefix = (stage: string) => `FLAG#${stage}#`;
export const experimentKey = (app: string, stage: string, id: string) => ({
  pk: `APP#${app}`,
  sk: `EXP#${stage}#${id}`,
});
export const experimentPrefix = (stage: string) => `EXP#${stage}#`;
export const mutePrefix = (stage?: string) => (stage === undefined ? 'MUTE#' : `MUTE#${stage}#`);
export const muteKey = (app: string, stage: string, issue: string) => ({
  pk: `APP#${app}`,
  sk: `${mutePrefix(stage)}${issue}`,
});
export const boardKey = (app: string) => ({ pk: `APP#${app}`, sk: 'BOARD' });

export function appItem(app: AppItem) {
  return { ...appKey(app.name), gsi1pk: 'APPS', gsi1sk: app.name, ...app };
}

/** An org's item; its apps as a string set, which DynamoDB keeps only while it has any. */
export function orgItem({ apps, ...org }: OrgItem) {
  return {
    ...orgKey(org.name),
    gsi1pk: 'ORGS',
    gsi1sk: org.name,
    ...org,
    ...(apps.length ? { apps: new Set(apps) } : {}),
  };
}

/** An app item from before orgs: its `owners`, and no `org`. */
export interface LegacyApp {
  readonly name: string;
  readonly owners?: ReadonlyArray<string> | undefined;
  readonly org?: string | undefined;
}

/** Where apps from before orgs go: the orgs to make (or add their owners to), and each app's org. */
export interface OrgsMigration {
  readonly orgs: ReadonlyArray<{ readonly name: string; readonly owners: ReadonlyArray<string> }>;
  readonly moves: ReadonlyArray<{ readonly app: string; readonly org: string }>;
}

/**
 * The orgs that keep who manages each app from before orgs (pure): an app
 * with one owner goes to that owner's personal org, and one with several to
 * an org named after it with all of them as owners, so nobody loses an app
 * or gains another's. Apps already in an org stay put.
 */
export function orgsMigration(apps: ReadonlyArray<LegacyApp>): OrgsMigration {
  // Each org's owners by their login lowercased: GitHub logins are case-insensitive.
  const orgs = new Map<string, Map<string, string>>();
  const moves: Array<{ app: string; org: string }> = [];
  for (const app of apps) {
    if (app.org) continue;
    const owners = new Map((app.owners ?? []).map((o) => [o.toLowerCase(), o]));
    const [only] = owners.size === 1 ? owners.values() : [];
    const personal = only === undefined ? undefined : personalOrgName(only);
    const org = personal && validateOrgName(personal) === null ? personal : app.name;
    const members = orgs.get(org) ?? new Map<string, string>();
    for (const [k, o] of owners) if (!members.has(k)) members.set(k, o);
    orgs.set(org, members);
    moves.push({ app: app.name, org });
  }
  return { orgs: [...orgs].map(([name, owners]) => ({ name, owners: [...owners.values()] })), moves };
}

export function stageItem(stage: StageItem) {
  return {
    ...stageKey(stage.app, stage.stage),
    gsi1pk: 'STAGES',
    gsi1sk: `${stage.app}#${stage.stage}`,
    ...stage,
  };
}

/** A deployment's own item: everything but its manifest and event log. */
export function deploymentSummaryItem(dep: DeploymentSummary) {
  return {
    ...deploymentKey(dep.app, dep.id),
    gsi1pk: stageDeploymentsKey(dep.app, dep.stage),
    gsi1sk: dep.id,
    ...dep,
  };
}

/** The item with a deployment's manifest; it names the app, so the deployment's id finds it. */
export function deploymentManifestItem(app: string, id: string, manifest: DeploymentItem['manifest']) {
  return { ...deploymentManifestKey(id), app, ...(manifest ? { manifest } : {}) };
}

/**
 * The items a new deployment is written as (its own, its manifest's, and its
 * log so far), to be written together.
 */
export function deploymentItems(dep: DeploymentItem): ReadonlyArray<Record<string, unknown>> {
  const { manifest, events, ...summary } = dep;
  const kept = events.slice(0, DEPLOYMENT_LOG_MAX);
  const first = kept[0];
  return [
    deploymentSummaryItem(summary),
    deploymentManifestItem(dep.app, dep.id, manifest),
    ...(first
      ? [
          { ...deploymentLogKey(dep.id, first.ts, '0'), events: kept },
          { ...deploymentLogCountKey(dep.id), entries: kept.length },
        ]
      : []),
  ];
}

export function alertRuleItem(rule: AlertRule) {
  return { ...alertRuleKey(rule.app, rule.id), gsi1pk: 'ALERTS', gsi1sk: `${rule.app}#${rule.id}`, ...rule };
}

export function flagItem(flag: FlagItem) {
  return { ...flagKey(flag.app, flag.stage, flag.name), ...flag };
}

export function experimentItem(experiment: ExperimentItem) {
  return { ...experimentKey(experiment.app, experiment.stage, experiment.id), ...experiment };
}
