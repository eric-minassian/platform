/** Which stages the flags pages set side by side: production, and one preview. */
import { type AppSummary, PROD_STAGE } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { stagesInOrder } from '../deployments/parts.ts';

/** The preview beside production: the one the page is on, else the one made last. Undefined without one. */
export const previewBeside = (summary: AppSummary | undefined, stage: StageName): StageName | undefined => {
  if (stage !== PROD_STAGE) return stage;
  return stagesInOrder(summary?.stages ?? []).find(
    (each) =>
      each.stage !== PROD_STAGE && each.status !== 'destroyed' && each.currentDeployment !== undefined,
  )?.stage as StageName | undefined;
};
