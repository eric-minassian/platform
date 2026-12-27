import { assert, describe, it } from '@effect/vitest';
import { payloadJsonSchema } from '@ericminassian/platform-core';
import { Effect, Option, Schema } from 'effect';
import { payloadCheck } from '../src/payloads.ts';

/** Checks values as the control plane does those of an app that declares `schema`. */
const checking = (schema: unknown) => Effect.map(payloadCheck(schema), (check) => Option.getOrThrow(check));

const digest = payloadJsonSchema(
  Schema.Struct({ to: Schema.NonEmptyString, items: Schema.optional(Schema.Int) }),
);

describe('payloads', () => {
  it.effect('says what doesn’t fit, field by field', () =>
    Effect.gen(function* () {
      const check = yield* checking(digest);
      assert.isUndefined(check({ to: 'a@example.com', items: 3 }));
      assert.strictEqual(check({}), 'to is required');
      const problem = check({ to: '', items: 'three' }) ?? '';
      assert.include(problem, 'to: ');
      assert.include(problem, 'items: ');
    }),
  );

  it.effect('takes fields the schema doesn’t have, as the app’s own reads do', () =>
    Effect.gen(function* () {
      const check = yield* checking(digest);
      assert.isUndefined(check({ to: 'a@example.com', itmes: 3 }));
      assert.include(check({ to: 'a@example.com', itmes: 3, items: 'x' }) ?? '', 'items: ');
    }),
  );

  it.effect('reads what an app’s Effect schemas are reported as', () =>
    Effect.gen(function* () {
      const Cursor = Schema.Struct({
        type: Schema.Literal('cursor'),
        at: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
      });
      const Left = Schema.Struct({ type: Schema.Literal('left'), user: Schema.NonEmptyString });
      const check = yield* checking(payloadJsonSchema(Schema.Union([Cursor, Left])));
      assert.isUndefined(check({ type: 'cursor', at: { x: 1, y: 2 } }));
      assert.isString(check({ type: 'cursor', at: { x: '1', y: 2 } }));
      assert.isString(check({ type: 'left', user: '' }));
    }),
  );

  it.effect('checks nothing against a schema it can’t read', () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* payloadCheck(undefined)));
      assert.isTrue(Option.isNone(yield* payloadCheck({ $ref: 'https://example.com/other.json' })));
    }),
  );
});
