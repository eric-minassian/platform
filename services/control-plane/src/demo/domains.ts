/**
 * The hosts of the demo's apps as the real checks find them: every host answers from the edge but
 * `go.example.org`, whose DNS record still names the service it was on before. And the domain its
 * mail is sent from, whose DMARC record still only reports, from before the platform set it.
 */
import { emailDomain } from '@ericminassian/platform-core';
import { Clock, Effect, Layer, Option } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { Settings } from '../config.ts';
import { Domains, type Probe } from '../domains.ts';
import { checkRecord, EmailDomain, emailRecords } from '../email-domain.ts';
import { T0 } from './data.ts';
import { DEMO_PLATFORM } from './orgs.ts';

const DAY = 86_400_000;

/** The host that isn't pointed at the platform yet. */
const ELSEWHERE = 'go.example.org';

const probe: Probe = {
  resolve: (host) =>
    Promise.resolve({
      cname: [host === ELSEWHERE ? 'links.example.net' : DEMO_PLATFORM.edgeHost],
      addresses: ['192.0.2.10'],
    }),
  handshake: (host) =>
    Promise.resolve({
      certificate:
        host === ELSEWHERE
          ? {
              subject: host,
              expiresAt: new Date(T0 + 19 * DAY).toISOString(),
              key: 'RSA 2048',
            }
          : {
              subject: `*.${DEMO_PLATFORM.domain}`,
              expiresAt: new Date(T0 + 211 * DAY).toISOString(),
              key: 'ECDSA P-384',
            },
    }),
};

/** Answers a stage's health check on every host but that one, whose service has no such page. */
const edge = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(
        request,
        url.hostname === ELSEWHERE
          ? new Response('not found', { status: 404 })
          : Response.json({ ok: true, revision: 'demo' }),
      ),
    ),
  ),
);

export const DemoDomains: Layer.Layer<Domains, never, Settings> = Domains.layerWith(probe).pipe(
  Layer.provide(edge),
);

const DKIM = ['k4xq2vbn7wzj3hct', 'p8bnr5kdmy6qsf2g', 'w3fz7jhtc9xvln4e'];

export const DemoEmailDomain: Layer.Layer<EmailDomain> = Layer.succeed(
  EmailDomain,
  EmailDomain.of({
    check: Effect.map(Clock.currentTimeMillis, (now) => {
      const domain = emailDomain(DEMO_PLATFORM.zone);
      return Option.some({
        domain,
        verified: true,
        records: emailRecords(domain, DEMO_PLATFORM.region, DKIM).map((record) =>
          checkRecord(record, [record.purpose === 'dmarc' ? 'v=DMARC1; p=none' : record.value]),
        ),
        checkedAt: new Date(now).toISOString(),
      });
    }),
  }),
);
