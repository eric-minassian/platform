/**
 * The hosts that serve an app, checked as a visitor would find them: what DNS answers, the
 * certificate a TLS handshake gets, and whether the platform's edge is what answers there.
 */
import { promises as dnsPromises } from 'node:dns';
import { connect, type PeerCertificate } from 'node:tls';
import { type DnsRecordCheck, type DomainStatus, HEALTH_PATH } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Settings } from './config.ts';
import { hasNoRecord } from './dns.ts';

/** Each lookup, handshake and request gets this long; a host that answers none of them takes three. */
const TIMEOUT_MS = 4_000;
/** Hosts checked at once: an app's previews and prod's own names. */
const CONCURRENCY = 6;

/** What a handshake with a host got: its certificate, and whether browsers would take it for the host. */
export interface Handshake {
  readonly certificate: NonNullable<DomainStatus['certificate']>;
  /** Why a browser would refuse it. */
  readonly refused?: string | undefined;
}

export interface Probe {
  /** A host's CNAME, and its addresses; each empty when it has none. */
  resolve(host: string): Promise<{ readonly cname: string[]; readonly addresses: string[] }>;
  handshake(host: string): Promise<Handshake>;
}

/** The name on a certificate that covers `host`: itself, or a wildcard; else the first it has (pure). */
export function certificateName(
  certificate: Pick<PeerCertificate, 'subject' | 'subjectaltname'>,
  host: string,
) {
  const sans = (certificate.subjectaltname ?? '')
    .split(', ')
    .flatMap((san) => (san.startsWith('DNS:') ? [san.slice(4).toLowerCase()] : []));
  const wildcard = `*.${host.slice(host.indexOf('.') + 1)}`;
  const cn = certificate.subject?.CN;
  return sans.find((n) => n === host) ?? sans.find((n) => n === wildcard) ?? sans[0] ?? String(cn ?? '');
}

/** A certificate as the API shows it (pure). */
export function toCertificate(c: PeerCertificate, host: string): Handshake['certificate'] {
  const { nistCurve, asn1Curve, bits } = c as PeerCertificate & {
    nistCurve?: string;
    asn1Curve?: string;
    bits?: number;
  };
  const curve = nistCurve ?? asn1Curve;
  return {
    subject: certificateName(c, host),
    expiresAt: new Date(c.valid_to).toISOString(),
    ...(curve ? { key: `ECDSA ${curve}` } : bits ? { key: `RSA ${bits}` } : {}),
  };
}

const none = (e: unknown): string[] => {
  if (hasNoRecord(e)) return [];
  throw e;
};

const systemProbe: Probe = {
  resolve: async (host) => {
    const [cname, addresses] = await Promise.all([
      dnsPromises.resolveCname(host).catch(none),
      dnsPromises.resolve4(host).catch(none),
    ]);
    return { cname: cname.map((c) => c.replace(/\.$/, '').toLowerCase()), addresses };
  },
  handshake: (host) =>
    new Promise((resolve, reject) => {
      // A certificate a browser refuses is still worth showing: the check is made after.
      const socket = connect({ host, port: 443, servername: host, rejectUnauthorized: false }, () => {
        const peer = socket.getPeerCertificate();
        const refused = socket.authorized ? undefined : String(socket.authorizationError);
        socket.destroy();
        if (peer.valid_to) resolve({ certificate: toCertificate(peer, host), refused });
        else reject(new Error('it showed no certificate'));
      });
      socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('it took too long to answer')));
      socket.on('error', reject);
    }),
};

const Health = Schema.Struct({ revision: Schema.String });

export interface Host {
  readonly host: string;
  readonly stage: string;
  readonly own: boolean;
  /** Known already: the root zone answers this name elsewhere. */
  readonly servedElsewhere?: string | undefined;
}

export class Domains extends Context.Service<
  Domains,
  {
    /** Checks each host now. Never fails: what a host doesn't answer is what it reports. */
    check(hosts: ReadonlyArray<Host>): Effect.Effect<ReadonlyArray<DomainStatus>>;
  }
>()('@ericminassian/platform-control-plane/Domains') {
  static readonly layerWith = (probe: Probe): Layer.Layer<Domains, never, Settings | HttpClient.HttpClient> =>
    Layer.effect(
      Domains,
      Effect.gen(function* () {
        const { platform } = yield* Settings;
        const http = yield* HttpClient.HttpClient;
        const edge = platform.edgeHost.toLowerCase();

        const attempt = <A>(run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (e) => (e instanceof Error ? e.message : String(e)) }).pipe(
            Effect.timeoutOrElse({
              duration: TIMEOUT_MS,
              orElse: () => Effect.fail('it took too long to answer'),
            }),
            Effect.result,
          );

        /** Whether a deployment answers there: only one the edge routes to says which it is. */
        const answers = (host: string) =>
          http.get(`https://${host}${HEALTH_PATH}`).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
            Effect.timeout(TIMEOUT_MS),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

        const checkOne = Effect.fnUntraced(function* (h: Host) {
          const [dns, tls, serves] = yield* Effect.all(
            [attempt(() => probe.resolve(h.host)), attempt(() => probe.handshake(h.host)), answers(h.host)],
            { concurrency: 'unbounded' },
          );
          const { cname, addresses } =
            dns._tag === 'Success' ? dns.success : { cname: [] as string[], addresses: [] as string[] };
          const handshake = tls._tag === 'Success' ? tls.success : undefined;
          // The platform's wildcard answers a stage's own name, unless the root zone does.
          const pointed = h.own ? h.servedElsewhere === undefined : cname[0] === edge;
          // An app that's down answers nothing at all; its name still points where it should.
          const reachable = handshake !== undefined && !handshake.refused && (serves || pointed);
          const record = (): DnsRecordCheck => {
            if (cname.length || addresses.length === 0)
              return {
                type: 'CNAME',
                name: h.host,
                value: edge,
                ...(pointed ? {} : { found: cname }),
                ok: pointed,
              };
            // A domain's own name can't be a CNAME: it's an alias, which DNS answers as addresses.
            return {
              type: 'A',
              name: h.host,
              value: edge,
              ...(serves ? {} : { found: addresses }),
              ok: serves,
            };
          };
          const problem = reachable
            ? undefined
            : (h.servedElsewhere ??
              (dns._tag === 'Failure'
                ? `DNS didn’t answer for ${h.host}: ${dns.failure}`
                : cname.length + addresses.length === 0
                  ? `${h.host} has no DNS record`
                  : tls._tag === 'Failure'
                    ? `${h.host} didn’t complete a TLS handshake: ${tls.failure}`
                    : handshake?.refused
                      ? `Browsers refuse the certificate ${h.host} answers with: ${handshake.refused}`
                      : `${h.host} answers, but not from the platform’s edge, or nothing is live there`));
          return {
            host: h.host,
            stage: h.stage,
            own: h.own,
            certificate: handshake?.certificate ?? null,
            // The platform's wildcard record answers every name under its domain.
            records: h.host.endsWith(`.${platform.domain}`) ? [] : [record()],
            reachable,
            ...(problem ? { problem } : {}),
          } satisfies DomainStatus;
        });

        const check = Effect.fn('Domains.check')((hosts: ReadonlyArray<Host>) =>
          Effect.forEach(hosts, checkOne, { concurrency: CONCURRENCY }),
        );
        return Domains.of({ check });
      }),
    );

  static readonly layer: Layer.Layer<Domains, never, Settings | HttpClient.HttpClient> =
    Domains.layerWith(systemProbe);
}
