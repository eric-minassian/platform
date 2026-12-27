/** Where a trace leads: its job, the visit it was part of, the issue it's an occurrence of. */
import { JobKind } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import type { TraceLayout } from '#domain/trace';
import { errorHref, type Here, jobHref, sessionHref } from '../../links.ts';
import type { IconName } from '../../ui/Icon.ts';

export interface Way {
  readonly href: string;
  readonly icon: IconName;
  readonly label: string;
}

/** The most there are: its job, its visit, its issue. */
export const WAYS = 3;

const isJobKind = Schema.is(JobKind);

/** The visit a trace was part of: the page view that leads it, or one its browser's lines name. */
const visitOf = (layout: TraceLayout): { readonly sid: string; readonly ts: number } | undefined => {
  for (const e of [...[...layout.byValue.values()].map((s) => s.event), ...layout.lines.map((l) => l.event)])
    if ('sid' in e && typeof e.sid === 'string' && e.sid !== '') return { sid: e.sid, ts: e.ts };
  return undefined;
};

export const waysOf = (
  app: AppName,
  here: Here,
  options: {
    /** The run's job, where it's one: `dead` when its message was given up on. */
    readonly job?: { readonly kind: string; readonly name: string; readonly dead: boolean } | undefined;
    /** Undefined while the trace is read. */
    readonly layout: TraceLayout | undefined;
  },
): ReadonlyArray<Way> => {
  const { job, layout } = options;
  const visit = layout === undefined ? undefined : visitOf(layout);
  const thrown = layout?.lines.map((l) => l.event).find((e) => e.t === 'err');
  return [
    ...(job === undefined || !isJobKind(job.kind)
      ? []
      : [
          job.dead
            ? ({
                href: jobHref(app, here, job.kind, job.name, { tab: 'dead' }),
                icon: 'list-checks',
                label: 'Dead letters',
              } as const)
            : ({
                href: jobHref(app, here, job.kind, job.name),
                icon: 'list-checks',
                label: 'Open the job',
              } as const),
        ]),
    ...(visit === undefined
      ? []
      : [
          {
            href: sessionHref(app, here, visit.sid, visit.ts),
            icon: 'circle-play',
            label: 'Open the session',
          } as const,
        ]),
    ...(thrown === undefined || !thrown.fingerprint
      ? []
      : [
          {
            href: errorHref(app, here, thrown.fingerprint),
            icon: 'circle-dot',
            label: 'Open the issue',
          } as const,
        ]),
  ];
};
