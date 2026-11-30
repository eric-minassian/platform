import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureTable } from '../src/drivers/dynamodb.ts';
import type { EngineContext } from '../src/util.ts';

/**
 * A new table in a context whose DynamoDB refuses `refusals` point-in-time
 * recovery changes while it's still turning the table's backups on.
 */
function newTable(refusals: number) {
  const sent: string[] = [];
  let created = false;
  let refused = 0;
  const send = async (cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    sent.push(name);
    switch (name) {
      case 'DescribeTableCommand':
        if (!created) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
        return {
          Table: {
            TableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/shop--prod',
            TableStatus: 'ACTIVE',
          },
        };
      case 'CreateTableCommand':
        created = true;
        return { TableDescription: { TableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/shop--prod' } };
      case 'DescribeContinuousBackupsCommand':
        return {
          ContinuousBackupsDescription: {
            PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
          },
        };
      case 'UpdateContinuousBackupsCommand':
        if (refused < refusals) {
          refused++;
          throw Object.assign(
            new Error('Backups are being enabled for the table: shop--prod. Please retry later'),
            {
              name: 'ContinuousBackupsUnavailableException',
            },
          );
        }
        return {};
      default:
        return {};
    }
  };
  const ctx = {
    clients: new Proxy({}, { get: () => ({ send }) }),
    region: 'us-east-1',
    target: 'aws',
    log: () => {},
    accountId: async () => '111122223333',
  } as unknown as EngineContext;
  return { ctx, sent };
}

describe('ensureTable', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('turns on point-in-time recovery once DynamoDB has finished enabling a new table’s backups', async () => {
    vi.useFakeTimers();
    const { ctx, sent } = newTable(2);
    const done = ensureTable(ctx, { name: 'shop--prod', pk: 'pk', sk: 'sk', pointInTimeRecovery: true });
    await vi.runAllTimersAsync();
    await expect(done).resolves.toMatchObject({ name: 'shop--prod', created: true });
    expect(sent.filter((name) => name === 'UpdateContinuousBackupsCommand')).toHaveLength(3);
  });

  it('fails on any other error', async () => {
    const { ctx } = newTable(0);
    const failing = {
      ...ctx,
      clients: new Proxy(
        {},
        {
          get: () => ({
            send: async (cmd: { constructor: { name: string } }) => {
              if (cmd.constructor.name === 'UpdateContinuousBackupsCommand')
                throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
              return (ctx.clients.dynamodb as unknown as { send: (c: unknown) => Promise<unknown> }).send(
                cmd,
              );
            },
          }),
        },
      ),
    } as unknown as EngineContext;
    await expect(
      ensureTable(failing, { name: 'shop--prod', pk: 'pk', pointInTimeRecovery: true }),
    ).rejects.toMatchObject({ name: 'AccessDeniedException' });
  });
});
