import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  appItem,
  appKey,
  deploymentItems,
  deploymentManifestKey,
  type LegacyApp,
  type OrgItem,
  orgItem,
  orgKey,
  type OrgsMigration,
  orgsMigration,
  type StageItem,
  stageCompute,
  stageItem,
  stageKey,
} from '@ericminassian/platform-control-plane/records';
import {
  type ArtifactFile,
  type BuildStep,
  type ManifestChange,
  manifestChanges,
  names,
  newDeploymentId,
  type PlatformConfig,
  type PlatformRuntimeConfig,
  PROD_STAGE,
  platformNames,
  RepoVisibility,
  ResolvedManifest,
  webComputeFor,
} from '@ericminassian/platform-core';
import { Aws, type DeployStageResult, StageEngine } from '@ericminassian/platform-engine';
import { Effect, Option, Schema } from 'effect';

/**
 * An app of the platform's own that its deploy ships (stage prod), never the
 * API: built from `dir` in this repository and deployed with the engine like
 * any other app, then recorded as the API would have.
 */
export interface PlatformApp {
  /** Its name, which its plat.config.ts must give. */
  readonly name: string;
  /** Its directory in this repository. */
  readonly dir: string;
  /** What the console says it is, from its first deploy on. */
  readonly description: string;
  /** Every app must be in an org before it goes live: it reads them so (`moveAppsIntoOrgs`). */
  readonly needsOrgs?: boolean;
}

/** The control plane: console, API, deployer. It can't deploy itself. */
export const CONTROL_PLANE: PlatformApp = {
  name: platformNames.controlPlaneApp,
  dir: 'services/control-plane',
  description: 'The platform control plane: console, API, deployer and telemetry.',
  needsOrgs: true,
};

/**
 * The vault: every `e2ee` app's users' keys pass through it, so its code comes
 * from here alone (the API refuses to change it).
 */
export const VAULT: PlatformApp = {
  name: platformNames.vaultApp,
  dir: 'services/vault',
  description:
    "The platform's vault: holds each user's end-to-end encryption key and hands each app its own.",
};

const isRepoVisibility = (v: unknown): v is RepoVisibility =>
  (RepoVisibility.literals as readonly unknown[]).includes(v);

/**
 * The repository's visibility in a GitHub Actions event payload
 * (`GITHUB_EVENT_PATH`). An app's CI deploy records it from its OIDC token
 * through the API, which the control plane's own deploy doesn't go through,
 * so the public directory would never link the platform's repo otherwise.
 */
export function repoVisibilityOf(event: unknown): RepoVisibility | undefined {
  const repository =
    typeof event === 'object' && event !== null ? (event as { repository?: unknown }).repository : undefined;
  const visibility =
    typeof repository === 'object' && repository !== null
      ? (repository as { visibility?: unknown }).visibility
      : undefined;
  return isRepoVisibility(visibility) ? visibility : undefined;
}

