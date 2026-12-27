import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { StageItem } from '@ericminassian/platform-control-plane/records';
import type { PlatformConfig, PlatformRuntimeConfig } from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import type { DeployStageResult } from '@ericminassian/platform-engine';
import { describe, expect, it } from 'vitest';
import { CONTROL_PLANE, registerPlatformApp, VAULT } from '../src/control-plane.ts';
import { PHASES, parsePhases } from '../src/phases.ts';

describe('the platform deploy’s phases', () => {
  it('deploys the vault after the control plane, by default and when named', () => {
    expect(PHASES).toEqual(['foundation', 'control-plane', 'vault', 'telemetry']);
    expect(parsePhases([])).toEqual(PHASES);
    expect(parsePhases(['--only', 'vault'])).toEqual(['vault']);
    expect(parsePhases(['--only', 'vault,control-plane'])).toEqual(['control-plane', 'vault']);
    expect(() => parsePhases(['--only', 'vaults'])).toThrow(/--only takes/);
  });
});

describe('recording a platform app’s deploy', () => {
  type Item = Record<string, unknown> & { pk: string; sk: string };
  type Input = Record<string, unknown> & {
    Key: { pk: string; sk: string };
    Item: Item;
    ConditionExpression?: string;
    UpdateExpression?: string;
    ExpressionAttributeValues: Record<string, unknown>;
    TransactItems: Array<{ Put?: { Item: Item }; Update?: Input }>;
  };

  /** The state table as far as the records go: puts and the org's `ADD apps`. */
  const table = (seed: Item[] = []) => {
    const key = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;
    const items = new Map(seed.map((i) => [key(i), i]));
    const update = (input: Input) => {
      const item: Item = items.get(key(input.Key)) ?? { ...input.Key };
      if (input.UpdateExpression === 'ADD apps :app')
        item.apps = new Set([
          ...((item.apps as Set<string> | undefined) ?? []),
          ...(input.ExpressionAttributeValues[':app'] as Set<string>),
        ]);
      items.set(key(input.Key), item);
    };
    const ddb = {
      send: async (command: { constructor: { name: string }; input: Input }) => {
        const { input } = command;
        switch (command.constructor.name) {
          case 'GetCommand':
            return { Item: items.get(key(input.Key)) };
          case 'PutCommand':
            if (input.ConditionExpression && items.has(key(input.Item)))
              throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
            items.set(key(input.Item), input.Item);
            return {};
          case 'UpdateCommand':
            update(input);
            return {};
          case 'TransactWriteCommand':
            for (const t of input.TransactItems) {
              if (t.Put) items.set(key(t.Put.Item), t.Put.Item);
              if (t.Update) update(t.Update);
            }
            return {};
          default:
            throw new Error(`unexpected ${command.constructor.name}`);
        }
      },
    } as unknown as DynamoDBDocumentClient;
    return { ddb, get: (pk: string, sk = 'META') => items.get(`${pk}|${sk}`), items };
  };

  const config = {
    github: { owner: 'eric', repo: 'platform', ownerId: 1, repoId: 2 },
    members: [
      { github: 'eric', role: 'admin' },
      { github: 'ana', role: 'member' },
    ],
  } as PlatformConfig;
  const runtime = { stateTable: 'platform' } as PlatformRuntimeConfig;
  const manifest = parseManifestSync({
    name: 'vault',
    listed: false,
    web: { server: 'src/server.ts', static: 'web/dist' },
    auth: true,
    db: true,
  });
  const result = {
    host: 'vault.example.com',
    url: 'https://vault.example.com',
    compute: 'request',
    requestFunction: { name: 'vault--prod--web', urlDomain: 'x.lambda-url.on.aws', version: '3' },
    route: { v: 1, app: 'vault', stage: 'prod', d: 'd1', spa: 1 },
    resources: [],
  } as unknown as DeployStageResult;

  const steps = [{ name: 'server', ms: 812, note: '1.2 MB of code, 340.5 kB zipped' }];

  it('registers the vault in the admin’s org, as the control plane is, and keeps it unlisted', async () => {
    const t = table();
    await registerPlatformApp(
      t.ddb,
      config,
      runtime,
      VAULT,
      manifest,
      'd1',
      result,
      { sdk: '0.13.0', steps },
      'now',
    );
    expect(t.get('APP#vault')).toMatchObject({
      name: 'vault',
      repo: 'eric/platform',
      description: VAULT.description,
      org: 'eric',
      createdBy: 'foundation',
      createdAt: 'now',
    });
    expect(t.get('ORG#eric')).toMatchObject({
      members: [{ github: 'eric', role: 'owner' }],
      apps: new Set(['vault']),
    });
    expect(t.get('APP#vault', 'DEP#d1')).toMatchObject({
      app: 'vault',
      stage: 'prod',
      actor: 'foundation',
      status: 'succeeded',
      sdk: '0.13.0',
      version: '3',
      build: steps,
    });
    expect(t.get('APP#vault', 'DEP#d1')).not.toHaveProperty('changes');
    expect(t.get('DEP#d1', 'MANIFEST')).toMatchObject({
      app: 'vault',
      manifest: { name: 'vault', listed: false },
    });
    const stage = t.get('APP#vault', 'STAGE#prod');
    expect(stage).toMatchObject({
      host: 'vault.example.com',
      url: 'https://vault.example.com',
      currentDeployment: 'd1',
      currentRevision: '3',
      compute: 'request',
      status: 'active',
      preview: false,
    });

    // A later deploy leaves the app's record as it was, and keeps the deployment before to roll back to.
    await registerPlatformApp(
      t.ddb,
      config,
      runtime,
      VAULT,
      { ...manifest, storage: ['exports'] },
      'd2',
      result,
      {
        sdk: '0.13.0',
        steps,
        prev: stage as unknown as StageItem,
      },
      'later',
    );
    expect(t.get('APP#vault')).toMatchObject({ createdAt: 'now' });
    expect(t.get('APP#vault', 'STAGE#prod')).toMatchObject({
      currentDeployment: 'd2',
      previousDeployment: 'd1',
      previousRevision: '3',
      createdAt: 'now',
      updatedAt: 'later',
    });
    // What the console shows of its config: how it differs from the deployment it replaced.
    expect(t.get('APP#vault', 'DEP#d2')).toMatchObject({
      changes: [{ change: 'added', what: 'store', name: 'exports' }],
    });
  });

  it('puts the vault in an org of its own when the platform has several admins', async () => {
    const t = table();
    const admins: PlatformConfig = {
      ...config,
      members: [...config.members, { github: 'cy', role: 'admin' }],
    };
    await registerPlatformApp(
      t.ddb,
      admins,
      runtime,
      VAULT,
      manifest,
      'd1',
      result,
      { sdk: '0.13.0', steps },
      'now',
    );
    expect(t.get('APP#vault')).toMatchObject({ org: 'vault' });
    expect(t.get('ORG#vault')).toMatchObject({
      members: [
        { github: 'eric', role: 'owner' },
        { github: 'cy', role: 'owner' },
      ],
      apps: new Set(['vault']),
    });
  });

  it('names each app as the platform does, and only the control plane needs every app in an org', () => {
    expect([CONTROL_PLANE.name, CONTROL_PLANE.dir]).toEqual(['platform', 'services/control-plane']);
    expect([VAULT.name, VAULT.dir]).toEqual(['vault', 'services/vault']);
    expect([CONTROL_PLANE.needsOrgs, VAULT.needsOrgs]).toEqual([true, undefined]);
  });
});
