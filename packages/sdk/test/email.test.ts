import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, assert, beforeAll, describe, it, vi } from '@effect/vitest';
import type {
  CapturedEmail,
  EmailBindings,
  EmailMessage,
  TelemetryEvent,
} from '@ericminassian/platform-core';
import { Cause, Effect, Exit, Fiber, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { Email, EmailNotSent, Platform } from '../src/index.ts';
import { observability } from '../src/observability.ts';
import { newContext, RequestContext } from '../src/runtime/context.ts';
import { emailUsageUpdate, sesMailbox } from '../src/runtime/email.ts';
import {
  installFetchInstrumentation,
  rootSpan,
  uninstallFetchInstrumentation,
} from '../src/runtime/tracer.ts';
import { captureTelemetry } from '../src/testing.ts';
import { type Fakes, recorder, stage } from './support.ts';

const TRACE = '0123456789abcdef0123456789abcdef';
const ses: EmailBindings = {
  mode: 'ses',
  from: 'todo@mail.platform.example.org',
  name: 'Todo',
  tenant: 'todo--prod',
  dailyLimit: 200,
  usageTable: 'platform-telemetry',
};
const message: EmailMessage = { to: 'alice@gmail.com', subject: 'New todo', text: 'Buy milk' };
const awsError = (name: string, msg: string) => Object.assign(new Error(msg), { name });

interface Options {
  readonly email?: EmailBindings | undefined;
  readonly stage?: string;
  readonly ddb?: Fakes['ddb'];
  readonly send?: Fakes['sesv2'];
  readonly s3?: Fakes['s3'];
  readonly localMailUrl?: string;
}

/** The live `Email` on test bindings, with DynamoDB and SES fakes that record every command. */
function harness(options: Options = {}) {
  const tel = captureTelemetry({ bindings: { app: 'todo', stage: options.stage ?? 'prod' } });
  const ddb = recorder(options.ddb);
  const sesv2 = recorder(options.send ?? (() => ({ MessageId: '0100018c-ses-id' })));
  const s3 = recorder(options.s3);
  const layer = Email.layer.pipe(
    Layer.provide(
      stage({
        bindings: {
          app: 'todo',
          stage: options.stage ?? 'prod',
          ...('email' in options ? (options.email ? { email: options.email } : {}) : { email: ses }),
        },
        aws: { ddb: ddb.fake, sesv2: sesv2.fake, s3: s3.fake },
        env: options.localMailUrl ? { localMailUrl: options.localMailUrl } : {},
      }),
    ),
    Layer.merge(Layer.merge(observability, tel.layer)),
  );
  /** Sends `m`, inside a job with trace `trace` when given, as the worker runs it. */
  const send = (m: EmailMessage, trace?: string) => {
    const sent = Effect.flatMap(Email, (email) => email.send(m));
    const ctx =
      trace === undefined ? undefined : { ...newContext(tel.sink, 0n, trace), job: 'queue:invites' };
    return (
      ctx ? sent.pipe(Effect.provideService(RequestContext, ctx), Effect.withParentSpan(rootSpan(ctx))) : sent
    ).pipe(Effect.provide(layer), Effect.exit);
  };
  const lines = <K extends TelemetryEvent['t']>(t: K) =>
    tel.events.filter((e): e is Extract<TelemetryEvent, { t: K }> => e.t === t);
  return { tel, ddb, s3, ses: sesv2, send, lines };
}

/** The `EmailNotSent` a send failed with. */
const refusal = <A, E>(exit: Exit.Exit<A, E>): EmailNotSent => {
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
  assert.instanceOf(error, EmailNotSent);
  return error;
};
const defect = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && Cause.hasDies(exit.cause) ? String(Cause.squash(exit.cause)) : 'no defect';

describe('Email.send: checks', () => {
  it.effect('refuses invalid messages before counting or sending', () =>
    Effect.gen(function* () {
      const h = harness();
      const cases: Array<[EmailMessage, RegExp]> = [
        [{ ...message, to: [] }, /at least one recipient/],
        [{ ...message, to: 'not-an-address' }, /"not-an-address" is not an email address/],
        [{ ...message, replyTo: 'nope' }, /"nope" is not an email address/],
        [{ ...message, to: Array.from({ length: 51 }, (_, i) => `u${i}@gmail.com`) }, /at most 50/],
        [{ ...message, subject: '  ' }, /needs a subject/],
        [{ ...message, subject: 'two\nlines' }, /one line/],
        [{ ...message, text: '' }, /needs a `text` body/],
        [{ ...message, tag: '' }, /`tag` must be one line of 1-64 characters/],
        [{ ...message, tag: 'x'.repeat(65) }, /`tag` must be/],
      ];
      for (const [m, why] of cases) {
        const err = refusal(yield* h.send(m));
        assert.strictEqual(err.reason, 'rejected');
        assert.match(err.message, why);
      }
      assert.deepStrictEqual([h.ddb.sent, h.ses.sent], [[], []]);
    }),
  );

  it.effect('says how to enable email when the app has none, as a defect', () =>
    Effect.gen(function* () {
      assert.match(
        defect(yield* harness({ email: undefined }).send(message)),
        /Add `email` to plat\.config\.ts/,
      );
    }),
  );
});

describe('Email.send: SES', () => {
  it.effect('counts the recipients for the UTC day, then sends through the stage’s tenant', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-11-15T23:59:30Z'));
      const h = harness();
      const result = yield* h.send(
        {
          to: [' alice@gmail.com', 'bob@gmail.com'],
          subject: 'Your invite',
          text: 'Join us',
          html: '<p>Join us</p>',
          replyTo: 'owner@gmail.com',
          tag: 'invite',
        },
        TRACE,
      );
      assert.deepStrictEqual(result, Exit.succeed({ id: '0100018c-ses-id' }));
      assert.deepStrictEqual(
        h.ddb.sent.map((c) => [c.constructor.name, c.input]),
        [
          [
            'UpdateCommand',
            {
              TableName: 'platform-telemetry',
              Key: { pk: 'mail#todo#prod', sk: '2026-11-15' },
              UpdateExpression: 'SET #ttl = if_not_exists(#ttl, :ttl) ADD #n :k',
              ConditionExpression: 'attribute_not_exists(#n) OR #n <= :max',
              ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
              // Expires 3 days after the day ends.
              ExpressionAttributeValues: {
                ':k': 2,
                ':max': 198,
                ':ttl': Date.parse('2026-11-16T00:00:00Z') / 1000 + 3 * 24 * 3600,
              },
            },
          ],
        ],
      );
      assert.deepStrictEqual(
        h.ses.sent.map((c) => [c.constructor.name, c.input]),
        [
          [
            'SendEmailCommand',
            {
              FromEmailAddress: '"Todo" <todo@mail.platform.example.org>',
              Destination: { ToAddresses: ['alice@gmail.com', 'bob@gmail.com'] },
              ReplyToAddresses: ['owner@gmail.com'],
              Content: {
                Simple: {
                  Subject: { Data: 'Your invite', Charset: 'UTF-8' },
                  Body: {
                    Text: { Data: 'Join us', Charset: 'UTF-8' },
                    Html: { Data: '<p>Join us</p>', Charset: 'UTF-8' },
                  },
                },
              },
              ConfigurationSetName: 'todo--prod',
              TenantName: 'todo--prod',
              EmailTags: [
                { Name: 'plat-app', Value: 'todo' },
                { Name: 'plat-stage', Value: 'prod' },
                { Name: 'plat-tag', Value: 'invite' },
                { Name: 'plat-by', Value: 'queue_3Ainvites' },
                { Name: 'trace', Value: TRACE },
                { Name: 'plat-bytes', Value: '32' },
              ],
            },
          ],
        ],
      );
    }),
  );

  it.effect('sends a bare address without a display name, and tags a send outside any request or job', () =>
    Effect.gen(function* () {
      const h = harness({ email: { ...ses, name: undefined } });
      yield* h.send({ ...message, text: '', html: '<b>hi</b>' });
      const input = h.ses.inputs()[0] as Record<string, unknown> & { Content: { Simple: { Body: object } } };
      assert.strictEqual(input.FromEmailAddress, 'todo@mail.platform.example.org');
      assert.deepStrictEqual(input.Content.Simple.Body, { Html: { Data: '<b>hi</b>', Charset: 'UTF-8' } });
      assert.deepStrictEqual(input.EmailTags, [
        { Name: 'plat-app', Value: 'todo' },
        { Name: 'plat-stage', Value: 'prod' },
        { Name: 'plat-bytes', Value: '17' },
      ]);
      assert.notProperty(input, 'ReplyToAddresses');
    }),
  );

  it.effect('keeps the body when the app asks for it, and sends all the same when it can’t', () =>
    Effect.gen(function* () {
      const email = { ...ses, bodies: 'platform-storage' };
      const h = harness({ email });
      yield* h.send({ ...message, html: '<b>Buy milk</b>' });
      assert.deepInclude(h.ses.inputs()[0]!.EmailTags, { Name: 'plat-kept', Value: '1' });
      assert.deepStrictEqual(h.s3.inputs('PutObjectCommand'), [
        {
          Bucket: 'platform-storage',
          Key: '_email/todo/prod/0100018c-ses-id.json',
          Body: '{"text":"Buy milk","html":"<b>Buy milk</b>"}',
          ContentType: 'application/json; charset=utf-8',
        },
      ]);

      const denied = harness({
        email,
        s3: () => {
          throw awsError('AccessDenied', 'no');
        },
      });
      assert.deepStrictEqual(yield* denied.send(message), Exit.succeed({ id: '0100018c-ses-id' }));
      assert.deepStrictEqual(
        denied.lines('log').map((l) => l.level),
        ['warn'],
      );
    }),
  );

  it.effect('doesn’t wait on a bucket that never answers: a job that ran out of time would send again', () =>
    Effect.gen(function* () {
      const h = harness({
        email: { ...ses, bodies: 'platform-storage' },
        s3: () => new Promise(() => {}),
      });
      const sending = yield* Effect.forkChild(h.send(message));
      yield* Effect.promise(() => vi.waitFor(() => assert.lengthOf(h.s3.inputs('PutObjectCommand'), 1)));
      yield* TestClock.adjust('2 seconds');
      assert.deepStrictEqual(yield* Fiber.join(sending), Exit.succeed({ id: '0100018c-ses-id' }));
      assert.deepStrictEqual(
        h.lines('log').map((l) => l.level),
        ['warn'],
      );
    }),
  );

  it.effect('encodes a non-ASCII display name as RFC 2047 encoded-words', () =>
    Effect.gen(function* () {
      const h = harness({ email: { ...ses, name: 'Tâches ✓' } });
      yield* h.send(message);
      assert.strictEqual(
        h.ses.inputs()[0]!.FromEmailAddress,
        `=?UTF-8?B?${Buffer.from('Tâches ✓').toString('base64')}?= <todo@mail.platform.example.org>`,
      );
    }),
  );

  it('splits a long encoded name into words of at most 75 characters, between characters', () => {
    const name = 'Ünïcödé '.repeat(8).trim();
    const from = sesMailbox('a@mail.example.org', name);
    const words = from.slice(0, from.lastIndexOf(' <')).split(' ');
    assert.isAbove(words.length, 1);
    for (const w of words) {
      assert.match(w, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      assert.isAtMost(w.length, 75);
    }
    const decoded = words.map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('');
    assert.strictEqual(decoded, name);
    assert.strictEqual(sesMailbox('a@mail.example.org', 'Plain Name'), '"Plain Name" <a@mail.example.org>');
  });

  it.effect('skips recipients at reserved test domains, with a log line', () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.send({ ...message, to: ['alice@example.com', 'real@gmail.com', 'bob@app.test'] });
      assert.deepInclude(h.ddb.inputs()[0]!.ExpressionAttributeValues as object, { ':k': 1 });
      assert.deepStrictEqual(h.ses.inputs()[0]!.Destination, { ToAddresses: ['real@gmail.com'] });
      assert.deepStrictEqual(
        h.lines('log').map((l) => [l.level, (l as { skipped?: unknown }).skipped]),
        [['info', ['alice@example.com', 'bob@app.test']]],
      );
    }),
  );

  it.effect('sends nothing when every recipient is reserved, and still returns an id', () =>
    Effect.gen(function* () {
      const h = harness();
      const sent = yield* h.send({ ...message, to: ['alice@example.com', 'carol@mail.invalid'] });
      assert.match(Exit.isSuccess(sent) ? sent.value.id : '', /^[0-9a-f-]{36}$/);
      assert.deepStrictEqual([h.ddb.sent, h.ses.sent], [[], []]);
    }),
  );

  it.effect('refuses a send that would pass the daily limit, without calling SES', () =>
    Effect.gen(function* () {
      const h = harness({
        ddb: () => {
          throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
        },
      });
      const err = refusal(yield* h.send(message));
      assert.strictEqual(err.reason, 'daily-limit');
      assert.match(err.message, /daily limit of 200/);
      assert.match(err.message, /email\.dailyLimit in plat\.config\.ts/);
      assert.deepStrictEqual(h.ses.sent, []);
    }),
  );

  it.effect('refuses a message with more recipients than the whole limit without counting it', () =>
    Effect.gen(function* () {
      const h = harness({ stage: 'pr-3', email: { ...ses, tenant: 'todo--pr-3', dailyLimit: 2 } });
      const err = refusal(yield* h.send({ ...message, to: ['a@gmail.com', 'b@gmail.com', 'c@gmail.com'] }));
      assert.strictEqual(err.reason, 'daily-limit');
      assert.match(err.message, /3 more recipients would pass this stage's daily limit of 2/);
      assert.deepStrictEqual([h.ddb.sent, h.ses.sent], [[], []]);
    }),
  );

  it.effect(
    'maps a paused stage, a refused message and other failures, giving the count back each time',
    () =>
      Effect.gen(function* () {
        const cases: Array<[Error, 'paused' | 'rejected' | undefined]> = [
          [
            awsError(
              'MessageRejected',
              'Sending disabled for <arn:aws:ses:us-east-1:000000000000:tenant/todo--prod/tn-1>. For more information, please check the resource configuration and status.',
            ),
            'paused',
          ],
          [awsError('SendingPausedException', 'Sending is paused for this account'), 'paused'],
          [awsError('AccountSuspendedException', 'Account suspended'), 'paused'],
          [awsError('MessageRejected', 'Email address is not verified.'), 'rejected'],
          [awsError('BadRequestException', 'Illegal address'), 'rejected'],
          [awsError('MailFromDomainNotVerifiedException', 'MAIL FROM not verified'), 'rejected'],
          [awsError('TooManyRequestsException', 'Maximum sending rate exceeded'), undefined],
          [awsError('AccessDeniedException', 'not authorized'), undefined],
        ];
        for (const [error, reason] of cases) {
          const h = harness({
            send: () => {
              throw error;
            },
          });
          const exit = yield* h.send(message);
          // A refusal's reason, or `defect` when the error comes out unchanged.
          const failure = Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
          const outcome =
            failure instanceof EmailNotSent
              ? failure.reason
              : Exit.isFailure(exit) && Cause.squash(exit.cause) === error
                ? 'defect'
                : exit;
          assert.strictEqual(outcome, reason ?? 'defect', error.name);
          assert.deepStrictEqual(
            h.ddb.inputs().map((i) => (i.ExpressionAttributeValues as { ':k': number })[':k']),
            [1, -1],
          );
          assert.deepInclude(h.ddb.inputs()[1], {
            Key: {
              pk: 'mail#todo#prod',
              sk: h.ddb.inputs()[0]!.Key && (h.ddb.inputs()[0]!.Key as { sk: string }).sk,
            },
            UpdateExpression: 'ADD #n :k',
            ExpressionAttributeNames: { '#n': 'n' },
          });
        }
      }),
  );

  it.effect('points a paused stage at the console and `plat email`, without SES’s ARN', () =>
    Effect.gen(function* () {
      const h = harness({
        send: () => {
          throw awsError(
            'MessageRejected',
            'Sending disabled for <arn:aws:ses:us-east-1:000000000000:tenant/x/tn-1>.',
          );
        },
      });
      const err = refusal(yield* h.send(message));
      assert.match(err.message, /sending is paused for todo--prod/);
      assert.match(
        err.message,
        /`plat email` \(or the app's Email page in the console\) shows why; `plat email resume` resumes it/,
      );
      assert.notMatch(err.message, /arn:/);
    }),
  );

  it.effect('keeps the send’s failure when giving the count back fails too', () =>
    Effect.gen(function* () {
      let n = 0;
      const h = harness({
        ddb: () => {
          if (n++ > 0) throw awsError('ProvisionedThroughputExceededException', 'slow down');
          return {};
        },
        send: () => {
          throw awsError('MessageRejected', 'Email address is not verified.');
        },
      });
      assert.strictEqual(refusal(yield* h.send(message)).reason, 'rejected');
      const [warning] = h.lines('log');
      assert.strictEqual(warning?.level, 'warn');
      assert.strictEqual((warning as { error?: unknown }).error, 'slow down');
    }),
  );

  it.effect('records one email.send span named by the tenant', () =>
    Effect.gen(function* () {
      const ok = harness();
      yield* ok.send({ ...message, to: ['a@gmail.com', 'b@gmail.com'] }, TRACE);
      const limited = harness({
        ddb: () => {
          throw awsError('ConditionalCheckFailedException', 'failed');
        },
      });
      yield* limited.send(message, TRACE);
      assert.deepStrictEqual(
        [...ok.lines('span'), ...limited.lines('span')].map((s) => [s.op, s.name, s.status, s.trace]),
        [
          ['email.send', 'todo--prod', 'ok', TRACE],
          ['email.send', 'todo--prod', 'error', TRACE],
        ],
      );
    }),
  );
});

