/**
 * How a job is set up in the stage's live deployment: the shape of what it's given and its entry in
 * `plat.config.ts`, beside how it's delivered: its tries, its time and memory, and which deployment
 * says so.
 */
import type { DeploymentRecord, JobKind, ResolvedManifest } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { relTime, shortId } from '#domain/format';
import { scheduleWords } from '#domain/schedule';
import { isIdentifier, literal, property, typeText } from '#domain/typeText';
import { deploymentHref, type Here } from '../../links.ts';
import { Code } from '../../ui/Code.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { EmptyState, KeyValues, Section, Skeleton } from '../../ui/parts.ts';
import { schemaName } from '../form/payload.ts';
import { configOf, payloadSchemaOf } from './live.ts';

const options = (o: Readonly<Record<string, unknown>>): string | undefined => {
  const fields = Object.entries(o).filter(([, v]) => v !== undefined);
  return fields.length === 0
    ? undefined
    : `{ ${fields.map(([k, v]) => `${property(k)}: ${literal(v)}`).join(', ')} }`;
};

/** `queue(RefreshJob, { maxAttempts: 2 })`, or its settings alone where it has no schema. */
const declared = (what: 'queue' | 'event', schema: unknown, settings: object): string => {
  const set = options({ ...settings });
  if (schema === undefined) return set ?? '{}';
  const name = schemaName(schema);
  const body = name !== undefined && isIdentifier(name) ? name : '…';
  return `${what}(${[body, ...(set === undefined ? [] : [set])].join(', ')})`;
};

/**
 * The job's entry in the app's config, with the settings it resolved to: the app's own may leave out
 * the defaults. None for an `invoke` handler, which the config doesn't name.
 */
export const declarationOf = (
  manifest: ResolvedManifest,
  kind: JobKind,
  name: string,
): string | undefined => {
  const schema = payloadSchemaOf(manifest, kind, name);
  switch (kind) {
    case 'queue': {
      const queue = manifest.queues[name];
      return queue && `queues: {\n  ${property(name)}: ${declared('queue', schema, queue)},\n},`;
    }
    case 'event':
      return `events: {\n  ${property(name)}: ${declared('event', schema, manifest.eventOptions[name] ?? {})},\n},`;
    case 'cron': {
      const cron = manifest.crons[name];
      return (
        cron &&
        `crons: {\n  // ${scheduleWords(cron.schedule, cron.timezone)}\n  ${property(name)}: ${options({ ...cron })},\n},`
      );
    }
    case 'invoke':
      return undefined;
    default:
      return absurd<never>(kind);
  }
};

const seconds = (n: number) => (n === 1 ? '1 second' : `${n} seconds`);

export const jobConfig = <M>(
  h: Html.H<M>,
  job: {
    readonly app: AppName;
    readonly stage: string;
    readonly here: Here;
    readonly kind: JobKind;
    readonly name: string;
  },
  live: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>,
) => {
  const failure = failureOf(live);
  if (!AsyncResult.isSuccess(live))
    return failure === undefined
      ? h.div
          .key('reading')
          .class('job-config')
          .attr('aria-hidden', 'true')
          .children(
            h.div.class('grid gap-3').children(Skeleton(h, 'h-4 w-40'), Skeleton(h, 'h-40 w-full')),
            h.div.class('grid content-start gap-3').children(
              Skeleton(h, 'h-4 w-24'),
              ['w-56', 'w-40', 'w-48', 'w-52'].map((width) => Skeleton(h, `h-3 ${width}`).key(width)),
            ),
          )
      : ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load its config', failure, inline: true } });
  const { manifest } = live.value;
  const found = configOf(manifest, job.kind, job.name);
  if (manifest === undefined || found === undefined)
    return EmptyState(h, {
      icon: 'file-code',
      title: `Not in the config live on ${job.stage}`,
      children: ['The live deployment doesn’t declare it, so nothing new runs.'],
    });
  const schema = payloadSchemaOf(manifest, job.kind, job.name);
  const declaration = declarationOf(manifest, job.kind, job.name);
  const attempts = found.maxAttempts ?? 1;
  return h.div
    .key('config')
    .class('job-config')
    .children(
      h.div.class('grid min-w-0 content-start gap-6').children(
        job.kind === 'cron'
          ? null
          : Section(h, {
              title: 'Schema',
              note:
                schemaName(schema) === undefined
                  ? undefined
                  : h.span.class('mono').children(schemaName(schema)!),
              children: [
                schema === undefined
                  ? h.p
                      .key('none')
                      .class('t-secondary')
                      .children(
                        job.kind === 'invoke'
                          ? 'An invoke handler takes whatever it’s called with.'
                          : [
                              'Nothing says what it’s given, so any JSON can be sent. Declare it as ',
                              h.code
                                .class('mono whitespace-nowrap')
                                .children(`${property(job.name)}: ${job.kind}(Schema)`),
                              ' and what’s sent is checked against it.',
                            ],
                      )
                  : Code(h, { text: typeText(schema), language: 'ts', wrap: true, label: 'Schema' }),
              ],
            }).key('schema'),
        declaration === undefined
          ? null
          : Section(h, {
              title: 'Declaration',
              note: h.span.class('mono').children('plat.config.ts'),
              children: [Code(h, { text: declaration, language: 'ts', wrap: true, label: 'Declaration' })],
            }).key('declaration'),
      ),
      Section(h, {
        title: 'Delivery',
        children: [
          KeyValues(h, [
            ['Schedule', found.schedule === undefined ? null : scheduleWords(found.schedule, found.timezone)],
            ['Attempts', job.kind === 'invoke' ? '1' : `${attempts}, then dead letters`],
            [
              'At once',
              job.kind !== 'queue'
                ? null
                : found.concurrency === undefined
                  ? 'Any number'
                  : `At most ${found.concurrency}`,
            ],
            ['Timeout', found.timeoutSeconds === undefined ? null : seconds(found.timeoutSeconds)],
            ['Memory', found.memoryMb === undefined ? null : `${found.memoryMb} MB`],
            [
              'Payloads',
              job.kind === 'cron' ? null : found.logged ? 'Logged with each run' : 'Kept out of the logs',
            ],
            [
              'Deployment',
              h.span.children(
                h.a
                  .class('link mono')
                  .attrs({ href: deploymentHref(job.app, job.here, live.value.id), 'data-plain': '' })
                  .children(shortId(live.value.id)),
                ` live ${relTime(live.value.finishedAt ?? live.value.createdAt)}`,
              ),
            ],
          ]),
        ],
      }).key('delivery'),
    );
};
