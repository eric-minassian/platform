import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { TestHost } from 'effect/ui/testing';
import { withConsole } from '../testing/console.ts';

/** A link to every page, as the console writes them. */
const LINKS = [
  '/',
  '/orgs',
  '/orgs/kestrel',
  '/platform',
  '/apps/atlas',
  '/apps/atlas/deployments',
  '/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp',
  '/apps/atlas/logs',
  '/apps/atlas/traces',
  '/apps/atlas/metrics',
  '/apps/atlas/errors',
  '/apps/atlas/alerts',
  '/apps/atlas/vitals',
  '/apps/atlas/analytics',
  '/apps/atlas/events',
  '/apps/atlas/sessions',
  '/apps/atlas/flags',
  '/apps/atlas/flags/search-layout',
  '/apps/atlas/jobs',
  '/apps/inbox/email',
  '/apps/notes/realtime',
  '/apps/atlas/database',
  '/apps/atlas/storage',
  '/apps/atlas/secrets',
  '/apps/atlas/cost',
  '/apps/atlas/settings',
  '/apps/atlas/settings?tab=access',
];

describe('prefetch', () => {
  it.live('pointing at any page’s link prefetches it without a problem', () =>
    withConsole('/apps/atlas/settings', () =>
      Effect.gen(function* () {
        const router = yield* Router.Router;
        for (const href of LINKS) yield* router.intent(href);
        // The walks load each page's module first.
        yield* Effect.sleep('2 seconds');
        const problems = yield* TestHost.problems;
        expect(problems.map((p) => p.message)).toEqual([]);
      }),
    ),
  );
});
