/**
 * Email: transactional mail on Amazon SES.
 *
 * - The foundation verifies one domain, `mail.<zone>` (`emailDomain`), with
 *   DKIM, a custom MAIL FROM and DMARC. Every app sends from it.
 * - Each stage that declares `email` is an SES tenant with its own
 *   configuration set (both `names.emailTenant`). SES keeps the tenant's
 *   suppression list, reports its metrics and pauses it on its own when its
 *   bounces or complaints get bad, so one app can't spoil mail for the rest.
 * - The stage role may send only as its tenant and from its own address.
 * - The SDK counts recipients per UTC day against the stage's limit, in the
 *   platform's telemetry table (`telemetryKeys.email`).
 * - Under `plat dev` and `plat test` nothing is sent: the SDK posts each
 *   message to the CLI, which shows it at `EMAIL_INBOX_PATH`.
 *
 * Isomorphic: the SDK, the engine, the CLI and the control plane share it.
 */
import { PROD_STAGE } from './constants.ts';

/** `plat dev`'s local inbox on every app host (served by the local router, never deployed). */
export const EMAIL_INBOX_PATH = '/__platform/mail';
/** Environment variable with the URL the SDK posts captured mail to (`plat dev`, `plat test`). */
export const LOCAL_MAIL_URL_ENV = 'PLATFORM_LOCAL_MAIL_URL';

/** Recipients per UTC day when `email.dailyLimit` isn't set. */
export const EMAIL_DEFAULT_DAILY_LIMIT = 200;
/** Previews and local stages get at most this many recipients a day, whatever the app declares. */
export const EMAIL_NON_PROD_DAILY_LIMIT = 50;
/** SES accepts at most 50 recipients per message. */
export const EMAIL_MAX_RECIPIENTS = 50;
/** Usage rows outlive their day by this much, so the console can show yesterday. */
export const EMAIL_USAGE_TTL_SECONDS = 3 * 24 * 3600;
/**
 * Local part of the user pool's sender. `login` is a reserved app name, so no
 * app's address can ever be the same.
 */
export const EMAIL_LOGIN_LOCAL_PART = 'login';

