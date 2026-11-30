import { createHash } from 'node:crypto';
import { GetFunctionConfigurationCommand, InvokeCommand } from '@aws-sdk/client-lambda';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { S3Location } from '../index.ts';
import { type EngineContext, errorMessage, isNotFound } from '../util.ts';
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
   * Waits at most `graceMs` from the call for a cache still being made, then
   * stops it. Never rejects.
   */
  take(): Promise<ShippedCode | undefined>;
  /**
   * After `functionName`'s code update: warns when it runs another runtime
   * version than the one that built its cache (Lambda moved it to a newer
   * one first), whose Node won't use the cache. Never rejects.
   */
  checkRuntime(functionName: string): Promise<void>;
  /** Stops it without waiting: the deploy failed before it needed the code. */
  cancel(): void;
  /** Settles once it's done or stopped. Never rejects. */
  readonly settled: Promise<unknown>;
}

/**
 * How much longer a deploy waits for a function's code when its cache is still being made. The
 * builder takes ~0.9–1 s, but a deploy's code update usually comes ~2–3 s after its start, before
 * the bundle's download, hash, builder lookup and invocation are all done: at 2 s atlas's first
 * 0.8.0 deploy (2026-11-30) missed by half a second for both its functions.
 */
export const CACHE_GRACE_MS = 5_000;
/** The builder's invocation, whoever waits for it. */
const INVOKE_TIMEOUT_MS = 15_000;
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
 * nothing about it can fail or hold up a deploy by more than `graceMs`: on any
 * failure the bundle ships as built. `resource` names the function(s) in the
 * deploy's log lines.
 */
export function compileCacheJob(
  ctx: EngineContext,
  spec: { artifact: S3Location | undefined; resource: string; graceMs?: number },
): CompileCacheJob {
  const stop = new AbortController();
  const graceMs = spec.graceMs ?? CACHE_GRACE_MS;
  const { artifact, resource } = spec;
  // The builder's runtime version, once a cache made on it is what ships.
  let builtOn: string | undefined;
  // The bundle as built, with its hash (the deploy hashed it before there was a cache, to leave a
  // function already running it alone): unreadable, the code is updated anyway.
  const built: Promise<{ shipped: ShippedCode; hex?: string } | undefined> = artifact
    ? download(ctx, artifact).then(
        ({ bytes }) => {
          const digest = createHash('sha256').update(bytes).digest();
          return {
            shipped: { code: artifact, codeSha256: digest.toString('base64') },
            hex: digest.toString('hex'),
          };
        },
        () => ({ shipped: { code: artifact } }),
      )
    : Promise.resolve(undefined);
  const cached: Promise<(ShippedCode & { runtime?: string }) | undefined> = built.then(async (b) => {
    if (!b?.hex || ctx.target !== 'aws') return undefined;
    try {
      return await withCompileCache(ctx, b.shipped.code, b.hex, resource, stop.signal);
    } catch (e) {
      if (!stop.signal.aborted)
        ctx.log('warn', `deploying without a compile cache: ${errorMessage(e)}`, resource);
      return undefined;
    }
  });
  return {
    async take() {
      const b = await built;
      if (!b) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), graceMs);
      });
      const result = await Promise.race([cached, late]);
      clearTimeout(timer);
      if (result === 'late') {
        stop.abort();
        ctx.log('info', `deploying without a compile cache: not ready within ${graceMs} ms`, resource);
        return b.shipped;
      }
      if (!result) return b.shipped;
      const { runtime, ...code } = result;
      builtOn = runtime;
      return code;
    },
    async checkRuntime(functionName) {
      if (!builtOn) return;
      try {
        const fn = await ctx.clients.lambda.send(
          new GetFunctionConfigurationCommand({ FunctionName: functionName }),
        );
        const runs = fn.RuntimeVersionConfig?.RuntimeVersionArn;
        if (runs && runs !== builtOn)
          ctx.log(
            'warn',
            `${functionName} runs runtime ${runtimeVersion(runs)} and its compile cache was built on ${runtimeVersion(builtOn)}: unused until ${COMPILE_CACHE_FUNCTION} runs it too`,
            resource,
          );
      } catch {}
    },
    cancel: () => stop.abort(),
    settled: cached,
  };
}

