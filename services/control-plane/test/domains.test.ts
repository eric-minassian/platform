import type { PeerCertificate } from 'node:tls';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { certificateName, Domains, type Host, type Probe, toCertificate } from '../src/domains.ts';
import { settingsLayer } from './support.ts';

const EDGE = 'edge.platform.example.com';
const certificate = {
  subject: 'go.example.org',
  expiresAt: '2027-02-01T00:00:00.000Z',
};

/**
 * What a host answers: its records, its certificate (or why there's none), and whether a stage is live there.
 */
interface Answers {
  readonly cname?: string[];
  readonly addresses?: string[];
  readonly dns?: Error;
  readonly tls?: Awaited<ReturnType<Probe['handshake']>> | Error;
  readonly serves?: boolean;
}

const checking = (
  hosts: ReadonlyArray<Partial<Host> & { readonly host: string }>,
  answers: Record<string, Answers>,
) =>
  Domains.use((d) => d.check(hosts.map((h) => ({ stage: 'prod', own: false, ...h })))).pipe(
    Effect.provide(
      Domains.layerWith({
        resolve: async (host) => {
          const { cname = [], addresses = [], dns } = answers[host] ?? {};
          if (dns) throw dns;
          return { cname, addresses };
        },
        handshake: async (host) => {
          const tls = answers[host]?.tls ?? { certificate };
          if (tls instanceof Error) throw tls;
          return tls;
        },
      }).pipe(
        Layer.provide([
          settingsLayer(),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (async (input) => {
                const { host, pathname } = new URL(new Request(input).url);
                assert.strictEqual(pathname, '/__platform/health');
                // Anyone can answer 200: only the platform's own answer says a revision.
                return answers[host]?.serves
                  ? Response.json({ revision: 'd1' })
                  : new Response('<h1>Parked</h1>');
              }) as typeof fetch),
            ),
          ),
        ]),
      ),
    ),
  );

describe('domains', () => {
  it.effect('works when the name points at the edge and its certificate is good', () =>
    Effect.gen(function* () {
      const [domain] = yield* checking([{ host: 'go.example.org' }], {
        'go.example.org': { cname: [EDGE], addresses: ['192.0.2.1'], serves: true },
      });
      assert.deepStrictEqual(domain, {
        host: 'go.example.org',
        stage: 'prod',
        own: false,
        certificate,
        records: [{ type: 'CNAME', name: 'go.example.org', value: EDGE, ok: true }],
        reachable: true,
      });
    }),
  );

  it.effect('works for a domain’s own name, whose alias DNS answers as addresses', () =>
    Effect.gen(function* () {
      const [domain, elsewhere] = yield* checking([{ host: 'example.org' }, { host: 'example.net' }], {
        'example.org': { addresses: ['192.0.2.1'], serves: true },
        'example.net': { addresses: ['198.51.100.7'] },
      });
      assert.deepStrictEqual(
        [domain?.reachable, domain?.records],
        [true, [{ type: 'A', name: 'example.org', value: EDGE, ok: true }]],
      );
      assert.deepStrictEqual(elsewhere?.records, [
        { type: 'A', name: 'example.net', value: EDGE, found: ['198.51.100.7'], ok: false },
      ]);
      assert.include(elsewhere?.problem, 'not from the platform’s edge');
    }),
  );

  it.effect('says what’s wrong: no record, another target, a bad certificate, no answer', () =>
    Effect.gen(function* () {
      const statuses = yield* checking(
        ['none', 'elsewhere', 'untrusted', 'silent', 'lost'].map((n) => ({ host: `${n}.example.org` })),
        {
          'none.example.org': { tls: new Error('getaddrinfo ENOTFOUND') },
          'elsewhere.example.org': { cname: ['parked.example.net'], addresses: ['198.51.100.7'] },
          'untrusted.example.org': {
            cname: [EDGE],
            addresses: ['192.0.2.1'],
            tls: { certificate, refused: 'CERT_HAS_EXPIRED' },
          },
          'silent.example.org': { cname: [EDGE], addresses: ['192.0.2.1'], tls: new Error('ECONNREFUSED') },
          'lost.example.org': { dns: new Error('SERVFAIL'), tls: new Error('SERVFAIL') },
        },
      );
      const by = new Map(statuses.map((s) => [s.host.split('.')[0], s]));
      assert.deepStrictEqual(
        statuses.map((s) => s.reachable),
        [false, false, false, false, false],
      );
      assert.strictEqual(by.get('none')?.problem, 'none.example.org has no DNS record');
      assert.deepStrictEqual(by.get('none')?.records[0], {
        type: 'CNAME',
        name: 'none.example.org',
        value: EDGE,
        found: [],
        ok: false,
      });
      assert.deepStrictEqual(by.get('elsewhere')?.records[0]?.found, ['parked.example.net']);
      assert.include(by.get('untrusted')?.problem, 'CERT_HAS_EXPIRED');
      // The certificate is shown all the same: when it expired is what one wants to know.
      assert.deepStrictEqual(by.get('untrusted')?.certificate, certificate);
      assert.include(by.get('silent')?.problem, 'didn’t complete a TLS handshake: ECONNREFUSED');
      assert.include(by.get('lost')?.problem, 'DNS didn’t answer');
    }),
  );

  it.effect('has no record to set for a stage’s own name, unless the root zone answers it elsewhere', () =>
    Effect.gen(function* () {
      const servedElsewhere = 'shop.example.com is delegated to other name servers';
      const [own, taken] = yield* checking(
        [
          { host: 'shop-pr-1.example.com', stage: 'pr-1', own: true },
          { host: 'shop.example.com', own: true, servedElsewhere },
        ],
        // Up or not, the wildcard answers it: an app that's down has nothing wrong with its name.
        { 'shop-pr-1.example.com': { addresses: ['192.0.2.1'] }, 'shop.example.com': {} },
      );
      assert.deepStrictEqual([own?.reachable, own?.records, own?.problem], [true, [], undefined]);
      assert.deepStrictEqual([taken?.reachable, taken?.problem], [false, servedElsewhere]);
    }),
  );
});

describe('a certificate', () => {
  const peer = (over: Record<string, unknown> = {}) =>
    ({
      subject: { CN: 'example.org' },
      subjectaltname: 'DNS:example.org, DNS:*.example.org',
      valid_to: 'Feb  1 00:00:00 2027 GMT',
      nistCurve: 'P-256',
      ...over,
    }) as unknown as PeerCertificate;

  it('is named by what covers the host', () => {
    assert.strictEqual(certificateName(peer(), 'example.org'), 'example.org');
    assert.strictEqual(certificateName(peer(), 'go.example.org'), '*.example.org');
    assert.strictEqual(certificateName(peer(), 'example.net'), 'example.org');
    assert.strictEqual(certificateName(peer({ subjectaltname: undefined }), 'example.net'), 'example.org');
  });

  it('says what it covers, until when, and its key', () => {
    assert.deepStrictEqual(toCertificate(peer(), 'go.example.org'), {
      subject: '*.example.org',
      expiresAt: '2027-02-01T00:00:00.000Z',
      key: 'ECDSA P-256',
    });
    assert.strictEqual(toCertificate(peer({ nistCurve: undefined, bits: 2048 }), 'x').key, 'RSA 2048');
  });
});
