import {
  type Api,
  type ApiKey,
  type AuthMode,
  type ChannelNamespace,
  CreateApiKeyCommand,
  CreateChannelNamespaceCommand,
  DeleteChannelNamespaceCommand,
  GetChannelNamespaceCommand,
  ListApiKeysCommand,
  ListApisCommand,
  UpdateApiKeyCommand,
  UpdateChannelNamespaceCommand,
} from '@aws-sdk/client-appsync';
import {
  type PlatformRuntimeConfig,
  platformNames,
  REALTIME_KVS_KEY,
  type RealtimeEdgeEntry,
  type RealtimeSubscribe,
} from '@ericminassian/platform-core';
import { Clock, Effect } from 'effect';
import { send } from '../aws.ts';
import { DeployRejected, ignoreNotFound, ResourceFailed } from '../errors.ts';
import { getKey, putKey, syncPlatformEntry } from './kvs.ts';

/**
 * AppSync Events: each stage with `realtime` gets a channel namespace in the
 * platform's one Event API (the foundation stack creates the API; the
 * emulator's is created by `ensureLocal`). Namespaces are named, not tagged
 * state, like everything else the engine owns.
 */

/**
 * How a namespace authorizes. Browsers never publish: only IAM can, the stage
 * role on its own namespace (`appsync:EventPublish`) and the control plane.
 * Public stages subscribe with the platform's API key; signed-in stages with
 * a token the platform's Lambda authorizer checks. Subscribing with IAM is
 * the control plane's, for the console's live view: no stage role may, and a
 * browser has no AWS credentials to sign with.
 */
export function namespaceAuthModes(subscribe: RealtimeSubscribe): {
  publishAuthModes: AuthMode[];
  subscribeAuthModes: AuthMode[];
} {
  return {
    publishAuthModes: [{ authType: 'AWS_IAM' }],
    subscribeAuthModes: [
      { authType: subscribe === 'public' ? 'API_KEY' : 'AWS_LAMBDA' },
      { authType: 'AWS_IAM' },
    ],
  };
}

const QUOTA_NAME = 'Event APIs - Channel namespaces per API';

/**
 * The Event API with this name (the platform's is `platformNames.realtimeApi`), if it exists.
 * `ListApis` lists only Event APIs, each as a summary without its `eventConfig` or `dns` (AWS, and
 * the emulator since 1.0.1111); `GetApi` has those.
 */
export const findEventApi = Effect.fn('findEventApi')(function* (name: string) {
  let nextToken: string | undefined;
  do {
    const res = yield* send('appsync', new ListApisCommand(nextToken ? { nextToken } : {}));
    const found: Api | undefined = (res.apis ?? []).find((a) => a.name === name);
    if (found) return found;
    nextToken = res.nextToken;
  } while (nextToken);
  return undefined;
});

export const getChannelNamespace = Effect.fn('getChannelNamespace')(function* (apiId: string, name: string) {
  const res = yield* ignoreNotFound(send('appsync', new GetChannelNamespaceCommand({ apiId, name })));
  return res?.channelNamespace satisfies ChannelNamespace | undefined;
});

/** Create the stage's namespace, or bring an existing one's auth modes in line. */
export const ensureChannelNamespace = Effect.fn('ensureChannelNamespace')(
  function* (spec: {
    apiId: string;
    name: string;
    subscribe: RealtimeSubscribe;
    tags: Record<string, string>;
  }) {
    const modes = namespaceAuthModes(spec.subscribe);
    const existing = yield* getChannelNamespace(spec.apiId, spec.name);
    if (existing) {
      if (
        !sameModes(existing.subscribeAuthModes, modes.subscribeAuthModes) ||
        !sameModes(existing.publishAuthModes, modes.publishAuthModes)
      ) {
        yield* send(
          'appsync',
          new UpdateChannelNamespaceCommand({ apiId: spec.apiId, name: spec.name, ...modes }),
        );
        yield* Effect.logInfo(`updated who may subscribe (${spec.subscribe})`);
      }
      return {
        name: spec.name,
        ...(existing.channelNamespaceArn ? { arn: existing.channelNamespaceArn } : {}),
      };
    }
    const res = yield* send(
      'appsync',
      new CreateChannelNamespaceCommand({ apiId: spec.apiId, name: spec.name, ...modes, tags: spec.tags }),
    ).pipe(
      Effect.catchIf(
        (e) => e.code === 'ServiceQuotaExceededException',
        (e) =>
          Effect.fail(
            new DeployRejected({
              message:
                `The platform's realtime API has no room for another channel namespace. Every stage with ` +
                `realtime (preview stages too) has one; destroy unused previews or raise the "${QUOTA_NAME}" ` +
                'quota (default 50, adjustable) in Service Quotas.',
              cause: e,
            }),
          ),
      ),
    );
    yield* Effect.logInfo('created channel namespace');
    const arn = res.channelNamespace?.channelNamespaceArn;
    return { name: spec.name, ...(arn ? { arn } : {}) };
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `channel-namespace ${spec.name}` }),
);

