/** The sending domain's DNS records, in words: what each is for, and how it stands. */
import type { EmailDnsRecord } from '@ericminassian/platform-core';
import { fmtPct } from '#domain/format';

export const RECORD_WHY: Readonly<Record<EmailDnsRecord['purpose'], string>> = {
  dkim: 'Signs outgoing mail (DKIM)',
  spf: 'Lets SES send for the domain (SPF)',
  mx: 'Receives bounces and complaints',
  dmarc: 'Sets what happens to failures (DMARC)',
};

export interface RecordState {
  readonly tone: 'ok' | 'warn' | 'bad';
  readonly word: string;
  /** What that means, where the word doesn't say it. */
  readonly help?: string;
}

export const recordState = (record: Pick<EmailDnsRecord, 'purpose' | 'found' | 'ok'>): RecordState => {
  if (record.ok) return { tone: 'ok', word: 'Found' };
  const [found] = record.found ?? [];
  if (found === undefined) return { tone: record.purpose === 'dmarc' ? 'warn' : 'bad', word: 'Missing' };
  const policy = /\bp\s*=\s*(\w+)/i.exec(found)?.[1]?.toLowerCase();
  if (record.purpose === 'dmarc' && policy !== undefined)
    return {
      tone: 'warn',
      word: `Policy ${policy}`,
      ...(policy === 'none'
        ? {
            help: 'Receivers report mail that fails the checks and deliver it anyway. Move to p=quarantine once the reports are clean.',
          }
        : {}),
    };
  return { tone: 'warn', word: 'Different' };
};

/** A record's name as a zone lists it, and the domain it's under: "_dmarc" + ".mail.example.com". */
export const nameParts = (name: string, domain: string): readonly [own: string, under: string] =>
  name.endsWith(`.${domain}`) ? [name.slice(0, -domain.length - 1), `.${domain}`] : [name, ''];

/** SES reviews an account above the lower rate and may pause it above the higher one. */
export const RATES = {
  bounce: { review: 0.05, pause: 0.1 },
  complaint: { review: 0.001, pause: 0.005 },
} as const;

export const rateTone = (rate: number | null, of: keyof typeof RATES): 'bad' | 'warn' | undefined =>
  rate === null ? undefined : rate >= RATES[of].pause ? 'bad' : rate >= RATES[of].review ? 'warn' : undefined;

/** Where SES acts on a rate: the next line it draws, or the one it's past. */
export const rateNote = (rate: number | null, of: keyof typeof RATES): string => {
  const { review, pause } = RATES[of];
  const at = (line: number) => fmtPct(line, Number.isInteger(line * 100) ? 0 : 1);
  if (rate !== null && rate >= pause) return `over the ${at(pause)} SES may pause sending at`;
  return rate !== null && rate >= review
    ? `over the ${at(review)} SES reviews at`
    : `SES reviews at ${at(review)}`;
};
