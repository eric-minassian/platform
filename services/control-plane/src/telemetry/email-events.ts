/**
 * What became of each message a stage sent: the worker's `EMAIL_EVENT_JOB`, one run per event SES
 * publishes about one (foundation/src/stack.ts), merges it into the message's row
 * (`telemetryKeys.emailMessages`), which the console lists.
 *
 * Every event carries the whole message (its id, time, addresses, subject and tags), so whichever
 * arrives first makes the row, and any order, twice, or several at once end in the same one: SES and
 * EventBridge promise none of them.
 */
import {
  APP_NAME_PATTERN,
  decodeEmailTags,
  EMAIL_MESSAGE_DAYS,
  type EmailEventType,
  SentEmail,
  STAGE_NAME_PATTERN,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Effect, Option, Schedule, Schema } from 'effect';
import { type Row, TelemetryTable } from '../repos/telemetry.ts';

const optional = Schema.optional;
const Recipient = Schema.Struct({
  status: optional(Schema.String),
  diagnosticCode: optional(Schema.String),
});

/** An event's `detail`, as far as a message's row goes. */
const SesEvent = Schema.Struct({
  eventType: Schema.String,
  mail: Schema.Struct({
    messageId: Schema.String,
    /** When it was sent. */
    timestamp: Schema.String,
    source: optional(Schema.String),
    destination: optional(Schema.Array(Schema.String)),
    commonHeaders: optional(
      Schema.Struct({ subject: optional(Schema.String), from: optional(Schema.Array(Schema.String)) }),
    ),
    tags: optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  }),
  delivery: optional(
    Schema.Struct({ timestamp: optional(Schema.String), smtpResponse: optional(Schema.String) }),
  ),
  deliveryDelay: optional(
    Schema.Struct({
      timestamp: optional(Schema.String),
      delayType: optional(Schema.String),
      delayedRecipients: optional(Schema.Array(Recipient)),
    }),
  ),
  bounce: optional(
    Schema.Struct({
      timestamp: optional(Schema.String),
      bounceType: optional(Schema.String),
      bounceSubType: optional(Schema.String),
      bouncedRecipients: optional(Schema.Array(Recipient)),
    }),
  ),
  complaint: optional(
    Schema.Struct({
      timestamp: optional(Schema.String),
      complaintFeedbackType: optional(Schema.NullOr(Schema.String)),
      complaintSubType: optional(Schema.NullOr(Schema.String)),
    }),
  ),
  reject: optional(Schema.Struct({ reason: optional(Schema.String) })),
});
export type SesEvent = typeof SesEvent.Type;

/** Characters of a server's answer an event keeps. */
const DETAIL_CHARS = 300;
/** Events a message's row keeps: 50 recipients' deliveries, and as many delays or bounces. */
const EVENTS_MAX = 100;

/**
 * How much each says about what became of a message: its status only moves up, whatever order its
 * events come in. A soft bounce ranks below a delivery, as it's also what an out-of-office reply to
 * a delivered message comes back as.
 */
const RANK = { sent: 0, delayed: 1, softBounce: 2, delivered: 3, rejected: 4, bounced: 4, complained: 5 };

/** What an event says: the row's event, and its rank. */
interface Said {
  readonly event: SentEmail['events'][number];
  readonly rank: number;
}

