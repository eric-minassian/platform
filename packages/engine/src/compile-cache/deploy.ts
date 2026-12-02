import { createHash } from 'node:crypto';
import { GetFunctionConfigurationCommand, InvokeCommand } from '@aws-sdk/client-lambda';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Duration, Effect, Fiber, Option, Schema, type Scope } from 'effect';
import { Aws, send } from '../aws.ts';
import { AwsError, ignoreNotFound, ResourceFailed } from '../errors.ts';
import type { S3Location } from '../index.ts';
import { COMPILE_CACHE_FUNCTION, type CompileCacheRequest, type CompileCacheResult } from './build.ts';

/** What a function's code update deploys, with its SHA-256 (base64, Lambda's `CodeSha256`) when known. */
export interface ShippedCode {
  code: S3Location;
  codeSha256?: string | undefined;
}

export interface CompileCacheJob {
  /**
   * The code to deploy: the bundle with its compile cache, or as built when it
   * gets none (no builder yet, a bundle from before the cache, any failure).
   * Waits at most `grace` for a cache still being made, then stops it. Never
   * fails.
   */
  readonly take: Effect.Effect<ShippedCode | undefined>;
  /**
   * After `functionName`'s code update: warns when it runs another runtime
   * version than the one that built its cache (Lambda moved it to a newer
   * one first), whose Node won't use the cache. Never fails.
   */
  checkRuntime(functionName: string): Effect.Effect<void>;
}

/**
 * How much longer a deploy waits for a function's code when its cache is still being made. The
 * builder takes ~0.9–1 s, but a deploy's code update usually comes ~2–3 s after its start, before
 * the bundle's download, hash, builder lookup and invocation are all done: at 2 s atlas's first
 * 0.8.0 deploy (2026-11-30) missed by half a second for both its functions.
 */
export const CACHE_GRACE = Duration.seconds(5);
/** The builder's invocation, whoever waits for it. */
const INVOKE_TIMEOUT = Duration.seconds(15);
const URL_EXPIRY_SECONDS = 300;

/**
 * A bundle with its cache, next to the artifacts: by the bundle's SHA-256, so
 * every deploy of the same build (a redeploy, a compute switch, another stage)
 * finds it, and by the builder's runtime version, as a cache is only good for
 * the Node build that made it. The bucket's lifecycle rule expires them with
 * the artifacts.
 */
export const compileCacheKey = (bundleSha256Hex: string, runtime: string) =>
  `compile-cache/${bundleSha256Hex}/${runtime}.zip`;

/**
 * Starts getting `artifact` (a server or worker zip) its compile cache
 * (`build.ts`), from the deploy's start, so it's usually ready before the
 * function's code update needs it. A cache only speeds up a cold start, so
 * nothing about it can fail or hold up a deploy by more than `grace`: on any
 * failure the bundle ships as built. Its work runs in the caller's scope, so
 * a deploy that ends (or fails) before taking the code stops it. `resource`
 * names the function(s) in the deploy's log lines.
 */
export const compileCacheJob = Effect.fn('compileCacheJob')(function* (spec: {
  artifact: S3Location | undefined;
  resource: string;
  grace?: Duration.Input;
}): Effect.fn.Return<CompileCacheJob, never, Aws | Scope.Scope> {
  const { artifact, resource } = spec;
  const grace = spec.grace ?? CACHE_GRACE;
  const aws = yield* Aws;
  const log = (effect: Effect.Effect<void>) => Effect.annotateLogs(effect, { resource });
  // The builder's runtime version, once a cache made on it is what ships.
  let builtOn: string | undefined;
  // The bundle as built, with its hash (the deploy hashed it before there was a cache, to leave a
  // function already running it alone): unreadable, the code is updated anyway.
  const built = yield* Effect.forkScoped(
    artifact
      ? download(artifact).pipe(
          Effect.map(({ bytes }) => {
            const digest = createHash('sha256').update(bytes).digest();
            return {
              shipped: { code: artifact, codeSha256: digest.toString('base64') },
              hex: digest.toString('hex'),
            };
          }),
          Effect.orElseSucceed(() => ({ shipped: { code: artifact } as ShippedCode, hex: undefined })),
        )
      : Effect.succeed(undefined),
  );
  const cached = yield* Effect.forkScoped(
    Effect.flatMap(Fiber.join(built), (b) =>
      !b?.hex || aws.target !== 'aws'
        ? Effect.succeed(undefined)
        : withCompileCache(b.shipped.code, b.hex).pipe(
            Effect.annotateLogs({ resource }),
            Effect.catch((e) =>
              log(Effect.logWarning(`deploying without a compile cache: ${e.message}`)).pipe(
                Effect.as(undefined),
              ),
            ),
          ),
    ),
  );
  const take = Effect.gen(function* () {
    const b = yield* Fiber.join(built);
    if (!b) return undefined;
    const result = yield* Fiber.join(cached).pipe(Effect.timeoutOption(grace));
    if (Option.isNone(result)) {
      yield* Fiber.interrupt(cached);
      yield* log(
        Effect.logInfo(`deploying without a compile cache: not ready within ${Duration.toMillis(grace)} ms`),
      );
      return b.shipped;
    }
    if (!result.value) return b.shipped;
    const { runtime, ...code } = result.value;
    builtOn = runtime;
    return code;
  });
  const checkRuntime = (functionName: string) =>
    Effect.gen(function* () {
      if (!builtOn) return;
      const fn = yield* aws.send(
        'lambda',
        new GetFunctionConfigurationCommand({ FunctionName: functionName }),
      );
      const runs = fn.RuntimeVersionConfig?.RuntimeVersionArn;
      if (runs && runs !== builtOn)
        yield* log(
          Effect.logWarning(
            `${functionName} runs runtime ${runtimeVersion(runs)} and its compile cache was built on ${runtimeVersion(builtOn)}: unused until ${COMPILE_CACHE_FUNCTION} runs it too`,
          ),
        );
    }).pipe(Effect.ignore);
  return { take, checkRuntime };
});

