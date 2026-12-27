import { assert, describe, it } from '@effect/vitest';
import { encodeEmailTags, SentEmail, telemetryKeys } from '@ericminassian/platform-core';
import { Effect, Exit, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { memoryDynamo } from '../src/aws/memory.ts';
import { headerText, recordEmailEvent } from '../src/telemetry/email-events.ts';
import { memoryState, runtime } from './support.ts';

const SENT = '2026-11-14T10:15:30.120Z';
const ID = '0100019a7c1d2e3f-0a1b2c3d-000000';
const PK = telemetryKeys.emailMessages('demo', 'prod');
const SK = `${SENT}#${ID}`;
const TTL = Math.floor(Date.parse(SENT) / 1000) + 30 * 86_400;

const tags = (over: Record<string, string> = {}) => ({
  'ses:configuration-set': ['demo--prod'],
  'ses:source-ip': ['192.0.2.1'],
  ...Object.fromEntries(
    encodeEmailTags({
      app: 'demo',
      stage: 'prod',
      tag: 'digest',
      by: 'cron:digest',
      trace: '0af7651916cd43dd8448eb211c80319c',
      bytes: 5120,
      kept: true,
    }).map((t) => [t.Name, [t.Value]]),
  ),
  ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, [v]])),
});

/** An event's `detail`, as SES publishes it. */
const event = (
  eventType: string,
  over: Record<string, unknown> = {},
  mail: Record<string, unknown> = {},
) => ({
  eventType,
  mail: {
    timestamp: SENT,
    source: 'demo@mail.platform.example.com',
    sourceArn: 'arn:aws:ses:us-east-1:000000000000:identity/mail.platform.example.com',
    sendingAccountId: '000000000000',
    messageId: ID,
    destination: ['jo-marsh@example.com'],
    headersTruncated: false,
    headers: [{ name: 'Subject', value: 'Your digest' }],
    commonHeaders: {
      from: ['"Demo" <demo@mail.platform.example.com>'],
      to: ['jo-marsh@example.com'],
      subject: 'Your digest',
      messageId: ID,
    },
    tags: tags(),
    ...mail,
  },
  ...over,
});
const send = event('Send', { send: {} });
const delivery = event('Delivery', {
  delivery: {
    timestamp: '2026-11-14T10:15:32.000Z',
    processingTimeMillis: 1880,
    recipients: ['jo-marsh@example.com'],
    smtpResponse: '250 2.0.0 OK',
    reportingMTA: 'a8-1.smtp-out.example.com',
  },
});
const delay = event('DeliveryDelay', {
  deliveryDelay: {
    timestamp: '2026-11-14T10:20:00.000Z',
    delayType: 'TransientCommunicationFailure',
    expirationTime: '2026-11-15T00:15:30.120Z',
    delayedRecipients: [
      { emailAddress: 'jo-marsh@example.com', status: '4.4.1', diagnosticCode: '421 later' },
    ],
  },
});
const bounce = (over: Record<string, unknown> = {}) =>
  event('Bounce', {
    bounce: {
      timestamp: '2026-11-14T10:15:33.000Z',
      bounceType: 'Permanent',
      bounceSubType: 'General',
      bouncedRecipients: [
        {
          emailAddress: 'jo-marsh@example.com',
          action: 'failed',
          status: '5.1.1',
          diagnosticCode: 'smtp; 550 5.1.1 no such user',
        },
      ],
      feedbackId: 'f1',
      ...over,
    },
  });
const complaint = event('Complaint', {
  complaint: {
    timestamp: '2026-11-14T12:00:00.000Z',
    complainedRecipients: [{ emailAddress: 'jo-marsh@example.com' }],
    complaintSubType: null,
    complaintFeedbackType: 'abuse',
    feedbackId: 'f2',
  },
});

const store = () => {
  const db = memoryDynamo();
  const all = () => db.items(runtime.telemetryTable);
  return {
    db,
    all,
    row: () => all().find((i) => i.pk === PK),
    run: (...details: ReadonlyArray<unknown>) =>
      Effect.forEach(details, recordEmailEvent, { discard: true }).pipe(Effect.provide(memoryState({}, db))),
  };
};

