import {
  DeleteParameterCommand,
  DeleteParametersCommand,
  GetParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
} from '@aws-sdk/client-ssm';
import { Effect } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound } from '../errors.ts';

export const getParameter = Effect.fn('getParameter')(function* (name: string, decrypt: boolean = true) {
  const res = yield* ignoreNotFound(
    send('ssm', new GetParameterCommand({ Name: name, WithDecryption: decrypt })),
  );
  return res?.Parameter?.Value;
});

export const putParameter = Effect.fn('putParameter')(function* (spec: {
  name: string;
  value: string;
  secure?: boolean;
  description?: string;
}) {
  yield* send(
    'ssm',
    new PutParameterCommand({
      Name: spec.name,
      Value: spec.value,
      Type: spec.secure ? 'SecureString' : 'String',
      Description: spec.description,
      Overwrite: true,
      Tier: Buffer.byteLength(spec.value) > 4096 ? 'Advanced' : 'Standard',
    }),
  );
});

/** Create the parameter only if it doesn't exist (e.g. a generated key). Returns the current value. */
export const ensureParameterOnce = Effect.fn('ensureParameterOnce')(
  function* (spec: { name: string; secure?: boolean; description?: string; generate: () => string }) {
    const current = yield* getParameter(spec.name);
    if (current !== undefined) return current;
    const value = spec.generate();
    const created = yield* send(
      'ssm',
      new PutParameterCommand({
        Name: spec.name,
        Value: value,
        Type: spec.secure ? 'SecureString' : 'String',
        Description: spec.description,
        // Never overwrite: a concurrent creator may have won, and its value is the one in use.
        Overwrite: false,
      }),
    ).pipe(
      Effect.as(undefined),
      Effect.catchIf(
        (e) => e.code === 'ParameterAlreadyExists',
        (e) =>
          Effect.flatMap(getParameter(spec.name), (winner) =>
            winner === undefined ? Effect.fail(e) : Effect.succeed({ winner }),
          ),
      ),
    );
    if (created) return created.winner;
    yield* Effect.logInfo('created parameter');
    return value;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `parameter ${spec.name}` }),
);

export const deleteParameter = Effect.fn('deleteParameter')(function* (name: string) {
  yield* ignoreNotFound(send('ssm', new DeleteParameterCommand({ Name: name })));
});

export const deleteParametersByPath = Effect.fn('deleteParametersByPath')(function* (path: string) {
  const names: string[] = [];
  let NextToken: string | undefined;
  do {
    const res = yield* ignoreNotFound(
      send('ssm', new GetParametersByPathCommand({ Path: path, Recursive: true, NextToken })),
    );
    if (!res) break;
    for (const p of res.Parameters ?? []) if (p.Name) names.push(p.Name);
    NextToken = res.NextToken;
  } while (NextToken);
  for (let i = 0; i < names.length; i += 10) {
    yield* send('ssm', new DeleteParametersCommand({ Names: names.slice(i, i + 10) }));
  }
  return names.length;
});