/** The builder's answer. */
const CompileCacheAnswer: Schema.Codec<CompileCacheResult, string> = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      ok: Schema.Literal(true),
      tag: Schema.String,
      modules: Schema.Number,
      bytes: Schema.Number,
      ms: Schema.Number,
    }),
    Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
  ]),
);

const withCompileCache = Effect.fnUntraced(function* (artifact: S3Location, bundleHex: string) {
  const aws = yield* Aws;
  const builder = yield* ignoreNotFound(
    send('lambda', new GetFunctionConfigurationCommand({ FunctionName: COMPILE_CACHE_FUNCTION })),
  );
  if (!builder) {
    yield* Effect.logInfo(`no compile cache: the platform has no ${COMPILE_CACHE_FUNCTION} function yet`);
    return undefined;
  }
  const runtime = builder.RuntimeVersionConfig?.RuntimeVersionArn;
  const key = compileCacheKey(bundleHex, runtimeVersion(runtime));
  const bucket = artifact.bucket;
  const existing = yield* shipped({ bucket, key });
  if (existing) return { ...existing, ...(runtime ? { runtime } : {}) };

  const sign = (command: GetObjectCommand | PutObjectCommand) =>
    Effect.tryPromise({
      try: () => getSignedUrl(aws.clients.s3, command, { expiresIn: URL_EXPIRY_SECONDS }),
      catch: (cause) => AwsError.classify(command, cause),
    });
  const request: CompileCacheRequest = {
    v: 1,
    source: yield* sign(
      new GetObjectCommand({ Bucket: bucket, Key: artifact.key, VersionId: artifact.versionId }),
    ),
    target: yield* sign(new PutObjectCommand({ Bucket: bucket, Key: key })),
  };
  const res = yield* send(
    'lambda',
    new InvokeCommand({
      FunctionName: COMPILE_CACHE_FUNCTION,
      Payload: new TextEncoder().encode(JSON.stringify(request)),
    }),
  ).pipe(Effect.timeout(INVOKE_TIMEOUT));
  const payload = new TextDecoder().decode(res.Payload ?? new Uint8Array());
  if (res.FunctionError)
    return yield* new ResourceFailed({
      message: `${COMPILE_CACHE_FUNCTION} failed: ${payload.slice(0, 300)}`,
    });
  const result = yield* Schema.decodeUnknownEffect(CompileCacheAnswer)(payload);
  if (!result.ok) {
    yield* Effect.logInfo(`no compile cache: ${result.reason}`);
    return undefined;
  }
  const made = yield* shipped({ bucket, key });
  if (!made)
    return yield* new ResourceFailed({ message: `${COMPILE_CACHE_FUNCTION} answered but wrote nothing` });
  yield* Effect.logInfo(
    `compile cache for ${result.tag}: ${result.modules} modules, ${Math.round(result.bytes / 1024)} KiB, ${result.ms} ms`,
  );
  return { ...made, ...(runtime ? { runtime } : {}) };
});

/** The last part of a runtime version ARN (`arn:aws:lambda:<region>::runtime:<hash>`), shortened. */
export function runtimeVersion(arn: string | undefined): string {
  const id = arn?.split(':').pop();
  return id ? id.slice(0, 16) : 'unknown';
}

/** The cache zip at `loc` as a code update takes it (that very version), or undefined when there's none. */
const shipped = (loc: { bucket: string; key: string }) =>
  ignoreNotFound(
    Effect.map(download(loc), ({ bytes, versionId }): ShippedCode => ({
      code: { ...loc, ...(versionId ? { versionId } : {}) },
      codeSha256: createHash('sha256').update(bytes).digest('base64'),
    })),
  );

const download = Effect.fnUntraced(function* (loc: S3Location) {
  const command = new GetObjectCommand({ Bucket: loc.bucket, Key: loc.key, VersionId: loc.versionId });
  const res = yield* send('s3', command);
  const bytes = yield* Effect.tryPromise({
    try: () => res.Body!.transformToByteArray(),
    catch: (cause) => AwsError.classify(command, cause),
  });
  return { bytes, ...(res.VersionId ? { versionId: res.VersionId } : {}) };
});
