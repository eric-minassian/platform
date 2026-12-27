/**
 * Starting a job by hand: the words for it, which its kind decides (a queue's message, an event, a
 * call), and the review it passes. It's reviewed on every stage: what a run does can't be taken back.
 */
import { JobKind, platformNames } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import type { IconName } from '#ui/icons';
import { Diff } from '../../ui/Diff.ts';
import { StageName as StageMark } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { payloadLines } from '../form/lines.ts';
import { unnamedMark } from '../form/payload.ts';

/** The job a page is about, with what its live config says of it: nothing where it isn't in it. */
export const JobTarget = Schema.Struct({
  kind: JobKind,
  name: Schema.String,
  /** Tries before it's given up on. */
  attempts: Schema.optional(Schema.Finite),
  /** The JSON Schema of what it's given. */
  schema: Schema.optional(Schema.Unknown),
  /** The live config has it: a job it doesn't have can't be started. */
  declared: Schema.Boolean,
  /** Its runs' lines keep what they were given. */
  logged: Schema.Boolean,
});
export type JobTarget = typeof JobTarget.Type;

interface Words {
  /** The button that starts writing one. */
  readonly start: string;
  readonly icon: IconName;
  /** What's sent, and how many. */
  readonly one: string;
  readonly heading: (name: string) => string;
  readonly title: (name: string) => string;
  readonly confirm: string;
  readonly sent: (name: string) => string;
}

export const SEND: Readonly<Record<Exclude<JobKind, 'cron'>, Words>> = {
  queue: {
    start: 'Send message',
    icon: 'send',
    one: '1 message',
    heading: (name) => `New message to ${name}`,
    title: (name) => `Send a message to ${name}`,
    confirm: 'Send 1 message',
    sent: (name) => `Queued 1 message on ${name}`,
  },
  event: {
    start: 'Publish event',
    icon: 'send',
    one: '1 event',
    heading: (name) => `New ${name} event`,
    title: (name) => `Publish ${name}`,
    confirm: 'Publish 1 event',
    sent: (name) => `Published ${name}`,
  },
  invoke: {
    start: 'Call handler',
    icon: 'play',
    one: '1 call',
    heading: (name) => `New call to ${name}`,
    title: (name) => `Call ${name}`,
    confirm: 'Call handler',
    sent: (name) => `Called ${name}`,
  },
};

export const sendWords = (kind: JobKind): Words => SEND[kind === 'cron' ? 'invoke' : kind];

/** Why one can't be started by hand on `stage`; undefined where it can. */
export const whyUnsendable = (app: string, stage: string, job: JobTarget): string | undefined =>
  app === platformNames.controlPlaneApp
    ? 'The platform’s own jobs act on every app: only the platform sends them'
    : job.declared
      ? undefined
      : `The deployment live on ${stage} doesn’t have ${job.name}`;

/** What becomes of it once it's sent. */
export const afterSending = (job: JobTarget): string => {
  if (job.kind === 'invoke' || job.kind === 'cron')
    return 'It runs once: a call that fails isn’t tried again. It can’t be taken back.';
  const tries =
    job.attempts === undefined
      ? ''
      : job.attempts === 1
        ? 'It gets 1 attempt, then goes to dead letters. '
        : `It gets ${job.attempts} attempts, then goes to dead letters. `;
  return `${tries}Once a worker picks it up, it can’t be taken back.`;
};

/** The review of one message, event or call: its payload, and what becomes of it. */
export const SendReview = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly where: { readonly app: AppName; readonly stage: StageName };
    readonly job: JobTarget;
    readonly schemaName: string | undefined;
    readonly payload: unknown;
    /** The run it repeats, and what that was given. */
    readonly from?: { readonly id: string; readonly value: unknown } | undefined;
    readonly running: boolean;
    readonly error: string | null;
    readonly returnTo: string;
    readonly onConfirm: M;
    readonly onClose: M;
  },
) => {
  const { job, from, schemaName } = options;
  const words = sendWords(job.kind);
  const { lines, more } = payloadLines(options.payload, from, unnamedMark(options.payload, job.schema));
  const edited = lines.some((line) => line.kind !== 'same');
  return ReviewDialog(h, {
    key: options.key,
    open: options.open,
    title: from === undefined ? words.title(job.name) : `Run ${job.name} again`,
    where: options.where,
    target: from === undefined ? undefined : ['from ', h.span.class('mono').children(from.id)],
    body: [
      Diff(h, {
        head: schemaName ?? 'payload',
        end:
          from !== undefined
            ? edited
              ? `edited from ${from.id}`
              : `the same as ${from.id}`
            : `${words.one}${schemaName === undefined ? '' : ' · matches the schema'}`,
        lines,
        foot: more === 0 ? undefined : `${fmtNum(more)} more fields`,
      }).key('payload'),
      h.p
        .key('after')
        .class('job-note')
        .children(
          from === undefined
            ? afterSending(job)
            : `It runs as ${job.kind === 'invoke' ? 'a new call' : 'a new message'}; ${from.id} stays as it was. ${afterSending(job)}`,
        ),
    ],
    confirmLabel: from === undefined ? words.confirm : 'Run again',
    running: options.running,
    error: options.error,
    returnTo: options.returnTo,
    onConfirm: options.onConfirm,
    onClose: options.onClose,
  });
};

/** Under what's written: how much is sent, and where. */
export const SendsOn = <M>(h: Html.H<M>, job: JobTarget, stage: string): View.Content<M> =>
  h.span.class('job-sends').children(`${sendWords(job.kind).one} on `, StageMark(h, stage));
