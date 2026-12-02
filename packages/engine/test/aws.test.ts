import { GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';
import { send } from '../src/aws.ts';
import { AwsError, ignoreNotFound } from '../src/errors.ts';
import { awsError, fakeAws, until } from './support.ts';

const command = new GetFunctionConfigurationCommand({ FunctionName: 'shop--prod--worker' });
const reason = (cause: unknown) => AwsError.classify(command, cause).reason._tag;
const withStatus = (name: string, status: number, message = name) =>
  Object.assign(awsError(name, message), { $metadata: { httpStatusCode: status } });

describe('an AWS failure', () => {
  it('keeps what the service said, and names the operation', () => {
    const e = AwsError.classify(command, withStatus('AccessDeniedException', 403, 'not allowed'));
    expect(e).toMatchObject({
      _tag: 'AwsError',
      operation: 'GetFunctionConfiguration',
      code: 'AccessDeniedException',
      message: 'not allowed',
      status: 403,
    });
  });

  it('is classified by the tables the drivers used to match by name', () => {
    expect(reason(awsError('ResourceNotFoundException'))).toBe('NotFound');
    expect(reason(awsError('NoSuchKey'))).toBe('NotFound');
    expect(reason(awsError('AWS.SimpleQueueService.NonExistentQueue'))).toBe('NotFound');
    expect(reason(withStatus('UnknownError', 404))).toBe('NotFound');
    // A 404 that names a conflict isn't one.
    expect(reason(withStatus('ConflictException', 404))).toBe('Conflict');
    expect(reason(awsError('NotImplemented'))).toBe('NotImplemented');
    expect(reason(awsError('InternalFailure', 'CreateWebFunctionEndpoint is not implemented'))).toBe(
      'NotImplemented',
    );
    expect(reason(awsError('UnknownOperationException'))).toBe('NotImplemented');
    expect(
      reason(
        awsError(
          'InvalidParameterValueException',
          'The role defined for the function cannot be assumed by Lambda.',
        ),
      ),
    ).toBe('RolePropagation');
    expect(reason(awsError('ValidationException', 'Unable to assume role arn:aws:iam::1:role/x'))).toBe(
      'RolePropagation',
    );
    expect(
      reason(
        awsError(
          'ValidationException',
          'The execution role you provide must allow AWS EventBridge Scheduler',
        ),
      ),
    ).toBe('RolePropagation');
    // Lambda's other bad parameters aren't.
    expect(reason(awsError('InvalidParameterValueException', 'Unzipped size must be smaller'))).toBe('Other');
    expect(reason(awsError('ResourceAlreadyExistsException'))).toBe('AlreadyExists');
    expect(reason(awsError('ParameterAlreadyExists'))).toBe('AlreadyExists');
    expect(reason(awsError('ResourceConflictException'))).toBe('Conflict');
    expect(reason(awsError('PreconditionFailedException'))).toBe('Conflict');
    expect(reason(awsError('ThrottlingException'))).toBe('Throttled');
    expect(reason(withStatus('Whatever', 429))).toBe('Throttled');
    expect(reason(awsError('AccessDeniedException'))).toBe('Other');
    expect(reason('a string')).toBe('Other');
  });
});

describe('send', () => {
  it.effect('answers what the service answered, and fails with the classified error', () =>
    Effect.gen(function* () {
      const aws = fakeAws(({ input }) => {
        if (input.FunctionName === 'gone') throw awsError('ResourceNotFoundException');
        return { FunctionName: input.FunctionName, Role: 'r' };
      });
      expect(yield* aws.run(send('lambda', command))).toMatchObject({ Role: 'r' });
      const missing = send('lambda', new GetFunctionConfigurationCommand({ FunctionName: 'gone' }));
      expect(yield* aws.run(Effect.flip(missing))).toMatchObject({ reason: { _tag: 'NotFound' } });
      expect(yield* aws.run(ignoreNotFound(missing))).toBeUndefined();
    }),
  );

  it.effect('aborts the request in flight when its fiber is interrupted', () =>
    Effect.gen(function* () {
      const aborted: string[] = [];
      let started = false;
      const aws = fakeAws(
        ({ name, signal }) =>
          new Promise((_resolve, reject) => {
            started = true;
            signal?.addEventListener('abort', () => {
              aborted.push(name);
              reject(new Error('aborted'));
            });
          }),
      );
      const fiber = yield* Effect.forkChild(Effect.provide(send('lambda', command), aws.layer));
      yield* until('the request', () => started);
      yield* Fiber.interrupt(fiber);
      expect(aborted).toEqual(['GetFunctionConfigurationCommand']);
    }),
  );
});
