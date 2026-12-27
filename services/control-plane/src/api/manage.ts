/**
 * What members read and change of an app by hand: its documents, files, secrets, jobs, realtime
 * channels and email. Everything that changes something is recorded in the app's activity.
 */
import {
  type ActivityEvent,
  declaredChannel,
  ENV_NAME_PATTERN,
  INVOKE_NAME_PATTERN,
  invokePayload,
  isChannel,
  isEmailAddress,
  JOB_MARKER,
  JOB_PAYLOAD_MAX_BYTES,
  type JobPayload,
  jobPayloadBytes,
  newId,
  newTraceId,
  publicStores,
  REALTIME_MAX_EVENT_BYTES,
  type ResolvedManifest,
  type SendJobRequest,
  storagePath,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { ownJobsOnly } from '../authz.ts';
import { AppChannels } from '../channels.ts';
import { DataBrowser } from '../data.ts';
import { AppEmail } from '../email.ts';
import { AppFiles, fileKeyError, type StoreRef } from '../files.ts';
import { AppQueues } from '../jobs/queues.ts';
import { Logs } from '../logs.ts';
import { payloadCheck } from '../payloads.ts';
import { Activity, type NewEvent } from '../repos/activity.ts';
import { SentEmails } from '../repos/sent-emails.ts';
import { Stages } from '../repos/stages.ts';
import { AppSecrets } from '../secrets.ts';
import { Access, stageOf } from './access.ts';
import { dataEvent } from './changes.ts';

/** `?scope=shared` targets the app-wide value (no stage); otherwise the stage (`?stage=`, default prod). */
const secretStage = (query: {
  readonly scope?: 'shared' | 'stage' | undefined;
  readonly stage?: string | undefined;
}) => (query.scope === 'shared' ? undefined : stageOf(query.stage));

const secretName = (name: string) =>
  ENV_NAME_PATTERN.test(name)
    ? Effect.succeed(name)
    : Effect.fail(BadRequest.of(`secret names must match ${ENV_NAME_PATTERN}`));

/** How far back a run whose payload is sent again is looked for: as long as most apps keep their logs. */
const RERUN_LOOKBACK_MS = 30 * 86_400_000;
/** A message's `limit`, as the other lists have it. */
const EMAILS_DEFAULT = 50;
const EMAILS_MAX = 200;
/** Changes looked through for who set each secret last. */
const SECRET_SETS_READ = 200;

/** `1.2 MB`, for a note. */
const sizeText = (bytes: number) => {
  const units = ['B', 'KB', 'MB', 'GB'];
  const power = bytes < 1024 ? 0 : Math.min(3, Math.floor(Math.log2(bytes) / 10));
  const value = bytes / 1024 ** power;
  return `${value < 10 && power > 0 ? value.toFixed(1) : Math.round(value)} ${units[power]}`;
};

const tooLarge = (bytes: number) =>
  new BadRequest({
    code: 'payload_too_large',
    message: `the job is ${Math.ceil(bytes / 1024)} KB of JSON as the worker gets it, and a job is at most ${JOB_PAYLOAD_MAX_BYTES / 1024} KB: put a large payload in a store and pass its key`,
  });

/** One file by its path, several by their store and how many (pure). */
const filesChanged = (
  store: string,
  keys: ReadonlyArray<string>,
): Pick<NewEvent, 'target' | 'targets' | 'count'> =>
  keys.length === 1
    ? { target: `${store}/${keys[0]}` }
    : { target: store, count: keys.length, targets: keys.map((k) => `${store}/${k}`) };

export const ManageLive = HttpApiBuilder.group(
  PlatformApi,
  'manage',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const channels = yield* AppChannels;
    const data = yield* DataBrowser;
    const email = yield* AppEmail;
    const files = yield* AppFiles;
    const logs = yield* Logs;
    const queues = yield* AppQueues;
    const secrets = yield* AppSecrets;
    const sentEmails = yield* SentEmails;
    const stageRepo = yield* Stages;

    const scope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const found = yield* access.memberApp(app);
      return {
        app: found.app.name,
        stage: stageOf(stage),
        actor: found.member.github,
        // What's kept by name from before then is another app's, which had it first.
        since: found.app.createdAt,
      };
    });

    /** The stage's live manifest; 404 when nothing is live on it. */
    const live = Effect.fnUntraced(function* (app: string, stage: string) {
      const manifest = yield* access.liveManifest(app, stage);
      if (Option.isNone(manifest)) return yield* NotFound.of(`a deployment of ${app} on ${stage}`);
      return manifest.value;
    });

    /** A store the live deployment declares, to change it; 404 for any other. */
    const declaredStore = Effect.fnUntraced(function* (app: string, stage: string, store: string) {
      const manifest = yield* live(app, stage);
      if (!manifest.storage.includes(store)) return yield* NotFound.of(`store ${store} on ${stage}`);
      return { app, stage, store, public: publicStores(manifest).includes(store) } satisfies StoreRef;
    });

    /** A store to read: one a deployment no longer declares still has its files. */
    const readStore = Effect.fnUntraced(function* (app: string, stage: string, store: string) {
      const manifest = yield* access.liveManifest(app, stage);
      const served = Option.match(manifest, { onNone: (): string[] => [], onSome: publicStores });
      return { app, stage, store, public: served.includes(store) } satisfies StoreRef;
    });

    const fileKeys = Effect.fnUntraced(function* (keys: ReadonlyArray<string>) {
      const problem = keys.map(fileKeyError).find((p) => p !== undefined);
      return yield* problem ? BadRequest.of(problem) : Effect.void;
    });

    /**
     * What a send or publish carries: its payload, or the one the run `rerunOf` was given, from its
     * log line. Refused when the line doesn't have all of it, so a run never gets part of a payload,
     * and when runs of one trace were given different ones: a trace is all that one request sent.
     */
    const payloadOf = Effect.fnUntraced(function* (
      app: string,
      stage: string,
      kind: 'queue' | 'event',
      name: string,
      request: SendJobRequest,
    ) {
      if (request.payload !== undefined || request.rerunOf === undefined) return request.payload;
      const now = yield* Clock.currentTimeMillis;
      const lines = yield* logs.trace({
        app,
        stage,
        trace: request.rerunOf,
        from: now - RERUN_LOOKBACK_MS,
        to: now,
      });
      const runs = lines.filter((e) => e.t === 'job' && e.kind === kind && e.name === name);
      const [run] = runs;
      if (run?.t !== 'job')
        return yield* BadRequest.of(`no run of the ${kind} ${name} has the trace ${request.rerunOf}`);
      // A run and its retries were given the same one.
      if (runs.some((r) => r.t === 'job' && r.payload !== run.payload))
        return yield* BadRequest.of(
          `the trace ${request.rerunOf} has several runs of ${name}, given different payloads: send the payload itself`,
        );
      if (run.payload === undefined || run.payloadCut)
        return yield* BadRequest.of(
          run.payloadCut
            ? 'the run’s log line has only the start of its payload: send the payload itself'
            : 'the run didn’t log its payload (logPayload: false, or an SDK before 0.15.0): send the payload itself',
        );
      return yield* Effect.try({
        try: (): unknown => JSON.parse(run.payload!),
        catch: () => BadRequest.of('the run’s logged payload is not JSON: send the payload itself'),
      });
    });

    /** Refuses a payload its declared schema doesn't take. */
    const checkPayload = Effect.fnUntraced(function* (schema: unknown, payload: unknown, what: string) {
      const check = yield* payloadCheck(schema);
      const problem = Option.isSome(check) ? check.value(payload) : undefined;
      return yield* problem ? BadRequest.of(`${what} doesn’t fit its schema: ${problem}`) : Effect.void;
    });

    /** Sends a queue's message or an event, as the app's own code would. */
    const send = Effect.fnUntraced(function* (
      target: { readonly app: string; readonly stage: string; readonly actor: string },
      manifest: ResolvedManifest,
      kind: 'queue' | 'event',
      name: string,
      request: SendJobRequest,
    ) {
      const { app, stage, actor } = target;
      const payload = yield* payloadOf(app, stage, kind, name, request);
      if (payload === undefined) return yield* BadRequest.of('payload is missing: the JSON to send');
      const schemas = kind === 'queue' ? manifest.schemas?.queues : manifest.schemas?.events;
      yield* checkPayload(schemas?.[name], payload, 'payload');
      const trace = newTraceId();
      const job: JobPayload = {
        __platform: JOB_MARKER,
        kind,
        name,
        id: newId(),
        attempt: 1,
        sentAt: yield* Clock.currentTimeMillis,
        ...(kind === 'queue' ? { body: payload } : { detail: payload }),
        trace,
      };
      const bytes = jobPayloadBytes(job);
      if (bytes > JOB_PAYLOAD_MAX_BYTES) return yield* tooLarge(bytes);
      yield* queues.send(app, stage, manifest, job, request.delaySeconds);
      yield* activity.record(app, {
        stage,
        actor,
        kind: 'job.send',
        target: name,
        trace,
        ...(request.rerunOf ? { note: `Rerun of ${request.rerunOf}` } : {}),
      });
      return { trace, bytes };
    });

    /** Records a change to a stage. */
    const record = (
      { app, stage, actor }: { readonly app: string; readonly stage?: string; readonly actor: string },
      event: Omit<NewEvent, 'actor' | 'stage'>,
    ) => Effect.asVoid(activity.record(app, { ...(stage === undefined ? {} : { stage }), actor, ...event }));

    /** Records dead letters redriven or discarded, given the job of each: a change for every job. */
    const recordLetters = (
      target: Parameters<typeof record>[0],
      kind: 'dead.redrive' | 'dead.discard',
      jobs: ReadonlyArray<string>,
    ) =>
      Effect.forEach(
        Map.groupBy(jobs, (name) => name),
        ([name, { length: count }]) => record(target, { kind, count, ...(name ? { target: name } : {}) }),
        { discard: true },
      );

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

      queryData: Effect.fn('manage.queryData')(function* ({ params, query, payload }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        return yield* data.query(app, stage, payload);
      }),

      writeData: Effect.fn('manage.writeData')(function* ({ params, query, payload }) {
        const { app, stage, actor } = yield* scope(params.app, query.stage);
        const { documents, changes } = yield* data.write(app, stage, payload.collection, payload.writes);
        const event = { stage, actor, ...dataEvent(payload.collection, changes) };
        return { documents, activity: yield* activity.record(app, event) };
      }),

      storage: Effect.fn('manage.storage')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (!query.store) {
          const manifest = yield* access.liveManifest(app, stage);
          return Option.match(manifest, {
            onNone: () => ({ stores: [], public: [] }),
            onSome: (m) => ({ stores: m.storage, public: publicStores(m) }),
          });
        }
        return yield* files.list(yield* readStore(app, stage, query.store), {
          prefix: query.prefix,
          cursor: query.cursor,
          folders: query.folders === '1',
          sort: query.sort,
          find: query.find,
          links: query.links === '1',
          details: query.details === '1',
        });
      }),

      storageUrl: Effect.fn('manage.storageUrl')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        yield* fileKeys([query.key]);
        const store = yield* readStore(app, stage, query.store);
        return { url: yield* files.downloadUrl(store, query.key, query.download === '1') };
      }),

      storageUsage: Effect.fn('manage.storageUsage')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (query.prefix && !query.store)
          return yield* BadRequest.of('prefix counts one store’s folder: give its store too');
        const manifest = yield* access.liveManifest(app, stage);
        if (Option.isNone(manifest)) return { stores: [] };
        const { storage, storageOptions } = manifest.value;
        const names = query.store === undefined ? storage : storage.filter((s) => s === query.store);
        if (query.store !== undefined && !names.length)
          return yield* NotFound.of(`store ${query.store} on ${stage}`);
        const served = publicStores(manifest.value);
        const stores = yield* Effect.forEach(
          names,
          Effect.fnUntraced(function* (store) {
            const isPublic = served.includes(store);
            const days = storageOptions[store]?.expireAfterDays;
            const counted = yield* files.usage({ app, stage, store, public: isPublic }, query.prefix);
            return {
              store,
              public: isPublic,
              ...(days === undefined ? {} : { expireAfterDays: days }),
              ...counted,
            };
          }),
          { concurrency: 4 },
        );
        return { stores };
      }),

      storageObject: Effect.fn('manage.storageObject')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        yield* fileKeys([query.key]);
        const store = yield* readStore(app, stage, query.store);
        const [object, stageItem] = yield* Effect.all(
          [files.object(store, query.key), stageRepo.get(app, stage)],
          {
            concurrency: 2,
          },
        );
        const host = Option.isSome(stageItem) ? stageItem.value.host : undefined;
        return {
          ...object,
          ...(store.public && host
            ? { publicUrl: `https://${host}${storagePath(store.store, query.key)}` }
            : {}),
        };
      }),

      storageUpload: Effect.fn('manage.storageUpload')(function* ({ params, query, payload }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const store = yield* declaredStore(app, stage, payload.store);
        return yield* files.upload(store, payload);
      }),

      storageUploaded: Effect.fn('manage.storageUploaded')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        const store = yield* declaredStore(target.app, target.stage, payload.store);
        const replaced = payload.replaced ?? [];
        yield* fileKeys([...payload.keys, ...replaced]);
        // Only what's there is recorded: a PUT that failed uploaded nothing.
        const there = yield* files.present(store, payload.keys);
        if (!there.length)
          return yield* NotFound.of(
            `${payload.keys.length === 1 ? 'the file' : 'any of the files'} uploaded`,
          );
        const stored = new Set(there.map((o) => o.key));
        const old = replaced.filter((key) => stored.has(key));
        if (store.public && old.length) yield* files.invalidate(store, old);
        const bytes = there.reduce((sum, o) => sum + o.size, 0);
        return yield* record(target, {
          kind: 'storage.put',
          ...filesChanged(store.store, [...stored]),
          note: `${sizeText(bytes)}${old.length === 0 ? '' : old.length === stored.size ? ', replaced' : `, ${old.length} replaced`}`,
        });
      }),

      storageDelete: Effect.fn('manage.storageDelete')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        const store = yield* declaredStore(target.app, target.stage, payload.store);
        const keys = [...new Set(payload.keys)];
        yield* fileKeys(keys);
        // One file's size, for its entry in the activity: what was deleted can't be looked at after.
        const [one] = keys.length === 1 ? yield* files.present(store, keys) : [];
        yield* files.remove(store, keys);
        if (store.public) yield* files.invalidate(store, keys);
        return yield* record(target, {
          kind: 'storage.delete',
          ...filesChanged(store.store, keys),
          ...(one ? { note: sizeText(one.size) } : {}),
        });
      }),

      secrets: Effect.fn('manage.secrets')(function* ({ params, query }) {
        const { app, stage, since } = yield* scope(params.app, query.stage);
        const [set, manifest, sets] = yield* Effect.all(
          [
            secrets.list(app, stage),
            access.liveManifest(app, stage),
            activity.list(app, { kinds: ['secret.set'], from: since, limit: SECRET_SETS_READ }),
          ],
          { concurrency: 'unbounded' },
        );
        const declared = Option.match(manifest, { onNone: () => [], onSome: (m) => m.secrets });
        const descriptions = Option.match(manifest, {
          onNone: () => ({}),
          onSome: (m) => m.secretDescriptions,
        });
        /** Who set the value listed: the stage's own, or the one every stage shares. */
        const setBy = (name: string, shared: boolean): ActivityEvent | undefined =>
          sets.events.find((e) => e.target === name && (shared ? e.stage === undefined : e.stage === stage));
        return {
          secrets: set.map((s) => {
            const by = setBy(s.name, s.scope === 'shared');
            return by ? { ...s, updatedBy: by.actor } : s;
          }),
          declared,
          missing: declared.filter((n) => !set.some((s) => s.name === n)),
          ...(Object.keys(descriptions).length ? { descriptions } : {}),
        };
      }),

      putSecret: Effect.fn('manage.putSecret')(function* ({ params, query, payload }) {
        const { app, member } = yield* access.memberApp(params.app);
        const name = yield* secretName(params.name);
        const stage = secretStage(query);
        yield* secrets.put(app.name, name, payload.value, stage);
        return yield* record(
          { app: app.name, ...(stage === undefined ? {} : { stage }), actor: member.github },
          { kind: 'secret.set', target: name },
        );
      }),

      deleteSecret: Effect.fn('manage.deleteSecret')(function* ({ params, query }) {
        const { app, member } = yield* access.memberApp(params.app);
        const name = yield* secretName(params.name);
        const stage = secretStage(query);
        yield* secrets.remove(app.name, name, stage);
        return yield* record(
          { app: app.name, ...(stage === undefined ? {} : { stage }), actor: member.github },
          { kind: 'secret.remove', target: name },
        );
      }),

      sendMessage: Effect.fn('manage.sendMessage')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        yield* ownJobsOnly(target.app);
        const manifest = yield* live(target.app, target.stage);
        if (!manifest.queues[params.name])
          return yield* NotFound.of(`queue ${params.name} on ${target.stage}`);
        return yield* send(target, manifest, 'queue', params.name, payload);
      }),

      publishEvent: Effect.fn('manage.publishEvent')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        yield* ownJobsOnly(target.app);
        const manifest = yield* live(target.app, target.stage);
        if (!manifest.events.includes(params.name))
          return yield* NotFound.of(`event ${params.name} on ${target.stage}`);
        if (payload.delaySeconds)
          return yield* BadRequest.of('delaySeconds is for queues: an event is published now');
        return yield* send(target, manifest, 'event', params.name, payload);
      }),

      publishRealtime: Effect.fn('manage.publishRealtime')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        const { channel, event } = payload;
        const manifest = yield* live(target.app, target.stage);
        const pattern = manifest.realtime && declaredChannel(manifest.realtime.channels, channel);
        if (!manifest.realtime || !pattern || !isChannel(channel))
          return yield* new NotFound({
            code: 'not_found',
            message: manifest.realtime
              ? `${target.app}/${target.stage} declares no channel ${channel}: it has ${manifest.realtime.channels.join(', ')}`
              : `${target.app}/${target.stage} declares no realtime channels in plat.config.ts`,
          });
        yield* checkPayload(manifest.schemas?.channels[pattern], event, 'event');
        const json = JSON.stringify(event);
        if (json === undefined) return yield* BadRequest.of('event is missing: the JSON to publish');
        const bytes = Buffer.byteLength(json);
        if (bytes > REALTIME_MAX_EVENT_BYTES)
          return yield* new BadRequest({
            code: 'payload_too_large',
            message: `the event is ${Math.ceil(bytes / 1024)} KB of JSON, and a channel takes at most ${REALTIME_MAX_EVENT_BYTES / 1024} KB`,
          });
        yield* channels
          .publish(target.app, target.stage, channel, json)
          .pipe(Effect.mapError((e) => BadRequest.of(e.message)));
        return yield* record(target, { kind: 'realtime.publish', target: channel, note: `${bytes} bytes` });
      }),

      runCron: Effect.fn('manage.runCron')(function* ({ params, query }) {
        const target = yield* scope(params.app, query.stage);
        const { app, stage } = target;
        const manifest = yield* access.liveManifest(app, stage);
        if (Option.isNone(manifest) || !manifest.value.crons[params.name])
          return yield* NotFound.of(`cron ${params.name} on ${stage}`);
        const trace = newTraceId();
        yield* queues.runCron(app, stage, manifest.value, params.name, trace);
        yield* record(target, { kind: 'cron.run', target: params.name, trace });
        return { started: params.name };
      }),

      invokeJob: Effect.fn('manage.invokeJob')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        yield* ownJobsOnly(target.app);
        const { app, stage } = target;
        const { name } = params;
        if (!INVOKE_NAME_PATTERN.test(name))
          return yield* BadRequest.of(`"${name}" isn't an invoke handler's name`);
        const manifest = yield* live(app, stage);
        if (!manifest.worker)
          return yield* new NotFound({
            code: 'not_found',
            message: `${app}/${stage} has no worker: its live deployment declares no worker, queues, events or crons in plat.config.ts`,
          });
        // Exactly what `Jobs.invoke` sends, with a trace of its own to follow the run by.
        const trace = newTraceId();
        const job = invokePayload(name, payload.payload, trace);
        const bytes = jobPayloadBytes(job);
        if (bytes > JOB_PAYLOAD_MAX_BYTES) return yield* tooLarge(bytes);
        yield* queues.invokeJob(app, stage, job);
        yield* record(target, { kind: 'job.invoke', target: name, trace });
        return { invoked: name, stage, trace, bytes };
      }),

      redrive: Effect.fn('manage.redrive')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        const manifest = yield* live(target.app, target.stage);
        const jobs = yield* queues
          .redrive(target.app, target.stage, manifest, payload.ids)
          .pipe(Effect.mapError((e) => new Conflict({ code: 'redrive_failed', message: e.message })));
        yield* recordLetters(target, 'dead.redrive', jobs);
        return { count: jobs.length };
      }),

      discard: Effect.fn('manage.discard')(function* ({ params, query, payload }) {
        const target = yield* scope(params.app, query.stage);
        const jobs = yield* queues
          .discard(target.app, target.stage, payload.ids)
          .pipe(Effect.mapError((e) => new Conflict({ code: 'discard_failed', message: e.message })));
        yield* recordLetters(target, 'dead.discard', jobs);
        return { count: jobs.length };
      }),

      emailMessages: Effect.fn('manage.emailMessages')(function* ({ params, query }) {
        const { app, stage, since } = yield* emailScope(params.app, query.stage);
        return yield* sentEmails.list(app, stage, {
          from: since,
          to: query.to,
          status: query.status,
          cursor: query.cursor,
          limit: Math.max(1, Math.min(query.limit || EMAILS_DEFAULT, EMAILS_MAX)),
        });
      }),

      emailBody: Effect.fn('manage.emailBody')(function* ({ params, query }) {
        const { app, stage } = yield* emailScope(params.app, query.stage);
        const body = yield* email.body(app, stage, params.id);
        if (Option.isNone(body))
          return yield* new NotFound({
            code: 'not_found',
            message:
              'No body is kept for this message: email.keepBodies in plat.config.ts keeps those sent once it’s live, for 30 days',
          });
        return body.value;
      }),

      suppressed: Effect.fn('manage.suppressed')(function* ({ params, query }) {
        const { app, stage } = yield* emailScope(params.app, query.stage);
        return yield* email.suppressed(app, stage, query.next);
      }),

      suppress: Effect.fn('manage.suppress')(function* ({ params, query, payload }) {
        const target = yield* emailScope(params.app, query.stage);
        const { address, reason = 'bounce' } = payload;
        if (!isEmailAddress(address)) return yield* BadRequest.of(`"${address}" is not an email address`);
        const added = yield* email.suppress(target.app, target.stage, address, reason);
        yield* record(target, { kind: 'email.suppress', target: address, note: `Reason: ${reason}` });
        return added;
      }),

      unsuppress: Effect.fn('manage.unsuppress')(function* ({ params, query }) {
        const target = yield* emailScope(params.app, query.stage);
        const address = params.address.trim();
        if (!isEmailAddress(address)) return yield* BadRequest.of(`"${address}" is not an email address`);
        yield* email.unsuppress(target.app, target.stage, address);
        return yield* record(target, { kind: 'email.unsuppress', target: address });
      }),

      pauseEmail: Effect.fn('manage.pauseEmail')(function* ({ params, query }) {
        const target = yield* emailScope(params.app, query.stage);
        const sending = yield* email.pause(target.app, target.stage);
        yield* record(target, { kind: 'email.pause' });
        return sending;
      }),

      resumeEmail: Effect.fn('manage.resumeEmail')(function* ({ params, query }) {
        const target = yield* emailScope(params.app, query.stage);
        const sending = yield* email.resume(target.app, target.stage);
        yield* record(target, { kind: 'email.resume' });
        return sending;
      }),
    });
  }),
);
