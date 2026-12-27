import { randomUUID } from 'node:crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  APP_CONFIG_FILE,
  type CapturedEmail,
  checkEmailMessage,
  EMAIL_NON_PROD_DAILY_LIMIT,
  EMAIL_USAGE_TTL_SECONDS,
  type EmailBindings,
  type EmailMessage,
  emailUsageDay,
  encodeEmailTags,
  formatMailbox,
  isReservedEmailDomain,
  type KeptEmailBody,
  LOCAL_MAIL_URL_ENV,
  names,
  PROD_STAGE,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Clock, DateTime, Effect, Schema } from 'effect';
import { Bindings, PlatformEnv } from './bindings.ts';
import { AwsClients, aws, catchAws, AwsError, orDieAws } from './clients.ts';
import { nodeOf, RequestContext } from './context.ts';
import { sdkSpan, uninstrumentedFetch } from './tracer.ts';

/**
 * Why `Email.send` didn't send:
 * - `daily-limit`: the stage's recipients today would pass `email.dailyLimit`.
 * - `paused`: SES paused the stage's sending (its bounce or complaint rate,
 *   the owner in the console, or AWS). It stays paused until resumed.
 * - `rejected`: the message is invalid, or SES refused it.
 *
 * In a queue handler, letting it fail the job retries the message and then
 * dead-letters it.
 */
export class EmailNotSent extends Schema.TaggedError<EmailNotSent, { readonly brand: unique symbol }>()(
  'EmailNotSent',
  { reason: Schema.Literals(['daily-limit', 'paused', 'rejected']), message: Schema.String },
) {}

/**
 * Transactional email on SES (see core `email.ts`). Deployed stages count
 * recipients against the daily limit, then send through the stage's SES
 * tenant. Under `plat dev` / `plat test` (`mode: 'local'`) the count runs the
 * same way in the emulator and the message goes to the CLI's inbox instead.
 */

/** Messages shared with the in-memory `Email`, so tests see what the deployed app reports. */
export const emailRefusals = {
  dailyLimit: (limit: number, recipients: number): string =>
    `email.send: ${recipients === 1 ? '1 more recipient' : `${recipients} more recipients`} would pass this stage's daily limit of ${limit}. Raise email.dailyLimit in ${APP_CONFIG_FILE} (previews and local stages get at most ${EMAIL_NON_PROD_DAILY_LIMIT}); the count starts over at 00:00 UTC.`,
  paused: (tenant: string, stage: string): string => {
    const flag = stage === PROD_STAGE ? '' : ` --stage ${stage}`;
    return `email.send: sending is paused for ${tenant}. \`plat email${flag}\` (or the app's Email page in the console) shows why; \`plat email resume${flag}\` resumes it.`;
  },
};

interface Normalized {
  to: string[];
  replyTo: string[];
  subject: string;
  text: string;
  html?: string;
  tag?: string;
}

