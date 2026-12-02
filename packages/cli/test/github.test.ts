import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { appendStepSummary, deriveStage, gitInfo, maskValue, setOutput } from '../src/github.ts';
import { Env } from '../src/runtime/env.ts';
import { Stdio, type TestIo } from '../src/runtime/stdio.ts';
import { tempDir } from './helpers.ts';

function eventFile(event: unknown): string {
  const p = join(tempDir(), 'event.json');
  writeFileSync(p, JSON.stringify(event));
  return p;
}

const actions = (extra: Record<string, string>) => ({ GITHUB_ACTIONS: 'true', ...extra });

describe('deriveStage', () => {
  it('uses --stage when given (and validates it)', () => {
    expect(deriveStage('pr-7', {})).toBe('pr-7');
    expect(() => deriveStage('Bad Stage', {})).toThrow(/stage/);
  });

  it('requires --stage outside CI', () => {
    expect(() => deriveStage(undefined, {})).toThrow(/no stage given/);
  });

  it('maps pull requests to pr-<n>', () => {
    const env = actions({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile({ number: 12, pull_request: { number: 12 } }),
      GITHUB_REF: 'refs/pull/12/merge',
    });
    expect(deriveStage(undefined, env)).toBe('pr-12');
  });

  it('maps pushes to the default branch to prod', () => {
    const env = actions({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_PATH: eventFile({ repository: { default_branch: 'main' } }),
    });
    expect(deriveStage(undefined, env)).toBe('prod');
    const trunk = actions({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/trunk',
      GITHUB_EVENT_PATH: eventFile({ repository: { default_branch: 'trunk' } }),
    });
    expect(deriveStage(undefined, trunk)).toBe('prod');
  });

  it('refuses other branches', () => {
    const env = actions({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature' });
    expect(() => deriveStage(undefined, env)).toThrow(/can't derive a stage/);
  });
});

describe('CI metadata', () => {
  it('reads the PR head commit rather than the merge commit', () => {
    const env = actions({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_SHA: 'merge-sha',
      GITHUB_EVENT_PATH: eventFile({
        pull_request: { number: 3, title: 'Add todos\nbody', head: { sha: 'head-sha', ref: 'feat' } },
      }),
    });
    expect(gitInfo('.', env)).toEqual({ commit: 'head-sha', ref: 'refs/heads/feat', message: 'Add todos' });
  });

  it.effect('writes step outputs and summaries', () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const env = { GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
      yield* setOutput('url', 'https://x.example.com').pipe(Effect.provideService(Env, env));
      yield* appendStepSummary('### done').pipe(Effect.provideService(Env, env));
      // Outside Actions, nowhere to write.
      yield* setOutput('url', 'https://x.example.com').pipe(Effect.provideService(Env, {}));
      assert.strictEqual(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'url=https://x.example.com\n');
      assert.strictEqual(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), '### done\n');
    }),
  );

  it.effect('masks a value in Actions, and does nothing elsewhere', () =>
    Effect.gen(function* () {
      const io: TestIo = { out: '', err: '' };
      const run = (env: Record<string, string>) =>
        maskValue('pin-value').pipe(
          Effect.provide(Layer.merge(Stdio.layerTest(io), Layer.succeed(Env, env))),
        );
      yield* run(actions({}));
      yield* run({});
      assert.strictEqual(io.out, '::add-mask::pin-value\n');
    }),
  );
});
