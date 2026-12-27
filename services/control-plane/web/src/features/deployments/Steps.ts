/**
 * How a deployment was made: the parts the CLI built, at once, then each thing the platform did
 * with them, on one line of time. The log is followed while it runs, its newest line kept in view.
 */
import type { DeploymentRecord } from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtMs, fmtSpan } from '#domain/format';
import { timeFormat } from '#domain/time';
import { Icon } from '../../ui/Icon.ts';
import { Section } from '../../ui/parts.ts';
import { inProgress, tookOf } from './parts.ts';

/** Keeps the log's newest line in view while it grows, as long as the deployment runs. */
const FollowEnd = Mount.make(
  'FollowEnd',
  { args: { lines: Schema.Finite, running: Schema.Boolean } },
  (log: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const follow = (args: { readonly running: boolean }) => {
        if (args.running) log.scrollTop = log.scrollHeight;
      };
      follow(initial);
      yield* Stream.runForEach(changes, (args) => Effect.sync(() => follow(args)));
      return yield* Effect.never;
    }),
);

const PARTS: Readonly<Record<string, string>> = {
  server: 'Server',
  worker: 'Worker',
  static: 'Static files',
};

const LEVEL_ICON = {
  info: 'circle-check',
  warn: 'triangle-exclamation-point',
  error: 'circle-x',
} as const;

/** What started it: CI on a push or a pull request, `plat deploy`, or the platform itself. */
const startedBy = (d: DeploymentRecord): string => {
  if (d.actor === 'platform') return 'a switch by the platform';
  if (!d.actor.startsWith('ci:')) return `plat deploy by ${d.actor}`;
  const pr = d.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  const branch = d.ref?.replace(/^refs\/heads\//, '');
  return pr !== undefined ? `CI on PR #${pr}` : branch !== undefined ? `CI on push to ${branch}` : 'CI';
};

export const Steps = <M>(h: Html.H<M>, d: DeploymentRecord, utc: boolean) => {
  const running = inProgress.has(d.status);
  const at = timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = d.build ?? [];
  const built = Math.max(0, ...parts.map((part) => part.ms));
  const from = Date.parse(d.startedAt ?? d.createdAt);
  const to = Math.max(
    from,
    ...d.events.map((event) => event.ts),
    d.finishedAt === undefined ? 0 : Date.parse(d.finishedAt),
  );
  const span = Math.max(1, built + (to - from));
  const share = (ms: number) => `${((ms / span) * 100).toFixed(2)}%`;
  const bar = (start: number, end: number) =>
    h.span
      .class('step-bar')
      .attr('aria-hidden', 'true')
      .children(h.i.style({ left: share(start), width: `max(2px, ${share(end - start)})` }));
  const whole = tookOf(d);
  return Section(h, {
    title: 'Build',
    note: [running ? 'following while it runs' : whole, startedBy(d)]
      .filter((part) => part !== undefined)
      .join(' · '),
    children: [
      h.ol
        .class('steps')
        .attrs({
          role: 'log',
          'aria-label': 'Steps',
          tabindex: '0',
          'data-running': running ? '' : undefined,
        })
        .onMount(FollowEnd({ lines: d.events.length, running }))
        .children(
          parts.map((part) =>
            h.li
              .key(`part:${part.name}`)
              .class('step')
              .children(
                Icon(h, 'circle-check'),
                h.span
                  .class('step-words')
                  .children(
                    h.span.class('step-name').children(PARTS[part.name] ?? part.name),
                    h.span.class('step-note').children(part.note?.replaceAll(' kB', ' KB') ?? ''),
                  ),
                bar(0, part.ms),
                h.span.class('step-time').children(took(part.ms)),
              ),
          ),
          d.events.map((event, i) => {
            const after = Math.max(0, event.ts - from);
            const before = Math.max(0, (d.events[i - 1]?.ts ?? from) - from);
            return h.li
              .key(`${event.ts}:${i}`)
              .class('step')
              .attr('data-level', event.level === 'info' ? undefined : event.level)
              .children(
                Icon(h, LEVEL_ICON[event.level]),
                h.span.class('step-words').children(
                  h.span.class('step-msg').children(
                    // The page's own banner has the reason.
                    event.level === 'error' && event.msg === d.error ? 'Failed' : sentence(event.msg),
                  ),
                  event.resource === undefined
                    ? null
                    : h.span.class('step-note mono').children(event.resource),
                ),
                bar(built + Math.min(before, after), built + after),
                h.span
                  .class('step-time')
                  .attr('title', `Done at ${at(event.ts)}`)
                  .children(took(after - Math.min(before, after))),
              );
          }),
          parts.length === 0 && d.events.length === 0
            ? h.li
                .key('none')
                .class('step')
                .children(
                  h.span
                    .class('step-words t-secondary')
                    .children(running ? 'Waiting for the first step…' : 'Its steps weren’t kept.'),
                )
            : null,
        ),
    ],
  });
};

/** How long a step took, to the second from a minute up. */
const took = (ms: number): string => (ms < 60_000 ? fmtMs(ms) : fmtSpan(ms));

/** A log's line as a step's words: "artifacts uploaded" reads "Artifacts uploaded". */
export const sentence = (msg: string): string => `${msg.charAt(0).toUpperCase()}${msg.slice(1)}`;
