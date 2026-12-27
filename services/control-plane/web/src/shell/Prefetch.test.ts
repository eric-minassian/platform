import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { TestHost } from 'effect/ui/testing';
import { eventually, requested, withConsole } from '../testing/console.ts';

/** A link to every page, as the console writes them. */
const LINKS = [
  '/',
  '/orgs',
  '/orgs/kestrel',
  '/platform',
  '/apps/atlas',
  '/apps/atlas/issues',
  '/apps/atlas/issues/err%3Afp_health',
  '/apps/atlas/deployments',
  '/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp',
  '/apps/atlas/deployments/compare?head=d01m7tsqw40dpjx3tdhtasgq7dp',
  '/apps/atlas/activity',
  '/apps/atlas/logs',
  '/apps/atlas/logs?view=lines',
  '/apps/atlas/traces/0001c951870000000000000000000000',
  '/apps/atlas/database',
  '/apps/atlas/database/items',
  '/apps/atlas/storage',
  '/apps/atlas/storage/covers',
  '/apps/atlas/jobs',
  '/apps/atlas/jobs/queue/refresh',
  '/apps/inbox/email',
  '/apps/notes/realtime',
  '/apps/notes/realtime/board',
  '/apps/atlas/metrics',
  '/apps/atlas/metrics?tab=rules',
  '/apps/atlas/map',
  '/apps/atlas/cost',
  '/apps/atlas/traffic',
  '/apps/atlas/traffic?tab=speed',
  '/apps/atlas/events',
  '/apps/atlas/sessions',
  '/apps/atlas/flags',
  '/apps/atlas/flags/search-layout',
  '/apps/atlas/settings',
  '/apps/atlas/settings?tab=domains',
  '/apps/atlas/settings?tab=access',
  '/apps/atlas/settings?tab=secrets',
];

/** A read of each page whose reads start ahead (`PrefetchReads`), which nothing else here makes. */
const AHEAD = [
  '/v1/orgs/kestrel',
  '/v1/apps/atlas/issues?status=open',
  '/v1/apps/atlas/deployments',
  '/v1/apps/atlas/activity?stage=prod',
  '/v1/apps/atlas/traces/0001c951870000000000000000000000',
  '/v1/apps/atlas/data/query',
  '/v1/apps/atlas/storage?stage=prod',
  '/v1/apps/atlas/storage/usage?stage=prod&store=covers',
  '/v1/apps/atlas/cost',
  '/v1/apps/atlas/flags',
  '/v1/apps/atlas/activity?group=flags&target=search-layout',
  '/v1/apps/atlas/domains',
];

describe('prefetch', () => {
  it.live("pointing at any page's link prefetches it without a problem", () =>
    withConsole('/apps/atlas/settings', () =>
      Effect.gen(function* () {
        const router = yield* Router.Router;
        // Reads start ahead once the first page has been idle a moment, and a walk loads its page's module
        // first. Pointing at a link again does nothing.
        yield* eventually(
          Effect.gen(function* () {
            for (const href of LINKS) yield* router.intent(href);
            yield* Effect.exit(TestHost.settle);
            expect(AHEAD.filter((read) => !requested.some((url) => url.includes(read)))).toEqual([]);
          }),
        );
        const problems = yield* TestHost.problems;
        expect(problems.map((p) => p.message)).toEqual([]);
      }),
    ),
  );
});
