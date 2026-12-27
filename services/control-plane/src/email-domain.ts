/**
 * The domain every app sends from (`mail.<zone>`), checked as a receiver would: the records SES
 * and the foundation put in the platform's zone, against what DNS answers for them now. Only SES
 * knows the names of its DKIM records, and whether it found them.
 */
import { promises as dnsPromises } from 'node:dns';
import {
  EMAIL_DMARC_RECORD,
  EMAIL_SPF_RECORD,
  type EmailDnsRecord,
  type EmailDomainResponse,
  emailFeedbackHost,
  emailMailFromDomain,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option } from 'effect';
import { Aws } from './aws/clients.ts';
import { Settings } from './config.ts';
import { hasNoRecord } from './dns.ts';

/** Each lookup gets this long; they all run at once. */
const TIMEOUT_MS = 4_000;

/** A name's records of one type, as text: an MX's is `10 host`, a TXT's its parts joined. */
export type LookUp = (type: EmailDnsRecord['type'], name: string) => Promise<string[]>;

const bare = (host: string) => host.replace(/\.$/, '').toLowerCase();

const READ: Readonly<Record<EmailDnsRecord['type'], (name: string) => Promise<string[]>>> = {
  CNAME: async (name) => (await dnsPromises.resolveCname(name)).map(bare),
  MX: async (name) => (await dnsPromises.resolveMx(name)).map((mx) => `${mx.priority} ${bare(mx.exchange)}`),
  TXT: async (name) => (await dnsPromises.resolveTxt(name)).map((parts) => parts.join('')),
};

const lookUpNow: LookUp = async (type, name) => {
  try {
    return await READ[type](name);
  } catch (e) {
    if (hasNoRecord(e)) return [];
    throw e;
  }
};

type Expected = Pick<EmailDnsRecord, 'type' | 'purpose' | 'name' | 'value'>;

/** The records `domain` has to have, with the tokens SES signs its DKIM names by (pure). */
export const emailRecords = (
  domain: string,
  region: string,
  dkim: ReadonlyArray<string>,
): ReadonlyArray<Expected> => {
  const mailFrom = emailMailFromDomain(domain);
  return [
    ...dkim.map((token): Expected => ({
      type: 'CNAME',
      purpose: 'dkim',
      name: `${token}._domainkey.${domain}`,
      value: `${token}.dkim.amazonses.com`,
    })),
    { type: 'TXT', purpose: 'spf', name: mailFrom, value: EMAIL_SPF_RECORD },
    { type: 'MX', purpose: 'mx', name: mailFrom, value: `10 ${emailFeedbackHost(region)}` },
    { type: 'TXT', purpose: 'dmarc', name: `_dmarc.${domain}`, value: EMAIL_DMARC_RECORD },
  ];
};

/** What DNS answered against what it should (pure). Other TXT records of a name are no matter. */
export const checkRecord = (expected: Expected, answers: ReadonlyArray<string>): EmailDnsRecord => {
  const ok = answers.includes(expected.value);
  const version = expected.type === 'TXT' ? expected.value.split(/[ ;]/)[0]! : undefined;
  const found = version === undefined ? answers : answers.filter((a) => a.startsWith(version));
  return { ...expected, ok, ...(ok ? {} : { found }) };
};

export class EmailDomain extends Context.Service<
  EmailDomain,
  {
    /**
     * Checks it now; none on a platform that predates email. A name DNS doesn't answer for has no records.
     */
    readonly check: Effect.Effect<Option.Option<EmailDomainResponse>>;
  }
>()('@ericminassian/platform-control-plane/EmailDomain') {
  static readonly layerWith = (lookUp: LookUp): Layer.Layer<EmailDomain, never, Aws | Settings> =>
    Layer.effect(
      EmailDomain,
      Effect.gen(function* () {
        const aws = yield* Aws;
        const settings = yield* Settings;
        const check = Effect.gen(function* () {
          const { email, region } = yield* settings.runtime;
          if (!email) return Option.none<EmailDomainResponse>();
          const { domain } = email;
          const identity = yield* aws.sesv2.send(
            (m) => new m.GetEmailIdentityCommand({ EmailIdentity: domain }),
          );
          const records = yield* Effect.forEach(
            emailRecords(domain, region, identity.DkimAttributes?.Tokens ?? []),
            (expected) =>
              Effect.tryPromise(() => lookUp(expected.type, expected.name)).pipe(
                Effect.timeout(TIMEOUT_MS),
                Effect.orElseSucceed(() => []),
                Effect.map((answers) => checkRecord(expected, answers)),
              ),
            { concurrency: 'unbounded' },
          );
          return Option.some<EmailDomainResponse>({
            domain,
            verified: identity.VerifiedForSendingStatus ?? false,
            records,
            checkedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
          });
        }).pipe(Effect.orDie, Effect.withSpan('EmailDomain.check'));
        return EmailDomain.of({ check });
      }),
    );

  static readonly layer: Layer.Layer<EmailDomain, never, Aws | Settings> = EmailDomain.layerWith(lookUpNow);
}
