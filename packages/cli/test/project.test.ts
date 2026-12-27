import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, describe, expect, it } from '@effect/vitest';
import { PAYLOAD_SCHEMAS_MAX_CHARS } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { loadProject } from '../src/project.ts';
import { givenStage, Project, targetApp, targetStage } from '../src/runtime/project.ts';
import { CliError, EXIT } from '../src/util/output.ts';
import { tempDir } from './helpers.ts';

function app(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

describe('loadProject', () => {
  it('evaluates plat.config.ts, with its imports, from a subdirectory', async () => {
    const root = app({
      'plat.config.ts': [
        "import { schedules } from './config/schedules.ts';",
        'const maxAttempts: number = 5;',
        "export default { name: 'shop', crons: schedules, queues: { mail: { maxAttempts } } };",
      ].join('\n'),
      'config/schedules.ts': "export const schedules = { nightly: '0 3 * * *' };",
      'src/.keep': '',
    });
    const p = await loadProject(join(root, 'src'));
    expect(p.root).toBe(root);
    expect(p.manifest.crons).toEqual({ nightly: { schedule: '0 3 * * *' } });
    expect(p.raw).toEqual({
      name: 'shop',
      crons: { nightly: '0 3 * * *' },
      queues: { mail: { maxAttempts: 5 } },
    });
    expect(
      await Effect.runPromise(targetApp.pipe(Effect.provide(Project.layer({ cwd: join(root, 'src') })))),
    ).toBe('shop');
  });

  it('re-reads the file on each load', async () => {
    const root = app({ 'plat.config.ts': "export default { name: 'one-app' };" });
    expect((await loadProject(root)).manifest.name).toBe('one-app');
    writeFileSync(join(root, 'plat.config.ts'), "export default { name: 'two-app' };");
    expect((await loadProject(root)).manifest.name).toBe('two-app');
  });

  it('explains how to move from platform.json', async () => {
    const root = app({ 'platform.json': '{"name":"old-app"}' });
    await expect(loadProject(root)).rejects.toMatchObject({
      message: expect.stringMatching(/no plat\.config\.ts found/) as unknown,
      hint: expect.stringMatching(/platform\.json is no longer read.*defineApp/) as unknown,
    });
  });

  it('reports a missing default export, a broken or throwing file and an invalid config', async () => {
    await expect(loadProject(app({ 'plat.config.ts': 'export const x = 1;' }))).rejects.toThrow(
      /must default-export the app config/,
    );
    await expect(loadProject(app({ 'plat.config.ts': 'export default {' }))).rejects.toThrow(
      /could not compile plat\.config\.ts:[\s\S]*plat\.config\.ts:1:/,
    );
    await expect(
      loadProject(app({ 'plat.config.ts': "throw new Error('no region');\nexport default {};" })),
    ).rejects.toThrow(/plat\.config\.ts threw while loading: no region/);
    const invalid = loadProject(
      app({ 'plat.config.ts': "export default { name: 'X', crons: { a: 'nope' } };" }),
    );
    await expect(invalid).rejects.toBeInstanceOf(CliError);
    await expect(invalid).rejects.toThrow(/Invalid plat\.config\.ts:[\s\S]*name[\s\S]*crons\.a/);
  });
});

describe('payload schemas', () => {
  /** An app with the CLI's packages installed, whose config declares `fields` with the SDK. */
  const withPackages = (fields: string) => {
    const root = app({
      'plat.config.ts': [
        "import { channel, defineApp, event, queue } from '@ericminassian/platform/config';",
        "import { Schema } from 'effect';",
        `export default defineApp({ name: 'shop', ${fields} });`,
      ].join('\n'),
    });
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'));
    return loadProject(root);
  };
  const id = { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: true };

  it('travel with the config as JSON Schema, in both of its forms', async () => {
    const { raw, manifest } = await withPackages(`
      queues: { mail: queue(Schema.Struct({ id: Schema.String }), { maxAttempts: 2 }), plain: {} },
      events: { signup: event(Schema.Struct({ id: Schema.optionalKey(Schema.String) })) },
      realtime: { channels: { 'boards/*': channel(Schema.Struct({ id: Schema.String })) } },
    `);
    const schemas = {
      queues: { mail: { ...id, required: ['id'] } },
      events: { signup: id },
      channels: { 'boards/*': { ...id, required: ['id'] } },
    };
    expect(raw.schemas).toEqual(schemas);
    expect(raw.queues).toEqual({ mail: { maxAttempts: 2 }, plain: {} });
    expect(manifest.schemas).toEqual(schemas);
  });

  it('leave out what has no JSON form, and the largest past the limit', async () => {
    const wide = (chars: number) =>
      `Schema.Struct({ id: Schema.String.annotate({ description: 'x'.repeat(${chars}) }) })`;
    const { raw } = await withPackages(`
      queues: {
        big: queue(${wide(PAYLOAD_SCHEMAS_MAX_CHARS / 2)}),
        bigger: queue(${wide(PAYLOAD_SCHEMAS_MAX_CHARS / 2 + 1)}),
        small: queue(Schema.Struct({ id: Schema.String })),
      },
      events: { odd: event(Schema.Struct({ [Symbol.for('kind')]: Schema.String })) },
    `);
    const { queues, events } = raw.schemas as Record<string, Record<string, unknown>>;
    expect(Object.keys(queues!)).toEqual(['big', 'small']);
    expect(events).toEqual({});
  });

  it('are absent when no payload has one', async () => {
    expect((await withPackages('queues: { mail: {} }')).raw).toEqual({ name: 'shop', queues: { mail: {} } });
  });
});

describe('Project', () => {
  it.effect('targets --app without reading plat.config.ts, and asks for one outside an app', () =>
    Effect.gen(function* () {
      const elsewhere = tempDir();
      assert.strictEqual(
        yield* targetApp.pipe(Effect.provide(Project.layer({ cwd: elsewhere, app: 'shop' }))),
        'shop',
      );
      const error = yield* targetApp.pipe(Effect.provide(Project.layer({ cwd: elsewhere })), Effect.flip);
      assert.instanceOf(error, CliError);
      assert.strictEqual(error.message, 'no app given');
      assert.strictEqual(error.hint, 'pass --app <name> or run inside an app directory');
      assert.strictEqual(error.exitCode, EXIT.usage);
    }),
  );

  it.effect('refuses a malformed --app or --stage before anything is sent, saying why', () =>
    Effect.gen(function* () {
      const layer = Project.layer({ cwd: tempDir(), app: 'Shop', stage: 'pr--1' });
      const badApp = yield* targetApp.pipe(Effect.provide(layer), Effect.flip);
      assert.instanceOf(badApp, CliError);
      assert.match(badApp.message, /^"Shop" must be 3-30 chars/);
      assert.strictEqual(badApp.exitCode, EXIT.error);
      const badStage = yield* targetStage.pipe(Effect.provide(layer), Effect.flip);
      assert.match(badStage.message, /^stage "pr--1" must be 2-20 chars/);
      assert.strictEqual(badStage.exitCode, EXIT.error);
    }),
  );

  it.effect('targets --stage, and asks for one when the command has no default', () =>
    Effect.gen(function* () {
      const given = Project.layer({ cwd: tempDir(), stage: 'pr-3' });
      assert.strictEqual(yield* targetStage.pipe(Effect.provide(given)), 'pr-3');
      const none = Project.layer({ cwd: tempDir() });
      assert.isUndefined(yield* givenStage.pipe(Effect.provide(none)));
      // An empty --stage names none: a command that covers every stage covers them all.
      assert.isUndefined(
        yield* givenStage.pipe(Effect.provide(Project.layer({ cwd: tempDir(), stage: '' }))),
      );
      const error = yield* targetStage.pipe(Effect.provide(none), Effect.flip);
      assert.strictEqual(error.message, '--stage is required');
      assert.strictEqual(error.exitCode, EXIT.usage);
    }),
  );
});
