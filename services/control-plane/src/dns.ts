/**
 * Guard against creating an app whose hostname is already taken in the root
 * zone (a delegated subdomain or an explicit record beats the platform's `*`
 * wildcard, so such an app would never receive traffic).
 */
import { promises as dnsPromises } from 'node:dns';
import { type AppRecord, PROD_STAGE } from '@ericminassian/platform-core';
import { Context, Data, Effect, Layer, Option } from 'effect';
import { Settings } from './config.ts';

export interface Resolver {
  resolveNs(host: string): Promise<string[]>;
  resolveCname(host: string): Promise<string[]>;
  resolve4(host: string): Promise<string[]>;
}

const NO_RECORD = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

/** Whether a lookup failed because there is no such record, rather than for want of an answer. */
export const hasNoRecord = (e: unknown): boolean =>
  NO_RECORD.has((e as NodeJS.ErrnoException | undefined)?.code ?? '');

class LookupFailed extends Data.TaggedError('LookupFailed')<{ readonly cause: unknown }> {}

export class Dns extends Context.Service<
  Dns,
  {
    /**
     * Why `host` can't be used, or none when it's free (no records, or the
     * wildcard CNAME to the platform edge). Lookups that fail for other
     * reasons than "no record" count as free, so a DNS outage never blocks
     * app creation.
     */
    hostConflict(host: string, edgeHost: string): Effect.Effect<Option.Option<string>>;
    /**
     * Why the edge isn't the one answering a stage's `url` yet, for prod of an
     * adopted app: the root zone still answers its name elsewhere (the
     * delegation or record it had before it moved here). CloudFront would send
     * its requests to the old distribution anyway while that one names the
     * host. None for every other stage, and once the name points at the edge.
     */
    servedElsewhere(
      app: Pick<AppRecord, 'adopted'> | undefined,
      stage: string,
      url: string,
    ): Effect.Effect<Option.Option<string>>;
  }
>()('@ericminassian/platform-control-plane/Dns') {
  static readonly layerWith = (resolver: Resolver): Layer.Layer<Dns, never, Settings> =>
    Layer.effect(
      Dns,
      Effect.gen(function* () {
        const { platform } = yield* Settings;
        const hostConflict = Effect.fn('Dns.hostConflict')(
          function* (host: string, edgeHost: string) {
            const lookup = (resolve: (host: string) => Promise<string[]>) =>
              Effect.tryPromise({
                try: () => resolve(host),
                catch: (cause) => new LookupFailed({ cause }),
              }).pipe(
                Effect.catchIf(
                  (e) => hasNoRecord(e.cause),
                  () => Effect.succeed<string[]>([]),
                ),
              );
            const ns = yield* lookup((h) => resolver.resolveNs(h));
            if (ns.length) return Option.some(`${host} is delegated to other name servers`);
            const [cname] = yield* lookup((h) => resolver.resolveCname(h));
            if (cname !== undefined) {
              const target = cname.replace(/\.$/, '').toLowerCase();
              return target === edgeHost.toLowerCase()
                ? Option.none()
                : Option.some(`${host} already points at ${target}`);
            }
            const a = yield* lookup((h) => resolver.resolve4(h));
            if (a.length) return Option.some(`${host} already has an A record`);
            return Option.none<string>();
          },
          Effect.orElseSucceed(() => Option.none<string>()),
        );
        const servedElsewhere = Effect.fn('Dns.servedElsewhere')(function* (
          app: Pick<AppRecord, 'adopted'> | undefined,
          stage: string,
          url: string,
        ) {
          if (!app?.adopted || stage !== PROD_STAGE) return Option.none<string>();
          return yield* hostConflict(new URL(url).hostname, platform.edgeHost);
        });
        return Dns.of({ hostConflict, servedElsewhere });
      }),
    );

  static readonly layer: Layer.Layer<Dns, never, Settings> = Dns.layerWith(dnsPromises);
}