const eventsOf = (row: Readonly<Record<string, unknown>> | undefined) =>
  (row?.events ?? []) as ReadonlyArray<SentEmail['events'][number]>;

const permutations = <A>(items: ReadonlyArray<A>): A[][] =>
  items.length <= 1
    ? [[...items]]
    : items.flatMap((x, i) => permutations(items.toSpliced(i, 1)).map((rest) => [x, ...rest]));

describe('SES’s events about a message', () => {
  it.effect('make its row, which the console lists, and the one that finds it by its id', () => {
    const s = store();
    return Effect.gen(function* () {
      yield* s.run(send, delivery);
      const row = s.row();
      assert.deepStrictEqual(Schema.decodeUnknownSync(SentEmail)(row), {
        id: ID,
        ts: SENT,
        to: 'jo-marsh@example.com',
        subject: 'Your digest',
        tag: 'digest',
        status: 'delivered',
        events: [
          { type: 'sent', ts: SENT },
          { type: 'delivered', ts: '2026-11-14T10:15:32.000Z', detail: '250 2.0.0 OK' },
        ],
        from: '"Demo" <demo@mail.platform.example.com>',
        bytes: 5120,
        sentBy: 'cron:digest',
        trace: '0af7651916cd43dd8448eb211c80319c',
        body: true,
      });
      assert.deepInclude(row, { sk: SK, ttl: TTL });
      assert.deepStrictEqual(
        s.all().filter((i) => i.pk !== PK),
        [{ pk: telemetryKeys.emailMessage(ID), sk: '-', app: 'demo', stage: 'prod', row: SK, ttl: TTL }],
      );
    });
  });

  it.effect('end in the same row in whatever order they come, and however often', () =>
    Effect.gen(function* () {
      const events = [send, delay, delivery, complaint];
      const rows = yield* Effect.forEach(permutations(events), (order) => {
        const s = store();
        return Effect.map(s.run(...order, ...order), () => s.row());
      });
      for (const row of rows) assert.deepStrictEqual(row, rows[0]);
      assert.strictEqual(rows[0]?.status, 'complained');
      assert.deepStrictEqual(
        eventsOf(rows[0]).map((e) => [e.type, e.detail]),
        [
          ['sent', undefined],
          ['delivered', '250 2.0.0 OK'],
          ['delayed', '421 later'],
          ['complained', 'abuse'],
        ],
      );
      // One write each: a repeat finds its event there.
      assert.strictEqual(rows[0]?.v, events.length);
    }),
  );

  it.effect('are all kept when several arrive at once', () => {
    const s = store();
    return Effect.gen(function* () {
      const run = yield* Effect.forkChild(
        Effect.forEach([send, delay, delivery, complaint], recordEmailEvent, {
          concurrency: 'unbounded',
          discard: true,
        }).pipe(Effect.provide(memoryState({}, s.db))),
      );
      for (let i = 0; i < 100 && !run.pollUnsafe(); i++) {
        yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
        yield* TestClock.adjust('1 second');
      }
      assert.isTrue(Exit.isSuccess(run.pollUnsafe()!));
      assert.deepInclude(s.row(), { status: 'complained', v: 4 });
      assert.lengthOf(eventsOf(s.row()), 4);
    });
  });

  it.effect('say why a message bounced, and tell a hard bounce from what follows a delivery', () =>
    Effect.gen(function* () {
      const hard = store();
      yield* hard.run(send, delivery, bounce());
      assert.deepInclude(hard.row(), { status: 'bounced' });
      assert.deepInclude(eventsOf(hard.row()).at(-1), {
        detail: 'smtp; 550 5.1.1 no such user',
      });

      // SES gave up on it: not delivered, whatever the server called it.
      const soft = bounce({ bounceType: 'Transient', bounceSubType: 'MailboxFull', bouncedRecipients: [] });
      const gaveUp = store();
      yield* gaveUp.run(send, delay, soft);
      assert.deepInclude(gaveUp.row(), { status: 'bounced' });
      assert.deepInclude(
        eventsOf(gaveUp.row()).find((e) => e.type === 'bounced'),
        {
          detail: 'Transient, MailboxFull',
        },
      );
      // One the server had taken already is its own later word, in either order.
      for (const order of [
        [send, delivery, soft],
        [send, soft, delivery],
      ]) {
        const s = store();
        yield* s.run(...order);
        assert.deepInclude(s.row(), { status: 'delivered' });
        assert.lengthOf(eventsOf(s.row()), 3);
      }
      // An out-of-office reply says nothing about the message.
      const away = store();
      yield* away.run(send, delivery, bounce({ bounceType: 'Transient', bounceSubType: 'AutoReply' }));
      assert.lengthOf(eventsOf(away.row()), 2);

      const refused = store();
      yield* refused.run(send, event('Reject', { reject: { reason: 'Bad content' } }));
      assert.deepInclude(refused.row(), { status: 'rejected' });
      assert.deepStrictEqual(eventsOf(refused.row()).at(-1), {
        type: 'rejected',
        ts: SENT,
        detail: 'Bad content',
      });
    }),
  );

  it.effect('are the stage’s whose configuration set sent it, whatever the message’s own tags say', () => {
    const s = store();
    return Effect.gen(function* () {
      yield* s.run(
        event('Send', {}, { tags: tags({ 'plat-app': 'other', 'plat-stage': 'prod' }) }),
        // An older SDK's: its trace is all it tagged.
        event(
          'Send',
          {},
          {
            messageId: 'older',
            tags: { 'ses:configuration-set': ['demo--pr-3'], trace: ['0af7651916cd43dd8448eb211c80319c'] },
          },
        ),
        // Nobody's: sent with no stage's configuration set.
        event('Send', {}, { messageId: 'login', tags: {} }),
        event('Send', {}, { messageId: 'else', tags: tags({ 'ses:configuration-set': 'my-config-set' }) }),
        // Not one the rule hands over, or this keeps.
        event('Open', { open: {} }, { messageId: 'opened' }),
      );
      const messages = s.all().filter((i) => String(i.pk).startsWith('em#'));
      assert.deepStrictEqual(
        messages.map((m) => [m.pk, m.id]),
        [
          ['em#demo#pr-3', 'older'],
          ['em#demo#prod', ID],
        ],
      );
      assert.deepInclude(messages[0], { trace: '0af7651916cd43dd8448eb211c80319c', body: false });
      assert.notProperty(messages[0], 'sentBy');
    });
  });

  it.effect('fail the run, for its retry, when they can’t be read or written', () =>
    Effect.gen(function* () {
      const s = store();
      assert.isTrue(Exit.isFailure(yield* Effect.exit(s.run({ eventType: 'Send' }))));
      assert.lengthOf(s.all(), 0);
      const failing = memoryState({}, s.db, () => async () => {
        throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(recordEmailEvent(send).pipe(Effect.provide(failing)))));
    }),
  );
});

describe('a subject as the message has it', () => {
  it('is read back from the header’s encoded words', () => {
    assert.strictEqual(headerText('Your digest'), 'Your digest');
    assert.strictEqual(headerText('=?UTF-8?Q?Caf=C3=A9_is_open?='), 'Café is open');
    assert.strictEqual(headerText('=?utf-8?B?8J+ThCBOZXc=?= reply'), '📄 New reply');
    // Two words are one text, even cut inside a character.
    assert.strictEqual(headerText('=?UTF-8?Q?Caf=C3?=\r\n =?UTF-8?Q?=A9?='), 'Café');
    assert.strictEqual(headerText('=?ISO-8859-1?Q?Caf=E9?='), 'Café');
    assert.strictEqual(headerText('=?x-unknown?Q?hi?='), '=?x-unknown?Q?hi?=');
    assert.strictEqual(headerText('2 =? 3'), '2 =? 3');
  });
});