/** A display name for `email.name`: no quotes, angle brackets, backslashes or line breaks. */
export const EMAIL_NAME_PATTERN = /^[^"<>\\\r\n]{1,64}$/;
export const EMAIL_NAME_MESSAGE =
  'must be 1-64 characters without quotes, angle brackets, backslashes or line breaks';

/** The domain every app sends from: `mail.<zone>` (`mail.platform.ericminassian.com`). */
export function emailDomain(zone: string): string {
  return `mail.${zone}`;
}

/** The custom MAIL FROM (bounce) domain under `domain`, for SPF alignment. */
export function emailMailFromDomain(domain: string): string {
  return `bounce.${domain}`;
}

/** Where bounces for the MAIL FROM domain go: SES, which reports them. */
export function emailFeedbackHost(region: string): string {
  return `feedback-smtp.${region}.amazonses.com`;
}

/** Lets SES send for the MAIL FROM domain. */
export const EMAIL_SPF_RECORD = 'v=spf1 include:amazonses.com ~all';
/**
 * Receivers quarantine mail that claims the domain without aligned DKIM or SPF. No `rua`: there is
 * no mailbox to receive aggregate reports.
 */
export const EMAIL_DMARC_RECORD = 'v=DMARC1; p=quarantine; adkim=r; aspf=r';

/** A stage's sender: `todo@<domain>` in prod, `todo--pr-12@<domain>` elsewhere. */
export function emailFromAddress(app: string, stage: string, domain: string): string {
  return stage === PROD_STAGE ? `${app}@${domain}` : `${app}--${stage}@${domain}`;
}

/** Recipients a stage may send to per UTC day: the declared limit, capped outside prod. */
export function emailDailyLimit(stage: string, declared: number): number {
  return stage === PROD_STAGE ? declared : Math.min(declared, EMAIL_NON_PROD_DAILY_LIMIT);
}

/** The UTC day a send counts against (`YYYY-MM-DD`): the usage row's sort key. */
export function emailUsageDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** `"Name" <address>`, or the bare address. */
export function formatMailbox(address: string, name?: string): string {
  return name ? `"${name}" <${address}>` : address;
}

// ---------------------------------------------------------------- recipients

/**
 * A pragmatic address check: one `@`, no whitespace, quotes, angle brackets,
 * commas or semicolons, a dotted domain, and SMTP's length limits. SES checks
 * the rest.
 */
const ADDRESS =
  /^[^\s@"<>(),;:\\[\]]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function isEmailAddress(value: string): boolean {
  return ADDRESS.test(value);
}

/** Domains that can never receive mail (RFC 2606 and RFC 6761). */
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
const RESERVED_TLDS = new Set(['test', 'example', 'invalid', 'localhost']);

/**
 * True for addresses at reserved domains (`alice@example.com`, `bob@app.test`).
 * Deployed stages log these instead of sending them: they always bounce, and
 * bounces from test data would count against the app's reputation.
 */
export function isReservedEmailDomain(address: string): boolean {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  return RESERVED_TLDS.has(tld) || domain === 'localhost';
}

// ---------------------------------------------------------------- the message

/** What `Email.send` takes. */
export interface EmailMessage {
  /** One address or up to 50. Each counts once against the daily limit. */
  readonly to: string | readonly string[];
  readonly subject: string;
  /** Plain-text body. */
  readonly text: string;
  /** HTML body, shown by clients that render HTML (they fall back to `text`). */
  readonly html?: string;
  /** Where replies go; the sending address takes no mail. */
  readonly replyTo?: string | readonly string[];
  /** What kind of message it is (`digest`), which the console lists messages by. At most 64 characters. */
  readonly tag?: string;
}

/** Why a message wasn't sent. */
export type EmailNotSentReason =
  /** The stage's recipients for today would pass `email.dailyLimit`. */
  | 'daily-limit'
  /** SES paused the app's sending (its reputation policy, the owner, or AWS). */
  | 'paused'
  /** The message is invalid, or SES refused it. */
  | 'rejected';

const asList = (v: string | readonly string[] | undefined): string[] =>
  v === undefined ? [] : typeof v === 'string' ? [v] : [...v];

/** The message's recipients and reply-to addresses, normalized, or why it can't be sent. */
export function checkEmailMessage(
  m: EmailMessage,
): { ok: true; to: string[]; replyTo: string[] } | { ok: false; message: string } {
  const to = asList(m.to).map((a) => a.trim());
  const replyTo = asList(m.replyTo).map((a) => a.trim());
  if (to.length === 0) return { ok: false, message: 'email.send needs at least one recipient in `to`' };
  if (to.length > EMAIL_MAX_RECIPIENTS)
    return {
      ok: false,
      message: `email.send takes at most ${EMAIL_MAX_RECIPIENTS} recipients (got ${to.length}); send several messages`,
    };
  const bad = [...to, ...replyTo].find((a) => !isEmailAddress(a));
  if (bad !== undefined) return { ok: false, message: `email.send: "${bad}" is not an email address` };
  if (!m.subject.trim()) return { ok: false, message: 'email.send needs a subject' };
  if (/[\r\n]/.test(m.subject)) return { ok: false, message: 'email.send: the subject must be one line' };
  if (!m.text && !m.html) return { ok: false, message: 'email.send needs a `text` body' };
  if (m.tag !== undefined && !EMAIL_TAG_PATTERN.test(m.tag))
    return { ok: false, message: 'email.send: `tag` must be one line of 1-64 characters' };
  return { ok: true, to, replyTo };
}

// ---------------------------------------------------------------- message tags

/** `EmailMessage.tag`. */
const EMAIL_TAG_PATTERN = /^[^\r\n]{1,64}$/u;

/**
 * What the SDK says about a message in its SES message tags, which come back on every event SES
 * publishes about it: how the platform knows what sent it, and as what.
 */
export interface EmailTags {
  readonly app: string;
  readonly stage: string;
  readonly tag?: string;
  /** What sent it: a map node's id (`uses.ts`). */
  readonly by?: string;
  readonly trace?: string;
  /** Its subject and bodies, in bytes. */
  readonly bytes?: number;
  /** The SDK keeps its body (`email.keepBodies`). */
  readonly kept?: boolean;
}

/** Each tag's name at SES. `trace` is the name SDKs before 0.15.0 used, which set no other. */
const EMAIL_TAG_NAMES = {
  app: 'plat-app',
  stage: 'plat-stage',
  tag: 'plat-tag',
  by: 'plat-by',
  trace: 'trace',
  bytes: 'plat-bytes',
  kept: 'plat-kept',
} as const satisfies Record<keyof EmailTags, string>;

/** SES's limit on a tag's value. */
const EMAIL_TAG_VALUE_MAX = 256;

/**
 * A tag's value holds only ASCII letters, digits, `_` and `-`, so every other byte of its UTF-8, and
 * `_` itself, is written `_` and two hex digits. A value too long for SES loses its end, by whole
 * characters.
 */
function encodeTagValue(value: string): string {
  const encoder = new TextEncoder();
  let encoded = '';
  for (const character of value) {
    let next = '';
    for (const byte of encoder.encode(character)) {
      const c = String.fromCharCode(byte);
      next += /[A-Za-z0-9-]/.test(c) ? c : `_${byte.toString(16).padStart(2, '0').toUpperCase()}`;
    }
    if (encoded.length + next.length > EMAIL_TAG_VALUE_MAX) break;
    encoded += next;
  }
  return encoded;
}

function decodeTagValue(value: string): string {
  // Encoded values have no `%`: only hex digits follow a `_`.
  try {
    return decodeURIComponent(value.replace(/_([0-9A-F]{2})/g, '%$1'));
  } catch {
    return value;
  }
}

/** `tags` as SES takes them (`SendEmail`'s `EmailTags`); an empty one is left out, as SES refuses it. */
export function encodeEmailTags(tags: EmailTags): Array<{ Name: string; Value: string }> {
  return (Object.keys(EMAIL_TAG_NAMES) as Array<keyof EmailTags>).flatMap((key) => {
    const Value = encodeTagValue(key === 'kept' ? (tags.kept ? '1' : '') : String(tags[key] ?? ''));
    return Value ? [{ Name: EMAIL_TAG_NAMES[key], Value }] : [];
  });
}

/**
 * What a message's tags say as an SES event has them (`mail.tags`: each name's values). Only what the
 * app's SDK said: whose message it is, the event's own `ses:configuration-set` tag says, which no
 * app can set. SDKs before 0.15.0 tagged a message with its trace alone.
 */
export function decodeEmailTags(tags: Readonly<Record<string, readonly string[]>>): Partial<EmailTags> {
  const value = (key: keyof EmailTags) => {
    const raw = tags[EMAIL_TAG_NAMES[key]]?.[0];
    return raw ? decodeTagValue(raw) : undefined;
  };
  const [app, stage, tag, by, trace] = [
    value('app'),
    value('stage'),
    value('tag'),
    value('by'),
    value('trace'),
  ];
  const bytes = Number(value('bytes'));
  return {
    ...(app ? { app } : {}),
    ...(stage ? { stage } : {}),
    ...(tag ? { tag } : {}),
    ...(by ? { by } : {}),
    ...(trace ? { trace } : {}),
    ...(Number.isSafeInteger(bytes) && bytes > 0 ? { bytes } : {}),
    ...(value('kept') === '1' ? { kept: true } : {}),
  };
}

/** What the SDK keeps of a message at `names.emailBodyKey` when `email.keepBodies` is on. */
export interface KeptEmailBody {
  readonly text?: string;
  readonly html?: string;
}

/**
 * The control plane worker's invoke job for each event SES publishes about a stage's messages (sent,
 * delivered, bounced, …), handed over by an EventBridge rule in the foundation stack: its payload is
 * the event's `detail`.
 */
export const EMAIL_EVENT_JOB = 'email-event';

// ---------------------------------------------------------------- plat dev / plat test

/** One message as the CLI's local inbox keeps it (what the SDK posts to `LOCAL_MAIL_URL_ENV`). */
export interface CapturedEmail {
  /** Message id, as `Email.send` returned it. */
  id: string;
  /** ISO time it was captured. */
  at: string;
  app: string;
  stage: string;
  /** `"Name" <address>`. */
  from: string;
  to: readonly string[];
  replyTo: readonly string[];
  subject: string;
  text: string;
  html?: string;
  tag?: string;
}
