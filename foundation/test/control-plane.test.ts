import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { moveAppsIntoOrgs, repoVisibilityOf } from '../src/control-plane.ts';

describe('the control plane’s own deploy', () => {
  it('takes its repository’s visibility from the Actions event it runs in', () => {
    // A `workflow_run` payload, as deploy-platform.yml runs on.
    expect(
      repoVisibilityOf({
        action: 'completed',
        repository: { full_name: 'o/platform', visibility: 'public' },
      }),
    ).toBe('public');
    expect(repoVisibilityOf({ repository: { visibility: 'private' } })).toBe('private');
    expect(repoVisibilityOf({ repository: { visibility: 'secret' } })).toBeUndefined();
    expect(repoVisibilityOf({ repository: {} })).toBeUndefined();
    expect(repoVisibilityOf(null)).toBeUndefined();
  });
});

describe('moving apps from before orgs into orgs', () => {
  type Item = Record<string, unknown> & { pk: string; sk: string };
  interface Update {
    Key: { pk: string; sk: string };
    UpdateExpression: string;
    ConditionExpression?: string;
    ExpressionAttributeValues: Record<string, unknown>;
  }
  /** What the move sends, as the fake reads it. */
  interface Input {
    Key: { pk: string; sk: string };
    Item: Item;
    ExpressionAttributeValues: Record<string, unknown>;
    TransactItems: Array<{ Update: Update }>;
  }

  /** The state table as far as the move reads and writes it. */
  const table = (items: Item[]) => {
    const key = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;
    const byKey = new Map<string, Item>(items.map((i) => [key(i), { ...i }]));
    const conditionFailed = () =>
      Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
    const update = (input: Update): Item => {
      const item = byKey.get(key(input.Key));
      const v = input.ExpressionAttributeValues;
      if (input.ConditionExpression?.includes('attribute_exists(pk)') && !item) throw conditionFailed();
      if (input.ConditionExpression?.includes('attribute_not_exists(org)') && item?.org)
        throw conditionFailed();
      if (input.ConditionExpression === 'version = :version' && item?.version !== v[':version'])
        throw conditionFailed();
      const next: Item = { ...item, ...input.Key };
      if (input.UpdateExpression === 'SET org = :org') next.org = v[':org'];
      else if (input.UpdateExpression === 'ADD apps :app')
        next.apps = new Set([
          ...((item?.apps as Set<string> | undefined) ?? []),
          ...(v[':app'] as Set<string>),
        ]);
      else if (input.UpdateExpression.startsWith('SET members')) {
        next.members = v[':members'];
        next.version = v[':next'];
      } else throw new Error(`unexpected update ${input.UpdateExpression}`);
      return next;
    };
    const ddb = {
      send: async (command: { constructor: { name: string }; input: Input }) => {
        const { input } = command;
        switch (command.constructor.name) {
          case 'QueryCommand':
            return {
              Items: [...byKey.values()].filter((i) => i.gsi1pk === input.ExpressionAttributeValues[':p']),
            };
          case 'GetCommand':
            return { Item: byKey.get(key(input.Key)) };
          case 'PutCommand':
            if (byKey.has(key(input.Item))) throw conditionFailed();
            byKey.set(key(input.Item), input.Item);
            return {};
          case 'UpdateCommand': {
            const next = update(input as unknown as Update);
            byKey.set(key(next), next);
            return {};
          }
          case 'TransactWriteCommand': {
            try {
              const next = input.TransactItems.map((t) => update(t.Update));
              for (const n of next) byKey.set(key(n), n);
              return {};
            } catch {
              throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
            }
          }
          default:
            throw new Error(`unexpected ${command.constructor.name}`);
        }
      },
    } as unknown as DynamoDBDocumentClient;
    return { ddb, get: (pk: string) => byKey.get(`${pk}|META`) };
  };

  const legacy = (name: string, owners: string[]) => ({
    pk: `APP#${name}`,
    sk: 'META',
    gsi1pk: 'APPS',
    gsi1sk: name,
    name,
    repo: `${owners[0]}/${name}`,
    owners,
    createdBy: owners[0],
    createdAt: 'x',
  });

  it("puts each app in its one owner's personal org, or a shared one, once", async () => {
    const t = table([legacy('atlas', ['Eric']), legacy('encore', ['eric']), legacy('duo', ['eric', 'ana'])]);
    const plan = await moveAppsIntoOrgs(t.ddb, 'platform', 'now');
    expect(plan.moves).toEqual([
      { app: 'atlas', org: 'eric' },
      { app: 'encore', org: 'eric' },
      { app: 'duo', org: 'duo' },
    ]);
    expect([t.get('APP#atlas')?.org, t.get('APP#encore')?.org, t.get('APP#duo')?.org]).toEqual([
      'eric',
      'eric',
      'duo',
    ]);
    // Owners keep their `owners` for the control plane the deploy replaces.
    expect(t.get('APP#atlas')?.owners).toEqual(['Eric']);
    expect(t.get('ORG#eric')).toMatchObject({
      gsi1pk: 'ORGS',
      members: [{ github: 'Eric', role: 'owner', addedAt: 'now', addedBy: 'platform' }],
      apps: new Set(['atlas', 'encore']),
      version: 1,
    });
    const duo = t.get('ORG#duo')?.members as Array<{ github: string }> | undefined;
    expect(duo?.map((m) => m.github)).toEqual(['eric', 'ana']);

    // A second run finds nothing to move.
    expect(await moveAppsIntoOrgs(t.ddb, 'platform', 'later')).toEqual({ orgs: [], moves: [] });
  });

  it('adds owners an org of that name lacks', async () => {
    const t = table([
      legacy('duo', ['eric', 'ana']),
      {
        pk: 'ORG#duo',
        sk: 'META',
        gsi1pk: 'ORGS',
        gsi1sk: 'duo',
        name: 'duo',
        members: [{ github: 'eric', role: 'owner', addedAt: 'x', addedBy: 'eric' }],
        createdBy: 'eric',
        createdAt: 'x',
        version: 4,
      },
    ]);
    await moveAppsIntoOrgs(t.ddb, 'platform', 'now');
    expect(t.get('ORG#duo')).toMatchObject({
      members: [
        { github: 'eric', role: 'owner', addedAt: 'x', addedBy: 'eric' },
        { github: 'ana', role: 'owner', addedAt: 'now', addedBy: 'platform' },
      ],
      apps: new Set(['duo']),
      version: 5,
    });
  });
});