const iso = (time: string | undefined): string | undefined => {
  const ms = Date.parse(time ?? '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

const joined = (...parts: ReadonlyArray<string | null | undefined>) => parts.filter(Boolean).join(', ');

/** An event as the row keeps it; undefined for a kind it doesn't (clicks), and for an automatic reply. */
function saidBy(e: SesEvent, sentAt: string): Said | undefined {
  const said = (type: EmailEventType, rank: number, time?: string, detail?: string): Said => ({
    event: {
      type,
      ts: iso(time) ?? sentAt,
      ...(detail ? { detail: detail.slice(0, DETAIL_CHARS) } : {}),
    },
    rank,
  });
  switch (e.eventType) {
    case 'Send':
      return said('sent', RANK.sent);
    case 'Delivery':
      return said('delivered', RANK.delivered, e.delivery?.timestamp, e.delivery?.smtpResponse);
    case 'DeliveryDelay': {
      const d = e.deliveryDelay;
      const code = d?.delayedRecipients?.find((r) => r.diagnosticCode)?.diagnosticCode;
      return said('delayed', RANK.delayed, d?.timestamp, code ?? d?.delayType);
    }
    case 'Bounce': {
      const b = e.bounce;
      if (b?.bounceSubType === 'AutoReply') return undefined;
      const code = b?.bouncedRecipients?.find((r) => r.diagnosticCode)?.diagnosticCode;
      return said(
        'bounced',
        b?.bounceType === 'Transient' ? RANK.softBounce : RANK.bounced,
        b?.timestamp,
        code ?? joined(b?.bounceType, b?.bounceSubType),
      );
    }
    case 'Complaint': {
      const c = e.complaint;
      return said(
        'complained',
        RANK.complained,
        c?.timestamp,
        joined(c?.complaintFeedbackType, c?.complaintSubType),
      );
    }
    case 'Reject':
      return said('rejected', RANK.rejected, undefined, e.reject?.reason);
    default:
      return undefined;
  }
}

/**
 * A header's text: SES hands the subject on as the message has it, and one with more than ASCII in it
 * is encoded (RFC 2047, `=?UTF-8?Q?Caf=C3=A9?=`). A charset this can't read stays as it is.
 */
export function headerText(value: string): string {
  return (
    value
      // Whitespace between two encoded words only separates them.
      .replace(/(\?=)\s+(?==\?)/g, '$1')
      .replace(/(?:=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)+/g, (run) => {
        const words = [...run.matchAll(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g)];
        // Adjacent words of one charset are one text: a long one can be cut inside a character.
        const texts: Array<{ charset: string; bytes: Buffer[] }> = [];
        for (const [, charset = '', encoding = '', text = ''] of words) {
          const bytes =
            encoding.toUpperCase() === 'B'
              ? Buffer.from(text, 'base64')
              : Buffer.from(
                  text
                    .replaceAll('_', ' ')
                    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
                      String.fromCharCode(Number.parseInt(hex, 16)),
                    ),
                  'latin1',
                );
          const last = texts.at(-1);
          if (last?.charset === charset.toLowerCase()) last.bytes.push(bytes);
          else texts.push({ charset: charset.toLowerCase(), bytes: [bytes] });
        }
        try {
          return texts.map((t) => new TextDecoder(t.charset).decode(Buffer.concat(t.bytes))).join('');
        } catch {
          return run;
        }
      })
  );
}

/** The stage whose configuration set sent the message, which SES says itself: no app can claim another's. */
function senderOf(tags: Readonly<Record<string, ReadonlyArray<string>>>) {
  const [app = '', stage = '', ...rest] = (tags['ses:configuration-set']?.[0] ?? '').split('--');
  return rest.length === 0 && APP_NAME_PATTERN.test(app) && STAGE_NAME_PATTERN.test(stage)
    ? { app, stage }
    : undefined;
}

/** A message's row: what the console lists, and what the next event needs. */
export const MessageRow = Schema.Struct({
  ...SentEmail.fields,
  /** Its status' (`RANK`). */
  rank: Schema.Finite,
  /** Counts its writes: one that read an older row is made again. */
  v: Schema.Finite,
});
export type MessageRow = typeof MessageRow.Type;

/**
 * An event about a stage's message, read (pure): undefined when it's no stage's, or says nothing the row
 * keeps.
 */
export function messageEvent(e: SesEvent) {
  const { mail } = e;
  const tags = mail.tags ?? {};
  const sender = senderOf(tags);
  const ts = iso(mail.timestamp);
  const said = ts === undefined ? undefined : saidBy(e, ts);
  if (!sender || ts === undefined || !said) return undefined;
  const { app, stage } = sender;
  const sent = decodeEmailTags(tags);
  const message = {
    id: mail.messageId,
    ts,
    to: (mail.destination ?? []).join(', '),
    subject: headerText(mail.commonHeaders?.subject ?? ''),
    ...(sent.tag ? { tag: sent.tag } : {}),
    ...((mail.commonHeaders?.from?.[0] ?? mail.source)
      ? { from: headerText(mail.commonHeaders?.from?.[0] ?? mail.source ?? '') }
      : {}),
    ...(sent.bytes ? { bytes: sent.bytes } : {}),
    ...(sent.by ? { sentBy: sent.by } : {}),
    ...(sent.trace ? { trace: sent.trace } : {}),
    body: sent.kept === true,
  };
  return { app, stage, message, said };
}

const sameEvent = (a: Said['event'], b: Said['event']) =>
  a.type === b.type && a.ts === b.ts && a.detail === b.detail;

/** A message's row with an event in it (pure); the same row when it has it already. */
export function withEvent(
  row: MessageRow | undefined,
  { message, said }: Pick<NonNullable<ReturnType<typeof messageEvent>>, 'message' | 'said'>,
): MessageRow {
  if (row?.events.some((e) => sameEvent(e, said.event))) return row;
  const events = [...(row?.events ?? []), said.event];
  const up = !row || said.rank > row.rank;
  return {
    ...message,
    status: up ? said.event.type : row.status,
    rank: up ? said.rank : row.rank,
    // Sent first: what it's sent at is every message's earliest event, whenever SES says so.
    events: (row && row.events.length >= EVENTS_MAX ? row.events : events).toSorted((a, b) =>
      a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : Number(b.type === 'sent') - Number(a.type === 'sent'),
    ),
    v: (row?.v ?? 0) + 1,
  };
}

/** Merges an SES event (its `detail`) into its message's row. */
export const recordEmailEvent = Effect.fn('recordEmailEvent')(function* (detail: unknown) {
  const event = messageEvent(yield* Schema.decodeUnknownEffect(SesEvent)(detail));
  if (!event) return;
  const telemetry = yield* TelemetryTable;
  const { app, stage, message } = event;
  const key = { pk: telemetryKeys.emailMessages(app, stage), sk: `${message.ts}#${message.id}` };
  const ttl = Math.floor(Date.parse(message.ts) / 1000) + EMAIL_MESSAGE_DAYS * 86_400;

  const merge = Effect.gen(function* () {
    const read = Option.getOrUndefined(
      yield* telemetry.get(MessageRow, key.pk, key.sk, { consistent: true }),
    );
    const next = withEvent(read, event);
    if (next === read) return;
    // Before the row, so a message that's listed can be found by its id even if this run ends here.
    if (!read)
      yield* telemetry.put({
        Item: { pk: telemetryKeys.emailMessage(message.id), sk: '-', app, stage, row: key.sk, ttl },
      });
    const Item: Row = { ...key, ...next, ttl };
    yield* telemetry.put({
      Item,
      ConditionExpression: read ? '#v = :v' : 'attribute_not_exists(pk)',
      ...(read
        ? { ExpressionAttributeNames: { '#v': 'v' }, ExpressionAttributeValues: { ':v': read.v } }
        : {}),
    });
  });
  // Two events of one message at once: the one that lost reads the row again. After that Lambda
  // retries the run, and then it's a dead letter.
  yield* merge.pipe(
    Effect.retry({
      while: (e) => e._tag === 'ConditionFailed',
      schedule: Schedule.jittered(Schedule.exponential('50 millis')),
      times: 6,
    }),
  );
});