/** The visibility of the repository this deploy runs from in GitHub Actions; none when run by hand. */
function actionsRepoVisibility(): RepoVisibility | undefined {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return undefined;
  try {
    return repoVisibilityOf(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

type DeployResult = DeployStageResult;

/** A step of a platform app's deploy outside the engine (its build, its records) failed. */
export class PlatformAppDeployFailed extends Schema.TaggedError<
  PlatformAppDeployFailed,
  { readonly brand: unique symbol }
>()('PlatformAppDeployFailed', { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

const step = <A>(what: string, f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) =>
      new PlatformAppDeployFailed({
        message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });

/**
 * Build `app` and deploy it (stage prod) with the engine, like any other
 * app, then record it. `roleArn` is the control plane's privileged role;
 * without one the engine makes the stage its own scoped role, as for any app.
 */
export const deployPlatformApp = Effect.fn('deployPlatformApp')(function* (opts: {
  app: PlatformApp;
  config: PlatformConfig;
  runtime: PlatformRuntimeConfig;
  roleArn?: string;
  repoRoot: string;
}) {
  const { app, runtime } = opts;
  const engine = yield* StageEngine;
  const ddb = documentClient((yield* Aws).clients.dynamodb);
  const spec = '@ericminassian/plat';
  const build = yield* step(`could not build ${app.dir}`, async () => {
    const cli = (await import(spec)) as {
      buildApp(opts: { cwd: string }): Promise<{
        manifest: ResolvedManifest;
        files: Partial<Record<ArtifactFile, string>>;
        steps: ReadonlyArray<BuildStep>;
      }>;
    };
    return cli.buildApp({ cwd: join(opts.repoRoot, app.dir) });
  });
  // Its records and its route are the name's: another name would deploy a stranger.
  if (build.manifest.name !== app.name)
    return yield* new PlatformAppDeployFailed({
      message: `${app.dir}/plat.config.ts is named "${build.manifest.name}", not "${app.name}"`,
    });
  const deploymentId = newDeploymentId();
  const upload = (file: ArtifactFile) => {
    const path = build.files[file];
    if (!path) return Effect.succeed(undefined);
    return engine.putArtifact(
      runtime,
      names.artifactKey(build.manifest.name, PROD_STAGE, deploymentId, file),
      readFileSync(path),
    );
  };
  const [server, worker, stat] = yield* Effect.all(
    [upload('server.zip'), upload('worker.zip'), upload('static.zip')],
    { concurrency: 'unbounded' },
  );
  yield* upload('manifest.json');
  const prev = yield* step(`could not read ${app.name}’s stage`, () => getStage(ddb, runtime, app.name));
  // Platform apps build with the workspace's SDK.
  const sdk = (
    JSON.parse(readFileSync(join(opts.repoRoot, 'packages/sdk/package.json'), 'utf8')) as { version: string }
  ).version;
  const choice = webComputeFor({
    setting: build.manifest.web?.compute ?? 'auto',
    stage: PROD_STAGE,
    current: prev ? stageCompute(prev) : undefined,
    sdk,
  });
  if ('error' in choice) return yield* new PlatformAppDeployFailed({ message: choice.error });
  if (app.needsOrgs)
    yield* step('could not move apps into orgs', () => moveAppsIntoOrgs(ddb, runtime.stateTable));
  // As the control plane's deployer does: the stage is marked before the route can change, and the
  // record written after the deploy clears it. A deploy that died in between leaves the mark, and the
  // next one reads the route store instead of the record.
  if (prev)
    yield* step(`could not mark ${app.name}’s stage`, () =>
      ddb.send(
        new UpdateCommand({
          TableName: runtime.stateTable,
          Key: stageKey(app.name, PROD_STAGE),
          UpdateExpression: 'SET routePending = :d',
          ExpressionAttributeValues: { ':d': deploymentId },
        }),
      ),
    );
  const result = yield* engine.deployStage({
    manifest: build.manifest,
    stage: PROD_STAGE,
    deploymentId,
    platform: runtime,
    artifacts: {
      ...(server ? { server } : {}),
      ...(worker ? { worker } : {}),
      ...(stat ? { static: stat } : {}),
    },
    ...(opts.roleArn ? { roleArn: opts.roleArn } : {}),
    webMode: 'function',
    webCompute: choice.compute,
    logRetentionDays: 30,
    // The route the platform's last deploy or a rollback recorded, which spares the engine a billed
    // read of the route store; with no record yet, or one marked as possibly out of date, the
    // engine reads it.
    ...(prev && !prev.routePending ? { liveRoute: prev.route ?? null } : {}),
  });
  yield* step(`could not record ${app.name}’s deployment`, () =>
    registerPlatformApp(ddb, opts.config, runtime, app, build.manifest, deploymentId, result, {
      sdk,
      steps: build.steps,
      ...(prev ? { prev } : {}),
    }),
  );
  return { ...result, deploymentId };
});

const documentClient = (client: Parameters<typeof DynamoDBDocumentClient.from>[0]) =>
  DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });

/** What a DynamoDB call rejected with, by name. */
const failedWith = (err: unknown, name: string) => (err as { name?: string }).name === name;

/**
 * Makes an org with `owners` as its owners, or adds those it lacks to an
 * org of that name, as `platform`.
 */
async function ensureOrg(
  ddb: Pick<DynamoDBDocumentClient, 'send'>,
  TableName: string,
  name: string,
  owners: ReadonlyArray<string>,
  now: string,
): Promise<void> {
  const members = owners.map((github) => ({
    github,
    role: 'owner' as const,
    addedAt: now,
    addedBy: 'platform',
  }));
  const org: OrgItem = { name, members, apps: [], createdBy: 'platform', createdAt: now, version: 1 };
  try {
    await ddb.send(
      new PutCommand({ TableName, Item: orgItem(org), ConditionExpression: 'attribute_not_exists(pk)' }),
    );
    return;
  } catch (err) {
    if (!failedWith(err, 'ConditionalCheckFailedException')) throw err;
  }
  const { Item } = await ddb.send(new GetCommand({ TableName, Key: orgKey(name), ConsistentRead: true }));
  const read = Item as Partial<Pick<OrgItem, 'members' | 'version'>> | undefined;
  const current = read?.members ?? [];
  const missing = members.filter(
    (m) => !current.some((c) => c.github.toLowerCase() === m.github.toLowerCase()),
  );
  if (missing.length === 0) return;
  await ddb.send(
    new UpdateCommand({
      TableName,
      Key: orgKey(name),
      UpdateExpression: 'SET members = :members, version = :next',
      ConditionExpression: 'version = :version',
      ExpressionAttributeValues: {
        ':members': [...current, ...missing],
        ':version': read?.version,
        ':next': (read?.version ?? 0) + 1,
      },
    }),
  );
}

/** Registers `app` in `org` (which must exist), with the org's apps; nothing if it's registered already. */
async function addAppToOrg(ddb: DynamoDBDocumentClient, TableName: string, app: string, org: string) {
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName,
              Key: appKey(app),
              UpdateExpression: 'SET org = :org',
              ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(org)',
              ExpressionAttributeValues: { ':org': org },
            },
          },
          {
            Update: {
              TableName,
              Key: orgKey(org),
              UpdateExpression: 'ADD apps :app',
              ConditionExpression: 'attribute_exists(pk)',
              ExpressionAttributeValues: { ':app': new Set([app]) },
            },
          },
        ],
      }),
    );
  } catch (err) {
    // Moved by another deploy meanwhile.
    if (!failedWith(err, 'TransactionCanceledException')) throw err;
  }
}

