/**
 * Where what a list has is declared: the config, as the stage's live deployment has it. A box of its
 * size while that deployment is looked up; nothing where none is live.
 */
import type { AppSummary } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { liveOn } from '#domain/deployments';
import { deploymentHref, type Here } from '../../links.ts';
import { Icon } from '../../ui/Icon.ts';
import { Skeleton } from '../../ui/parts.ts';

export const ConfigLink = <M>(
  h: Html.H<M>,
  options: {
    readonly summary: AsyncResult.AsyncResult<AppSummary, unknown>;
    readonly app: AppName;
    readonly stage: string;
    readonly here: Here;
    /** What the list has: "jobs". */
    readonly what: string;
  },
) => {
  const { summary, app, stage, here, what } = options;
  if (AsyncResult.isInitial(summary)) return Skeleton(h, 'index-config h-7 w-[122px]');
  const live = liveOn(summary, stage)?.id;
  return live === undefined
    ? null
    : h.a
        .key('config')
        .class('btn index-config')
        .attrs({
          href: deploymentHref(app, here, live),
          'data-size': 's',
          title: `The config of the live deployment, where ${what} are declared`,
        })
        .children(Icon(h, 'file-code'), 'plat.config.ts');
};