describe('Email.send: local', () => {
  const local: EmailBindings = {
    ...ses,
    mode: 'local',
    from: 'todo--local@mail.localhost',
    tenant: 'todo--local',
    dailyLimit: 50,
  };
  let inbox: Server;
  let received: Array<{ contentType?: string; body: CapturedEmail }>;
  let status = 201;
  const inboxUrl = () => `http://127.0.0.1:${(inbox.address() as AddressInfo).port}/__platform/mail/messages`;

  beforeAll(async () => {
    inbox = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ contentType: req.headers['content-type'], body: JSON.parse(body) as CapturedEmail });
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((r) => inbox.listen(0, '127.0.0.1', r));
  });
  afterAll(() => void inbox.close());
  const fresh = (options: Options = {}) => {
    received = [];
    status = 201;
    return harness({ stage: 'local', email: local, localMailUrl: inboxUrl(), ...options });
  };

  it.live('counts like a deployed stage, then posts the message to the local inbox instead of SES', () =>
    Effect.gen(function* () {
      const h = fresh();
      installFetchInstrumentation();
      yield* Effect.addFinalizer(() => Effect.sync(uninstallFetchInstrumentation));
      const sent = yield* h.send(
        { to: 'alice@example.com', subject: 'Hi', text: 'Hello', html: '<p>Hello</p>' },
        TRACE,
      );
      const id = Exit.isSuccess(sent) ? sent.value.id : '';
      assert.deepStrictEqual(h.ses.sent, []);
      assert.deepInclude(h.ddb.inputs()[0], {
        Key: {
          pk: 'mail#todo#local',
          sk: h.ddb.inputs()[0]!.Key && (h.ddb.inputs()[0]!.Key as { sk: string }).sk,
        },
        ExpressionAttributeValues: h.ddb.inputs()[0]!.ExpressionAttributeValues as object,
      });
      assert.deepInclude(h.ddb.inputs()[0]!.ExpressionAttributeValues as object, { ':k': 1, ':max': 49 });
      assert.lengthOf(received, 1);
      assert.strictEqual(received[0]!.contentType, 'application/json');
      assert.match(received[0]!.body.at, /^\d{4}-\d\d-\d\dT/);
      assert.deepStrictEqual(
        { ...received[0]!.body, at: '' },
        {
          id,
          at: '',
          app: 'todo',
          stage: 'local',
          from: '"Todo" <todo--local@mail.localhost>',
          // Reserved domains reach the local inbox: nothing is really sent.
          to: ['alice@example.com'],
          replyTo: [],
          subject: 'Hi',
          text: 'Hello',
          html: '<p>Hello</p>',
        },
      );
      // The post is the email.send span itself, not an outgoing fetch.
      assert.deepStrictEqual(
        h.lines('span').map((s) => s.op),
        ['email.send'],
      );
    }),
  );

  it.live('refuses at the daily limit locally too', () =>
    Effect.gen(function* () {
      const h = fresh({
        ddb: () => {
          throw awsError('ConditionalCheckFailedException', 'failed');
        },
      });
      assert.strictEqual(refusal(yield* h.send(message)).reason, 'daily-limit');
      assert.deepStrictEqual(received, []);
    }),
  );

  it.live('gives the count back when the inbox refuses the message', () =>
    Effect.gen(function* () {
      const h = fresh();
      status = 500;
      assert.match(
        defect(yield* h.send(message)),
        /local inbox at http:\/\/127\.0\.0\.1:\d+\S* answered 500/,
      );
      assert.deepStrictEqual(
        h.ddb.inputs().map((i) => (i.ExpressionAttributeValues as { ':k': number })[':k']),
        [1, -1],
      );
    }),
  );

  it.effect('needs the inbox URL from plat dev or plat test', () =>
    Effect.gen(function* () {
      const h = harness({ stage: 'local', email: local });
      assert.match(
        defect(yield* h.send(message)),
        /PLATFORM_LOCAL_MAIL_URL is not set.*Platform\.layerMemory\(\)/,
      );
      assert.deepStrictEqual([h.ddb.sent, h.ses.sent], [[], []]);
    }),
  );
});