async function withCompileCache(
  ctx: EngineContext,
  artifact: S3Location,
  bundleHex: string,
  resource: string,
  signal: AbortSignal,
): Promise<(ShippedCode & { runtime?: string }) | undefined> {
  const builder = await ctx.clients.lambda
    .send(new GetFunctionConfigurationCommand({ FunctionName: COMPILE_CACHE_FUNCTION }), {
      abortSignal: signal,
    })
    .catch((e: unknown) => {
      if (isNotFound(e)) return undefined;
      throw e;
    });
  if (!builder) {
    ctx.log('info', `no compile cache: the platform has no ${COMPILE_CACHE_FUNCTION} function yet`, resource);
    return undefined;
  }
  const runtime = builder.RuntimeVersionConfig?.RuntimeVersionArn;
  const key = compileCacheKey(bundleHex, runtimeVersion(runtime));
  const bucket = artifact.bucket;
  const existing = await shipped(ctx, { bucket, key }, signal);
  if (existing) return { ...existing, ...(runtime ? { runtime } : {}) };

  const request: CompileCacheRequest = {
    v: 1,
    source: await getSignedUrl(
      ctx.clients.s3,
      new GetObjectCommand({ Bucket: bucket, Key: artifact.key, VersionId: artifact.versionId }),
      { expiresIn: URL_EXPIRY_SECONDS },
    ),
    target: await getSignedUrl(ctx.clients.s3, new PutObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: URL_EXPIRY_SECONDS,
    }),
  };
  const res = await ctx.clients.lambda.send(
    new InvokeCommand({
      FunctionName: COMPILE_CACHE_FUNCTION,
      Payload: new TextEncoder().encode(JSON.stringify(request)),
    }),
    { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(INVOKE_TIMEOUT_MS)]) },
  );
  const payload = new TextDecoder().decode(res.Payload ?? new Uint8Array());
  if (res.FunctionError) throw new Error(`${COMPILE_CACHE_FUNCTION} failed: ${payload.slice(0, 300)}`);
  const result = JSON.parse(payload) as CompileCacheResult;
  if (!result.ok) {
    ctx.log('info', `no compile cache: ${result.reason}`, resource);
    return undefined;
  }
  const made = await shipped(ctx, { bucket, key }, signal);
  if (!made) throw new Error(`${COMPILE_CACHE_FUNCTION} answered but wrote nothing`);
  ctx.log(
    'info',
    `compile cache for ${result.tag}: ${result.modules} modules, ${Math.round(result.bytes / 1024)} KiB, ${result.ms} ms`,
    resource,
  );
  return { ...made, ...(runtime ? { runtime } : {}) };
}

/** The last part of a runtime version ARN (`arn:aws:lambda:<region>::runtime:<hash>`), shortened. */
export function runtimeVersion(arn: string | undefined): string {
  const id = arn?.split(':').pop();
  return id ? id.slice(0, 16) : 'unknown';
}

/** The cache zip at `loc` as a code update takes it (that very version), or undefined when there's none. */
async function shipped(
  ctx: EngineContext,
  loc: { bucket: string; key: string },
  signal: AbortSignal,
): Promise<ShippedCode | undefined> {
  try {
    const { bytes, versionId } = await download(ctx, loc, signal);
    return {
      code: { ...loc, ...(versionId ? { versionId } : {}) },
      codeSha256: createHash('sha256').update(bytes).digest('base64'),
    };
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

async function download(
  ctx: EngineContext,
  loc: S3Location,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; versionId?: string }> {
  const res = await ctx.clients.s3.send(
    new GetObjectCommand({ Bucket: loc.bucket, Key: loc.key, VersionId: loc.versionId }),
    signal ? { abortSignal: signal } : {},
  );
  return {
    bytes: await res.Body!.transformToByteArray(),
    ...(res.VersionId ? { versionId: res.VersionId } : {}),
  };
}
