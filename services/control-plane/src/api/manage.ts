/**
 * Data browser, storage, secrets, job controls (run cron, redrive DLQ), and email's suppression
 * list and pauses.
 */
import {
  ENV_NAME_PATTERN,
  INVOKE_NAME_PATTERN,
  invokePayload,
  isEmailAddress,
  JOB_PAYLOAD_MAX_BYTES,
  jobPayloadBytes,
  newTraceId,
  publicStores,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DataBrowser } from '../data.ts';
import { AppEmail } from '../email.ts';
import { AppQueues } from '../jobs/queues.ts';
import { AppSecrets } from '../secrets.ts';
import { Access, stageOf } from './access.ts';

/** `?scope=shared` targets the app-wide value (no stage); otherwise the stage (`?stage=`, default prod). */
const secretStage = (query: {
  readonly scope?: 'shared' | 'stage' | undefined;
  readonly stage?: string | undefined;
}) => (query.scope === 'shared' ? undefined : stageOf(query.stage));

const secretName = (name: string) =>
  ENV_NAME_PATTERN.test(name)
    ? Effect.succeed(name)
    : Effect.fail(BadRequest.of(`secret names must match ${ENV_NAME_PATTERN}`));

export const ManageLive = HttpApiBuilder.group(
  PlatformApi,
  'manage',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const data = yield* DataBrowser;
    const email = yield* AppEmail;
    const queues = yield* AppQueues;
    const secrets = yield* AppSecrets;

    const scope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const found = yield* access.memberApp(app);
      return { app: found.app.name, stage: stageOf(stage) };
    });

    /** The app and stage of an email endpoint; 404 unless the stage's live deployment declares `email`. */
    const emailScope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const target = yield* scope(app, stage);
      const manifest = yield* access.liveManifest(target.app, target.stage);
      if (Option.isNone(manifest) || !manifest.value.email)
        return yield* new NotFound({
          code: 'not_found',
          message: `${target.app}/${target.stage} doesn't send email: its live deployment declares no \`email\` in plat.config.ts`,
        });
      return target;
    });

    return handlers.handleAll({
      collections: Effect.fn('manage.collections')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        return yield* data.collections(app, stage);
      }),

      items: Effect.fn('manage.items')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        return yield* data.items({
          app,
          stage,
          collection: query.collection,
          partition: query.partition,
          cursor: query.cursor,
          limit: query.limit,
        });
      }),

      storage: Effect.fn('manage.storage')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const manifest = yield* access.liveManifest(app, stage);
        const served = Option.match(manifest, { onNone: (): string[] => [], onSome: publicStores });
        if (!query.store) {
          const stores = Option.match(manifest, { onNone: () => [], onSome: (m) => m.storage });
          return { stores, public: served };
        }
        return yield* data.storage({
          app,
          stage,
          store: query.store,
          public: served.includes(query.store),
          prefix: query.prefix,
          cursor: query.cursor,
        });
      }),

      storageUrl: Effect.fn('manage.storageUrl')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (query.key.includes('..')) return yield* BadRequest.of('invalid key');
        const manifest = yield* access.liveManifest(app, stage);
        const served = Option.match(manifest, { onNone: (): string[] => [], onSome: publicStores });
        return {
          url: yield* data.downloadUrl({
            app,
            stage,
            store: query.store,
            public: served.includes(query.store),
            key: query.key,
          }),
        };
      }),

      secrets: Effect.fn('manage.secrets')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const [set, manifest] = yield* Effect.all(
          [secrets.list(app, stage), access.liveManifest(app, stage)],
          {
            concurrency: 'unbounded',
          },
        );
        const declared = Option.match(manifest, { onNone: () => [], onSome: (m) => m.secrets });
        return { secrets: set, declared, missing: declared.filter((n) => !set.some((s) => s.name === n)) };
      }),

      putSecret: Effect.fn('manage.putSecret')(function* ({ params, query, payload }) {
        const { app } = yield* access.memberApp(params.app);
        const name = yield* secretName(params.name);
        yield* secrets.put(app.name, name, payload.value, secretStage(query));
      }),

      deleteSecret: Effect.fn('manage.deleteSecret')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const name = yield* secretName(params.name);
        yield* secrets.remove(app.name, name, secretStage(query));
      }),

      runCron: Effect.fn('manage.runCron')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const manifest = yield* access.liveManifest(app, stage);
        if (Option.isNone(manifest) || !manifest.value.crons[params.name])
          return yield* NotFound.of(`cron ${params.name} on ${stage}`);
        yield* queues.runCron(app, stage, manifest.value, params.name);
        return { started: params.name };
      }),

      invokeJob: Effect.fn('manage.invokeJob')(function* ({ params, query, payload }) {
        const { app: record, member } = yield* access.memberApp(params.app);
        const app = record.name;
        const stage = stageOf(query.stage);
        const name = params.name;
        if (!INVOKE_NAME_PATTERN.test(name))
          return yield* BadRequest.of(`"${name}" isn't an invoke handler's name`);
        const manifest = yield* access.liveManifest(app, stage);
        if (Option.isNone(manifest)) return yield* NotFound.of(`a deployment of ${app} on ${stage}`);
        if (!manifest.value.worker)
          return yield* new NotFound({
            code: 'not_found',
            message: `${app}/${stage} has no worker: its live deployment declares no worker, queues, events or crons in plat.config.ts`,
          });
        // Exactly what `Jobs.invoke` sends, with a trace of its own to follow the run by.
        const job = invokePayload(name, payload.payload, newTraceId());
        const bytes = jobPayloadBytes(job);
        if (bytes > JOB_PAYLOAD_MAX_BYTES)
          return yield* new BadRequest({
            code: 'payload_too_large',
            message: `the job is ${Math.ceil(bytes / 1024)} KB of JSON as the worker gets it, and a job is at most ${JOB_PAYLOAD_MAX_BYTES / 1024} KB: put a large payload in a store and pass its key`,
          });
        yield* queues.invokeJob(app, stage, job);
        // Operator actions have no store of their own: this line is the record (the platform's logs).
        yield* Effect.logInfo('invoked a job').pipe(
          Effect.annotateLogs({ app, stage, job: name, actor: member.github, trace: job.trace, bytes }),
        );
        return { invoked: name, stage, trace: job.trace!, bytes };
      }),

      redrive: Effect.fn('manage.redrive')(function* ({ params, query, payload }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const manifest = yield* access.liveManifest(app, stage);
        if (Option.isNone(manifest)) return yield* NotFound.of(`a deployment of ${app} on ${stage}`);
        const count = yield* queues
          .redrive(app, stage, manifest.value, payload.ids)
          .pipe(Effect.mapError((e) => new Conflict({ code: 'redrive_failed', message: e.message })));
        return { count };
      }),

      discard: Effect.fn('manage.discard')(function* ({ params, query, payload }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const count = yield* queues
          .discard(app, stage, payload.ids)
          .pipe(Effect.mapError((e) => new Conflict({ code: 'discard_failed', message: e.message })));
        return { count };
      }),

      suppressed: Effect.fn('manage.suppressed')(function* ({ params, query }) {
        const { app, stage } = yield* emailScope(params.app, query.stage);
        return yield* email.suppressed(app, stage, query.next);
      }),

      unsuppress: Effect.fn('manage.unsuppress')(function* ({ params, query }) {
        const { app, stage } = yield* emailScope(params.app, query.stage);
        const address = params.address.trim();
        if (!isEmailAddress(address)) return yield* BadRequest.of(`"${address}" is not an email address`);
        return yield* email.unsuppress(app, stage, address);
      }),

      resumeEmail: Effect.fn('manage.resumeEmail')(function* ({ params, query }) {
        const { app, stage } = yield* emailScope(params.app, query.stage);
        return yield* email.resume(app, stage);
      }),
    });
  }),
);
