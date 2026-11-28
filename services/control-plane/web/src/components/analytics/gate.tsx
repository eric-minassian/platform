/**
 * The analytics and flags pages of a stage that doesn't declare them: what to
 * add to `plat.config.ts` instead of empty charts. While the live manifest
 * loads, the page renders as if it did, so it doesn't flash.
 */
import type { ReactNode } from 'react';
import { useLiveManifest } from '../../data/hooks.ts';
import { EmptyState, Mono, PageHeader, Panel } from '../page.tsx';

export function RequiresAnalytics({
  app,
  stage,
  title,
  flags = false,
  children,
}: {
  app: string;
  stage: string;
  title: string;
  /** The page is about flags: it needs some declared. */
  flags?: boolean;
  children: ReactNode;
}) {
  const manifest = useLiveManifest(app, stage);
  const missing = manifest && (flags ? Object.keys(manifest.flags).length === 0 : !manifest.analytics);
  if (!missing) return children;
  return (
    <>
      <PageHeader title={title} />
      <Panel>
        {flags ? (
          <EmptyState title={`No flags on ${stage}`}>
            Declare them in <Mono>plat.config.ts</Mono>, as <Mono>{"flags: { 'new-board': flag() }"}</Mono>,
            and deploy. Who gets what is then set here, without a deploy.
          </EmptyState>
        ) : (
          <EmptyState title={`No analytics on ${stage}`}>
            Set <Mono>analytics: true</Mono> in <Mono>plat.config.ts</Mono> and deploy to measure this stage’s
            pages in browsers.
          </EmptyState>
        )}
      </Panel>
    </>
  );
}
