import { PROD_STAGE } from '@ericminassian/platform-core';
/** Nothing deployed: what to run, ready to copy. */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { CopyButton } from '../../ui/CopyButton.ts';
import type { IconName } from '../../ui/Icon.ts';
import { EmptyState } from '../../ui/parts.ts';

export const FirstDeploy = <M>(
  h: Html.H<M>,
  options: {
    readonly icon?: IconName;
    readonly title: string;
    /** The stage it would create. */
    readonly stage: string;
    readonly children: ReadonlyArray<View.Content<M> | string>;
  },
) => {
  const command = options.stage === PROD_STAGE ? 'plat deploy' : `plat deploy --stage ${options.stage}`;
  return h.div.class('dep-first').children(
    EmptyState(h, {
      icon: options.icon ?? 'rocket',
      title: options.title,
      children: options.children,
      action: [
        h.div
          .class('dep-command')
          .children(
            h.span.class('t-secondary').attr('aria-hidden', 'true').children('$'),
            h.code.children(command),
            CopyButton(h, { key: 'copy', props: { text: command, what: 'the command', size: 'xs' } }),
          ),
      ],
    }),
  );
};

/** An app that was registered and never deployed. */
export const NeverDeployed = <M>(h: Html.H<M>) =>
  FirstDeploy(h, {
    title: 'No deployments yet',
    stage: PROD_STAGE,
    children: ['Deploy from the app’s directory to create prod.'],
  });