describe('emailUsageUpdate', () => {
  it('lets a send through while the day stays within the limit', () => {
    const u = emailUsageUpdate({
      table: 't',
      app: 'a',
      stage: 'prod',
      day: '2026-01-31',
      recipients: 5,
      limit: 5,
    });
    assert.deepStrictEqual(u.ExpressionAttributeValues, {
      ':k': 5,
      ':max': 0,
      ':ttl': Date.parse('2026-02-01T00:00:00Z') / 1000 + 3 * 24 * 3600,
    });
  });
});

describe('Email (Effect)', () => {
  it.effect('fails with EmailNotSent for what the app can handle, and dies on anything else', () =>
    Effect.gen(function* () {
      const limited = harness({
        ddb: () => {
          throw awsError('ConditionalCheckFailedException', 'failed');
        },
      });
      assert.strictEqual(refusal(yield* limited.send(message)).reason, 'daily-limit');
      const broken = harness({
        send: () => {
          throw awsError('InternalFailure', 'boom');
        },
      });
      assert.match(defect(yield* broken.send(message)), /boom/);
    }),
  );
});

describe('Email in memory', () => {
  const send = (m: EmailMessage) => Effect.flatMap(Email, (email) => email.send(m));
  const reason = (effect: Effect.Effect<unknown, EmailNotSent, Email>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((e) => e.reason),
    );

  it.effect('records what was sent, normalized', () =>
    Effect.gen(function* () {
      const { id } = yield* send({
        to: ' alice@example.com',
        subject: 'Hi',
        text: 'Hello',
        html: '<p>Hi</p>',
      });
      yield* send({
        to: ['a@example.com', 'b@example.com'],
        subject: 'Two',
        text: 'x',
        replyTo: 'r@example.com',
      });
      assert.strictEqual(yield* reason(send({ ...message, subject: '' })), 'rejected');
      const emails = yield* (yield* Platform.Memory).emails;
      assert.deepStrictEqual(emails[0], {
        id,
        to: ['alice@example.com'],
        replyTo: [],
        subject: 'Hi',
        text: 'Hello',
        html: '<p>Hi</p>',
      });
      assert.deepStrictEqual(
        { ...emails[1]!, id: '' },
        {
          id: '',
          to: ['a@example.com', 'b@example.com'],
          replyTo: ['r@example.com'],
          subject: 'Two',
          text: 'x',
        },
      );
    }).pipe(Effect.provide(Platform.layerMemory())),
  );

  it.effect('enforces a daily limit per UTC day of the effect Clock', () =>
    Effect.gen(function* () {
      yield* send({ ...message, to: ['a@example.com', 'b@example.com'] });
      const refused = yield* Effect.flip(send({ ...message, to: ['c@example.com', 'd@example.com'] }));
      assert.instanceOf(refused, EmailNotSent);
      assert.strictEqual(refused.reason, 'daily-limit');
      assert.match(refused.message, /daily limit of 3/);
      yield* send(message);
      assert.strictEqual(yield* reason(send(message)), 'daily-limit');
      yield* TestClock.adjust('1 day');
      yield* send({ ...message, to: ['a@example.com', 'b@example.com', 'c@example.com'] });
      assert.lengthOf(yield* (yield* Platform.Memory).emails, 3);
    }).pipe(Effect.provide(Platform.layerMemory({ email: { dailyLimit: 3 } }))),
  );

  it.effect('refuses every send while paused', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(send(message));
      assert.strictEqual(refused.reason, 'paused');
      assert.match(refused.message, /paused for shop--pr-4\. `plat email --stage pr-4`/);
      assert.deepStrictEqual(yield* (yield* Platform.Memory).emails, []);
    }).pipe(
      Effect.provide(Platform.layerMemory({ email: { paused: true }, app: { name: 'shop', stage: 'pr-4' } })),
    ),
  );
});
