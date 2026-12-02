import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { InvalidCursor } from '../api.ts';

/**
 * Opaque `db` query cursors. A cursor is DynamoDB's `LastEvaluatedKey`
 * sealed with AES-256-GCM under a key derived from the stage key, with the
 * query's key condition as associated data. So a cursor hides the table's
 * key layout, and one that was edited, issued by another stage, or issued for
 * a different collection, index, partition or sort condition fails to open
 * before anything reaches DynamoDB.
 *
 * Layout (base64url): version (1 byte) · IV (12) · ciphertext · tag (16).
 */

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const invalid = () =>
  new InvalidCursor({
    message: 'Invalid cursor: pass back a cursor this query returned, with the same partition and conditions',
  });

function aad(scope: string): Buffer {
  return Buffer.concat([Buffer.of(VERSION), Buffer.from(scope, 'utf8')]);
}

/** Sealing and opening cursors under `stageKey`'s derived key. */
export function makeCursors(stageKey: string | undefined) {
  let derived: Buffer | undefined;
  const key = Effect.suspend(() => {
    if (!stageKey)
      return Effect.die(
        new Error(
          'This stage has no stage key, so db query cursors are unavailable. Redeploy it (under `plat dev`, upgrade @ericminassian/plat).',
        ),
      );
    derived ??= Buffer.from(
      hkdfSync('sha256', Buffer.from(stageKey, 'base64url'), Buffer.alloc(0), 'platform:db-cursor:v1', 32),
    );
    return Effect.succeed(derived);
  });

  /** `lastKey` sealed for the query identified by `scope`. */
  const seal = (lastKey: Record<string, unknown>, scope: string): Effect.Effect<string> =>
    Effect.map(key, (k) => {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', k, iv);
      cipher.setAAD(aad(scope));
      const body = Buffer.concat([cipher.update(JSON.stringify(lastKey), 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.of(VERSION), iv, body, cipher.getAuthTag()]).toString('base64url');
    });

  /** The `ExclusiveStartKey` inside a cursor sealed for `scope`; `InvalidCursor` otherwise. */
  const open = (cursor: unknown, scope: string): Effect.Effect<Record<string, unknown>, InvalidCursor> =>
    Effect.flatMap(key, (k) => {
      if (typeof cursor !== 'string') return Effect.fail(invalid());
      const raw = Buffer.from(cursor, 'base64url');
      if (raw.length < 1 + IV_BYTES + TAG_BYTES + 1 || raw[0] !== VERSION) return Effect.fail(invalid());
      return Effect.try({
        try: () => {
          const decipher = createDecipheriv('aes-256-gcm', k, raw.subarray(1, 1 + IV_BYTES), {
            authTagLength: TAG_BYTES,
          });
          decipher.setAAD(aad(scope));
          decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
          const plain = Buffer.concat([
            decipher.update(raw.subarray(1 + IV_BYTES, raw.length - TAG_BYTES)),
            decipher.final(),
          ]);
          return JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
        },
        catch: invalid,
      });
    });

  return { seal, open };
}