/**
 * Puts apps registered before orgs into orgs (`orgsMigration`): run before
 * each control plane deploy, since the control plane needs every app in an
 * org. It only adds (`org`, the orgs): the control plane it replaces reads
 * the apps' `owners`, which stay. A query once every app has an org.
 */
export async function moveAppsIntoOrgs(
  ddb: DynamoDBDocumentClient,
  TableName: string,
  now = new Date().toISOString(),
): Promise<OrgsMigration> {
  const apps: LegacyApp[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'APPS' },
        ExclusiveStartKey,
      }),
    );
    apps.push(...((res.Items ?? []) as LegacyApp[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  const plan = orgsMigration(apps);
  for (const org of plan.orgs) await ensureOrg(ddb, TableName, org.name, org.owners, now);
  for (const move of plan.moves) await addAppToOrg(ddb, TableName, move.app, move.org);
  return plan;
}

async function getStage(ddb: DynamoDBDocumentClient, runtime: PlatformRuntimeConfig, app: string) {
  const res = await ddb.send(
    new GetCommand({ TableName: runtime.stateTable, Key: stageKey(app, PROD_STAGE) }),
  );
  return res.Item as StageItem | undefined;
}

/**
 * How `manifest` differs from what the stage ran before: undefined on its first deploy, or when that wasn't
 * kept.
 */
async function changesSince(
  ddb: Pick<DynamoDBDocumentClient, 'send'>,
  TableName: string,
  prev: StageItem | undefined,
  manifest: ResolvedManifest,
): Promise<ManifestChange[] | undefined> {
  if (!prev?.currentDeployment) return undefined;
  const { Item } = await ddb.send(
    new GetCommand({ TableName, Key: deploymentManifestKey(prev.currentDeployment) }),
  );
  // Decoded for the defaults of what a manifest from before had no say on.
  const before = Schema.decodeUnknownOption(ResolvedManifest)(Item?.manifest);
  return Option.isSome(before) ? manifestChanges(before.value, manifest) : undefined;
}

/**
 * Write the records the API would have written for a deploy, so the console
 * lists the app (the public directory too, if its manifest says `listed`),
 * the pinger checks it, and rollback has a previous deployment to return to.
 */
export async function registerPlatformApp(
  ddb: Pick<DynamoDBDocumentClient, 'send'>,
  config: PlatformConfig,
  runtime: PlatformRuntimeConfig,
  platformApp: PlatformApp,
  manifest: ResolvedManifest,
  deploymentId: string,
  result: DeployResult,
  build: { sdk: string; steps: ReadonlyArray<BuildStep>; prev?: StageItem },
  now = new Date().toISOString(),
): Promise<void> {
  const TableName = runtime.stateTable;
  const admins = config.members.filter((m) => m.role === 'admin').map((m) => m.github);
  const app = platformApp.name;

  // The first deploy registers the app, in the org apps from before orgs with these owners would go to.
  const [org] = orgsMigration([{ name: app, owners: admins }]).orgs;
  if (org) {
    const { Item } = await ddb.send(new GetCommand({ TableName, Key: appKey(app) }));
    if (!Item) {
      await ensureOrg(ddb, TableName, org.name, org.owners, now);
      await ddb
        .send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName,
                  Item: appItem({
                    name: app,
                    repo: `${config.github.owner}/${config.github.repo}`,
                    description: platformApp.description,
                    org: org.name,
                    createdBy: 'foundation',
                    createdAt: now,
                  }),
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Update: {
                  TableName,
                  Key: orgKey(org.name),
                  UpdateExpression: 'ADD apps :app',
                  ExpressionAttributeValues: { ':app': new Set([app]) },
                },
              },
            ],
          }),
        )
        .catch((err: unknown) => {
          if (!failedWith(err, 'TransactionCanceledException')) throw err;
        });
    }
  }
  const repoVisibility = actionsRepoVisibility();
  if (repoVisibility) {
    await ddb.send(
      new UpdateCommand({
        TableName,
        Key: appKey(app),
        UpdateExpression: 'SET repoVisibility = :v',
        ExpressionAttributeValues: { ':v': repoVisibility },
      }),
    );
  }

  const { prev } = build;
  const changes = await changesSince(ddb, TableName, prev, manifest);
  const revisionId = result.webFunction?.revisionId;
  const version = result.requestFunction?.version;
  // The chooser's estimate stays; its count toward a switch starts over in a new mode.
  const sameMode = prev !== undefined && stageCompute(prev) === result.compute;
  // A deployment is several items (its own, its manifest's, its log), written together.
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: deploymentItems({
        id: deploymentId,
        app,
        stage: PROD_STAGE,
        status: 'succeeded',
        actor: 'foundation',
        manifest,
        url: result.url,
        events: [{ ts: Date.now(), level: 'info', msg: 'deployed by the foundation' }],
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        sdk: build.sdk,
        build: build.steps,
        ...(changes ? { changes } : {}),
        ...(result.compute ? { compute: result.compute } : {}),
        ...(result.route ? { route: result.route } : {}),
        ...(revisionId ? { revisionId } : {}),
        ...(version ? { version } : {}),
      }).map((Item) => ({ Put: { TableName, Item } })),
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName,
      Item: stageItem({
        app,
        stage: PROD_STAGE,
        host: result.host,
        url: result.url,
        status: 'active',
        preview: false,
        currentDeployment: deploymentId,
        ...(prev?.currentDeployment ? { previousDeployment: prev.currentDeployment } : {}),
        ...((revisionId ?? version) ? { currentRevision: revisionId ?? version } : {}),
        ...(prev?.currentRevision ? { previousRevision: prev.currentRevision } : {}),
        ...(result.compute ? { compute: result.compute } : {}),
        ...(prev?.computeEstimate ? { computeEstimate: prev.computeEstimate } : {}),
        ...(sameMode && prev?.computeStreak ? { computeStreak: prev.computeStreak } : {}),
        ...(result.route ? { route: result.route } : {}),
        ...(prev?.route ? { previousRoute: prev.route } : {}),
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      }),
    }),
  );
}