export const makeEmail = Effect.gen(function* () {
  const b = yield* Bindings;
  const env = yield* PlatformEnv;
  const clients = yield* AwsClients;

  const emailBindings = (): Effect.Effect<EmailBindings> =>
    b.email
      ? Effect.succeed(b.email)
      : Effect.die(
          new Error(
            `Email is not enabled for this app. Add \`email\` to ${APP_CONFIG_FILE} (\`email: true\`, or \`email: { name: 'My App' }\` for a display name).`,
          ),
        );

  const captured = Effect.fnUntraced(function* (e: EmailBindings, m: Normalized) {
    const mail: CapturedEmail = {
      id: randomUUID(),
      at: DateTime.formatIso(yield* DateTime.now),
      app: b.app,
      stage: b.stage,
      from: formatMailbox(e.from, e.name),
      ...m,
    };
    return mail;
  });

  /** Counts `k` recipients against today's limit and returns the day they were counted on. */
  const countRecipients = Effect.fnUntraced(function* (e: EmailBindings, k: number) {
    // A message larger than the whole limit would pass the condition on a fresh day.
    if (k > e.dailyLimit)
      return yield* new EmailNotSent({
        reason: 'daily-limit',
        message: emailRefusals.dailyLimit(e.dailyLimit, k),
      });
    const day = emailUsageDay(yield* Clock.currentTimeMillis);
    const ddb = yield* clients.ddb;
    yield* aws((signal) =>
      ddb.send(
        new UpdateCommand(
          emailUsageUpdate({
            table: e.usageTable,
            app: b.app,
            stage: b.stage,
            day,
            recipients: k,
            limit: e.dailyLimit,
          }),
        ),
        { abortSignal: signal },
      ),
    ).pipe(
      catchAws(['ConditionalCheckFailedException'], () =>
        Effect.fail(
          new EmailNotSent({ reason: 'daily-limit', message: emailRefusals.dailyLimit(e.dailyLimit, k) }),
        ),
      ),
      orDieAws,
    );
    return day;
  });

  /** Gives back what a failed send counted. Best effort: a failure only overcounts the day. */
  const returnRecipients = Effect.fnUntraced(function* (e: EmailBindings, day: string, k: number) {
    const ddb = yield* clients.ddb;
    yield* aws((signal) =>
      ddb.send(
        new UpdateCommand({
          TableName: e.usageTable,
          Key: { pk: telemetryKeys.email(b.app, b.stage), sk: day },
          UpdateExpression: 'ADD #n :k',
          ExpressionAttributeNames: { '#n': 'n' },
          ExpressionAttributeValues: { ':k': -k },
        }),
        { abortSignal: signal },
      ),
    ).pipe(
      Effect.catchTag('AwsError', (failure) =>
        Effect.logWarning("email.send: could not take a failed send off today's count").pipe(
          Effect.annotateLogs({
            error: failure.cause instanceof Error ? failure.cause.message : String(failure.cause),
          }),
        ),
      ),
    );
  });

  /** `plat dev` / `plat test`: counted like a send, then posted to the CLI's inbox. Nothing reaches SES. */
  const deliverLocally = Effect.fnUntraced(function* (e: EmailBindings, m: Normalized) {
    const url = env.localMailUrl;
    if (!url)
      return yield* Effect.die(
        new Error(
          `Email runs in local mode here, but ${LOCAL_MAIL_URL_ENV} is not set: run the app with \`plat dev\` or \`plat test\`, or test with Platform.layerMemory().`,
        ),
      );
    const day = yield* countRecipients(e, m.to.length);
    const mail = yield* captured(e, m);
    // Uninstrumented: this call is the `email.send` span, not an outgoing fetch.
    const status = yield* Effect.promise(async (signal) => {
      const res = await uninstrumentedFetch()(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(mail),
        signal,
      });
      await res.body?.cancel();
      return res.status;
    }).pipe(Effect.onError(() => returnRecipients(e, day, m.to.length)));
    if (status < 200 || status >= 300) {
      yield* returnRecipients(e, day, m.to.length);
      return yield* Effect.die(new Error(`email.send: the local inbox at ${url} answered ${status}`));
    }
    return { id: mail.id };
  });

  /**
   * Keeps a sent message's body for the console (`email.keepBodies`). Best effort: it was sent, so a
   * failure here is logged rather than the send's.
   */
  const keepBody = Effect.fnUntraced(function* (bucket: string, id: string, m: Normalized) {
    const body: KeptEmailBody = {
      ...(m.text ? { text: m.text } : {}),
      ...(m.html ? { html: m.html } : {}),
    };
    const s3 = yield* clients.s3;
    const { PutObjectCommand } = yield* Effect.promise(() => import('@aws-sdk/client-s3'));
    yield* aws((signal) =>
      s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: names.emailBodyKey(b.app, b.stage, id),
          Body: JSON.stringify(body),
          ContentType: 'application/json; charset=utf-8',
        }),
        { abortSignal: signal },
      ),
    );
  });

  const deliverWithSes = Effect.fnUntraced(function* (e: EmailBindings, m: Normalized) {
    const to = m.to.filter((a) => !isReservedEmailDomain(a));
    const reserved = m.to.filter(isReservedEmailDomain);
    if (reserved.length)
      yield* Effect.logInfo(
        'email.send: skipped recipients at reserved test domains (they can never receive mail)',
      ).pipe(Effect.annotateLogs({ skipped: reserved }));
    if (to.length === 0) return { id: randomUUID() };

    const day = yield* countRecipients(e, to.length);
    const ses = yield* clients.sesv2;
    const { SendEmailCommand } = yield* Effect.promise(() => import('@aws-sdk/client-sesv2'));
    const ctx = yield* RequestContext;
    const by = nodeOf(ctx);
    const out = yield* aws((signal) =>
      ses.send(
        new SendEmailCommand({
          FromEmailAddress: sesMailbox(e.from, e.name),
          Destination: { ToAddresses: to },
          ...(m.replyTo.length ? { ReplyToAddresses: m.replyTo } : {}),
          Content: {
            Simple: {
              Subject: { Data: m.subject, Charset: 'UTF-8' },
              Body: {
                ...(m.text ? { Text: { Data: m.text, Charset: 'UTF-8' } } : {}),
                ...(m.html ? { Html: { Data: m.html, Charset: 'UTF-8' } } : {}),
              },
            },
          },
          // Both, always: IAM only lets the stage role send as its tenant, and the
          // configuration set is the resource the tenant is tied to.
          ConfigurationSetName: e.tenant,
          TenantName: e.tenant,
          EmailTags: encodeEmailTags({
            app: b.app,
            stage: b.stage,
            ...(m.tag === undefined ? {} : { tag: m.tag }),
            ...(by === undefined ? {} : { by }),
            ...(ctx ? { trace: ctx.trace } : {}),
            bytes: Buffer.byteLength(m.subject + m.text + (m.html ?? '')),
            kept: e.bodies !== undefined,
          }),
        }),
        { abortSignal: signal },
      ),
    ).pipe(
      Effect.tapError(() => returnRecipients(e, day, to.length)),
      Effect.catchTag('AwsError', (err) => sesFailure(err, e.tenant, b.stage)),
    );
    if (e.bodies !== undefined && out.MessageId !== undefined)
      yield* keepBody(e.bodies, out.MessageId, m).pipe(
        // The message is out: a bucket that stalls until the job runs out of time would send it again.
        Effect.timeout('2 seconds'),
        Effect.catchCause((cause) =>
          Effect.logWarning('email.send: the message was sent, but its body was not kept', cause),
        ),
      );
    return { id: out.MessageId ?? randomUUID() };
  });

  /** Sends `message`; fails with `EmailNotSent` for what the app can handle, anything else is a defect. */
  const send = (message: EmailMessage): Effect.Effect<{ readonly id: string }, EmailNotSent> =>
    Effect.gen(function* () {
      const e = yield* emailBindings();
      // The tenant names the span: it's fixed per stage, and recipients don't belong in telemetry.
      return yield* Effect.gen(function* () {
        const checked = checkEmailMessage(message);
        if (!checked.ok) return yield* new EmailNotSent({ reason: 'rejected', message: checked.message });
        const m: Normalized = {
          to: checked.to,
          replyTo: checked.replyTo,
          subject: message.subject,
          text: message.text,
          ...(message.html !== undefined ? { html: message.html } : {}),
          ...(message.tag !== undefined ? { tag: message.tag } : {}),
        };
        return yield* e.mode === 'local' ? deliverLocally(e, m) : deliverWithSes(e, m);
      }).pipe(sdkSpan('email.send', e.tenant));
    });

  return { send };
});