export const deleteChannelNamespace = Effect.fn('deleteChannelNamespace')(
  function* (apiId: string, name: string) {
    const res = yield* ignoreNotFound(send('appsync', new DeleteChannelNamespaceCommand({ apiId, name })));
    if (res === undefined) return false;
    yield* Effect.logInfo('deleted channel namespace');
    return true;
  },
  (effect, _apiId, name) => Effect.annotateLogs(effect, { resource: `channel-namespace ${name}` }),
);

function sameModes(a: AuthMode[] | undefined, b: AuthMode[]): boolean {
  const key = (m: AuthMode[] | undefined) =>
    (m ?? [])
      .map((x) => x.authType ?? '')
      .toSorted((p, q) => (p < q ? -1 : p > q ? 1 : 0))
      .join(',');
  return key(a) === key(b);
}

// ---------------------------------------------------------------- public API key

const DAY = 86_400;
/**
 * AppSync caps a key's life at 365 days from now (rounded down to the hour);
 * a day less keeps clear of that edge. The key is extended, never replaced,
 * so its value (what public browsers subscribe with) stays the same.
 */
const KEY_LIFETIME = 364 * DAY;
/** Extend once fewer days than this remain: about monthly with a daily caller. */
const KEY_RENEW_BELOW = 335 * DAY;

/**
 * The API's subscribe-only key for `public` stages, found by its description.
 * Created when missing (or expired); extended when it has under 335 days
 * left. The control plane calls this nightly and on every realtime deploy.
 * Returns the key (its id is the value browsers send).
 */
export const ensurePublicApiKey = Effect.fn('ensurePublicApiKey')(
  function* (apiId: string, now?: number) {
    const nowSeconds = now ?? Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const keys: ApiKey[] = [];
    let nextToken: string | undefined;
    do {
      const res = yield* send(
        'appsync',
        new ListApiKeysCommand({ apiId, ...(nextToken ? { nextToken } : {}) }),
      );
      keys.push(...(res.apiKeys ?? []));
      nextToken = res.nextToken;
    } while (nextToken);
    const live = keys
      .filter(
        (k) => k.description === platformNames.realtimePublicKey && k.id && (k.expires ?? 0) > nowSeconds,
      )
      .toSorted((a, b) => (b.expires ?? 0) - (a.expires ?? 0))[0];
    if (live?.id) {
      if ((live.expires ?? 0) - nowSeconds < KEY_RENEW_BELOW) {
        yield* send(
          'appsync',
          new UpdateApiKeyCommand({ apiId, id: live.id, expires: nowSeconds + KEY_LIFETIME }),
        );
        yield* Effect.logInfo('extended the public subscribe key');
      }
      return live.id;
    }
    const created = yield* send(
      'appsync',
      new CreateApiKeyCommand({
        apiId,
        description: platformNames.realtimePublicKey,
        expires: nowSeconds + KEY_LIFETIME,
      }),
    );
    const id = created.apiKey?.id;
    if (!id) return yield* new ResourceFailed({ message: 'AppSync created an API key without an id' });
    // A new value only reaches browsers through the route-store entry; public
    // stages' open connections keep working, new ones pick up the new key.
    yield* Effect.logWarning('created a new public subscribe key');
    return id;
  },
  (effect) => Effect.annotateLogs(effect, { resource: `api-key ${platformNames.realtimePublicKey}` }),
);

// ---------------------------------------------------------------- platform entry

/**
 * Make the platform's realtime usable: the public key exists and is far from
 * expiry, and the router's entry (`REALTIME_KVS_KEY`) names AppSync's domains
 * and that key. Written only when it changed, and the store read only when
 * the entry did or a week has passed (`syncPlatformEntry`), so the nightly
 * call costs nothing on the route store.
 * Returns the entry (what `plat dev`'s local router serves), or undefined on
 * a platform without realtime. Without a route store (the emulator) nothing
 * is written.
 */
export const ensureRealtimePlatform = Effect.fn('ensureRealtimePlatform')(function* (
  platform: PlatformRuntimeConfig,
) {
  const rt = platform.realtime;
  if (!rt) return undefined;
  const key = yield* ensurePublicApiKey(rt.apiId);
  const entry: RealtimeEdgeEntry = { v: 1, o: rt.realtimeDomain, h: rt.httpDomain, k: key };
  const kvsArn = platform.kvsArn;
  if (kvsArn) {
    const value = JSON.stringify(entry);
    // Every realtime deploy and the nightly job get here: the store is read only when the entry
    // changed (a new key) or for the weekly check.
    yield* syncPlatformEntry(
      { kvsArn, entry: 'realtime', content: value },
      Effect.gen(function* () {
        if ((yield* getKey(kvsArn, REALTIME_KVS_KEY)) === value) return;
        yield* putKey(kvsArn, REALTIME_KVS_KEY, value);
        yield* Effect.logInfo('updated the realtime route entry').pipe(
          Effect.annotateLogs({ resource: `route ${REALTIME_KVS_KEY}` }),
        );
      }),
    );
  }
  return entry;
});
