import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { ensureTable } from '../src/drivers/dynamodb.ts';
import { awsError, type Call, fakeAws, rejection } from './support.ts';

/**
 * A new table in an account whose DynamoDB refuses `refusals` point-in-time
 * recovery changes while it's still turning the table's backups on.
 */
function newTable(refusals: number) {
  const sent: string[] = [];
  let created = false;
  let refused = 0;
  const send = ({ name }: Call) => {
    sent.push(name);
    switch (name) {
      case 'DescribeTableCommand':
        if (!created) throw awsError('ResourceNotFoundException', 'not found');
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
          throw awsError(
            'ContinuousBackupsUnavailableException',
            'Backups are being enabled for the table: shop--prod. Please retry later',
          );
        }
        return {};
      default:
        return {};
    }
  };
  return { send, sent };
}

describe('ensureTable', () => {
  it.effect('turns on point-in-time recovery once DynamoDB has finished enabling a new table’s backups', () =>
    Effect.gen(function* () {
      const { send, sent } = newTable(2);
      const table = yield* fakeAws(send).run(
        ensureTable({ name: 'shop--prod', pk: 'pk', sk: 'sk', pointInTimeRecovery: true }),
      );
      expect(table).toMatchObject({ name: 'shop--prod', created: true });
      expect(sent.filter((name) => name === 'UpdateContinuousBackupsCommand')).toHaveLength(3);
    }),
  );

  it.effect('fails on any other error', () =>
    Effect.gen(function* () {
      const { send } = newTable(0);
      const failing = fakeAws((call) => {
        if (call.name === 'UpdateContinuousBackupsCommand') throw awsError('AccessDeniedException', 'denied');
        return send(call);
      });
      expect(
        yield* failing.run(
          rejection(ensureTable({ name: 'shop--prod', pk: 'pk', pointInTimeRecovery: true })),
        ),
      ).toThrow('denied');
      expect(
        yield* failing.run(
          Effect.flip(ensureTable({ name: 'shop--prod', pk: 'pk', pointInTimeRecovery: true })),
        ),
      ).toMatchObject({
        _tag: 'AwsError',
        code: 'AccessDeniedException',
      });
    }),
  );
});