/** SES's answer as `EmailNotSent` when the app can act on it; anything else stays a defect. */
function sesFailure(err: AwsError, tenant: string, stage: string): Effect.Effect<never, EmailNotSent> {
  const message = err.cause instanceof Error ? err.cause.message : String(err.cause);
  // A paused tenant is `MessageRejected: Sending disabled for <tenant ARN>…` (verified 2026-11-15).
  if (
    (err.code === 'MessageRejected' && /sending disabled/i.test(message)) ||
    err.code === 'SendingPausedException' ||
    err.code === 'AccountSuspendedException'
  )
    return Effect.fail(new EmailNotSent({ reason: 'paused', message: emailRefusals.paused(tenant, stage) }));
  if (
    err.code === 'MessageRejected' ||
    err.code === 'BadRequestException' ||
    err.code === 'MailFromDomainNotVerifiedException'
  )
    return Effect.fail(
      new EmailNotSent({ reason: 'rejected', message: `email.send: SES rejected the message: ${message}` }),
    );
  return Effect.die(err.cause);
}

// ---------------------------------------------------------------- daily limit

/**
 * The usage row update that counts `recipients` against today's limit: it
 * fails its condition when the day's total would pass `limit`. The first send
 * of a day sets the row's expiry.
 */
export function emailUsageUpdate(opts: {
  table: string;
  app: string;
  stage: string;
  day: string;
  recipients: number;
  limit: number;
}) {
  const dayEnds = Date.parse(`${opts.day}T00:00:00.000Z`) / 1000 + 24 * 3600;
  return {
    TableName: opts.table,
    Key: { pk: telemetryKeys.email(opts.app, opts.stage), sk: opts.day },
    UpdateExpression: 'SET #ttl = if_not_exists(#ttl, :ttl) ADD #n :k',
    ConditionExpression: 'attribute_not_exists(#n) OR #n <= :max',
    // `ttl` is a DynamoDB reserved word.
    ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
    ExpressionAttributeValues: {
      ':k': opts.recipients,
      ':max': opts.limit - opts.recipients,
      ':ttl': dayEnds + EMAIL_USAGE_TTL_SECONDS,
    },
  };
}

// ---------------------------------------------------------------- From header

/**
 * The From mailbox SES takes: `"Name" <address>`, with a non-ASCII name as RFC
 * 2047 encoded-words (SES requires it; they can't go inside quotes).
 */
export function sesMailbox(address: string, name?: string): string {
  if (!name || /^[\x20-\x7e]*$/.test(name)) return formatMailbox(address, name);
  return `${encodedWords(name)} <${address}>`;
}

/**
 * `=?UTF-8?B?…?=` words of at most 75 characters: 45 bytes (60 base64
 * characters) each, split between characters. Readers join adjacent words.
 */
function encodedWords(text: string): string {
  const words: string[] = [];
  let word = '';
  for (const ch of text) {
    if (word && Buffer.byteLength(word + ch) > 45) {
      words.push(word);
      word = '';
    }
    word += ch;
  }
  if (word) words.push(word);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ');
}
