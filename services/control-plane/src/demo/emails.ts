/**
 * What inbox sends: a message for each run of its `send` queue and the weekly digest to its
 * subscribers, as functions of time like the rest of the demo, so the Email page's figures count
 * the messages it lists.
 */
import { type EmailBodyResponse, type SentEmail, telemetryKeys } from '@ericminassian/platform-core';
import { cronRuns, type DemoApp, deploymentsOf, noise, nowMinute, T0 } from './data.ts';
import { SUBSCRIBERS } from './documents.ts';
import { confirmsAt, runsAt, threadOf } from './jobs.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export const EMAIL_FROM = 'Inbox <inbox@mail.example.com>';

/** When inbox's config last changed to keep bodies: messages before have none. */
const bodiesSince = () => Date.parse(deploymentsOf('inbox', 'prod')[0]!.finishedAt!);

/** The last two weekly digests that are at least an hour old, newest first. */
const [lastDigest, digestBefore] = cronRuns('0 8 * * 1', T0 - 15 * DAY, T0 - 60 * MIN).toReversed();

/** The addresses mail no longer goes to, each since the digest that bounced or was complained about. */
export const SUPPRESSED = [
  { address: 'k.wright@example.com', reason: 'complaint' as const, since: iso(lastDigest! + 59 * MIN) },
  { address: 'bounced@example.net', reason: 'bounce' as const, since: iso(digestBefore! + MIN) },
];

/** SES's message ids: a time, then random parts. */
const messageId = (at: number, n: number) =>
  `0100${at.toString(16)}-${Math.floor(noise(at, 701 + n) * 0xffffffff)
    .toString(16)
    .padStart(8, '0')}-${n.toString(16).padStart(4, '0')}-000000`;

type Event = SentEmail['events'][number];

/** What became of a message to `to` sent at `at`. */
function eventsOf(to: string, at: number, n: number): Event[] {
  const event = (type: Event['type'], ms: number, detail?: string): Event => ({
    type,
    ts: iso(at + ms),
    ...(detail ? { detail } : {}),
  });
  const sent = event('sent', 0);
  if (to === 'bounced@example.net')
    return [sent, event('bounced', 1_900, 'smtp; 550 5.1.1 The email account does not exist')];
  const delivered = event('delivered', 1_000 + Math.floor(noise(at, 711 + n) * 2_500), 'smtp; 250 2.0.0 OK');
  if (to === 'k.wright@example.com') return [sent, delivered, event('complained', 58 * MIN, 'abuse')];
  const luck = noise(at, 712 + n);
  if (luck < 0.015) return [sent, event('bounced', 2_100, 'smtp; 552 5.2.2 The recipient’s mailbox is full')];
  if (luck < 0.035) {
    const delayed = event('delayed', 5 * MIN, 'smtp; 451 4.7.1 Greylisted, try again later');
    return [sent, delayed, event('delivered', 21 * MIN, 'smtp; 250 2.0.0 OK')];
  }
  return [sent, delivered];
}

function messageOf(
  o: Pick<SentEmail, 'to' | 'subject' | 'tag' | 'sentBy' | 'trace'>,
  at: number,
  n: number,
): SentEmail {
  // Only what has happened by now.
  const events = eventsOf(o.to, at, n).filter((e) => Date.parse(e.ts) <= Date.now());
  return {
    id: messageId(at, n),
    ts: iso(at),
    ...o,
    status: events.at(-1)?.type ?? 'sent',
    events,
    from: EMAIL_FROM,
    bytes: Math.round((o.tag === 'digest' ? 34_000 : 9_200) * (0.9 + 0.2 * noise(at, 713 + n))),
    body: at >= bodiesSince(),
  };
}

const weekday = (at: number) =>
  new Date(at).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

/** A minute's messages, oldest first. */
function sentAt(app: DemoApp, stage: string, minute: number): SentEmail[] {
  return runsAt(app, stage, minute)
    .flatMap((run): SentEmail[] => {
      const { at, trace } = run;
      if (run.name === 'send') {
        const confirm = confirmsAt(at);
        const reader = SUBSCRIBERS[2 + Math.floor(noise(at, 722) * (SUBSCRIBERS.length - 2))]!;
        const subjects = ['the reading list for January', 'what should we read next?', 'a correction'];
        const subject = subjects[Math.floor(noise(at, 723) * subjects.length)]!;
        return [
          messageOf(
            {
              to: confirm ? reader.email : 'demo@example.com',
              subject: confirm ? 'Confirm your subscription' : `New reply: “Re: ${subject}”`,
              tag: confirm ? 'confirm-email' : 'reply-received',
              sentBy: 'queue:send',
              trace,
            },
            at,
            0,
          ),
        ];
      }
      if (run.name !== 'weekly-digest') return [];
      const to = SUBSCRIBERS.filter(
        (s) =>
          s.status === 'active' &&
          Date.parse(s.subscribedAt) < at &&
          !SUPPRESSED.some((x) => x.address === s.email && Date.parse(x.since) < at),
      );
      return to.map((s, i) =>
        messageOf(
          {
            to: s.email,
            subject: `The digest · ${weekday(at)}`,
            tag: 'digest',
            sentBy: 'cron:weekly-digest',
            trace,
          },
          at + i * 240,
          i + 1,
        ),
      );
    })
    .toSorted((a, b) => a.ts.localeCompare(b.ts));
}

/** Whole days' messages, which never change once they're over but for a late event. */
const days = new Map<string, SentEmail[]>();

/** What a stage sent from `from` to `to` (up to now), oldest first. */
export function messagesIn(app: DemoApp, stage: string, from: number, to: number): SentEmail[] {
  if (!app.email) return [];
  const out: SentEmail[] = [];
  const now = nowMinute() + MIN;
  for (let day = Math.floor(from / DAY) * DAY; day < Math.min(to, now); day += DAY) {
    const over = day + DAY < now - 2 * 60 * MIN;
    const key = `${app.record.name}/${stage}/${day}`;
    let sent = days.get(key);
    if (!sent) {
      sent = [];
      for (let m = day; m < Math.min(day + DAY, now); m += MIN) sent.push(...sentAt(app, stage, m));
      if (over) days.set(key, sent);
    }
    out.push(...sent);
  }
  const [first, last] = [iso(from), iso(to)];
  return out.filter((m) => m.ts >= first && m.ts < last);
}

/** A sent message by its id, which starts with when it was sent. */
export function messageById(app: DemoApp, stage: string, id: string): SentEmail | undefined {
  const at = Number.parseInt(id.slice(4, id.indexOf('-')), 16);
  return Number.isFinite(at) ? messagesIn(app, stage, at, at + 1).find((m) => m.id === id) : undefined;
}

/** A message as the worker keeps it in the telemetry table. */
export const messageRow = (app: DemoApp, stage: string, m: SentEmail) => ({
  pk: telemetryKeys.emailMessages(app.record.name, stage),
  sk: `${m.ts}#${m.id}`,
  ...m,
});

/** A kept body, as `Email.send` was given it. */
export function bodyOf(m: SentEmail): EmailBodyResponse {
  const at = Date.parse(m.ts);
  const paragraphs =
    m.tag === 'digest'
      ? [
          'This week’s replies and what people are reading.',
          '1. The hidden cost of retries',
          '2. How RSS quietly survived',
        ]
      : m.tag === 'confirm-email'
        ? [
            'Someone, probably you, asked for the weekly digest at this address.',
            'Confirm: https://inbox.example.com/confirm',
          ]
        : [
            'There is a new reply in one of your threads.',
            `Read it: https://inbox.example.com/threads/${threadOf(at)}`,
          ];
  const styled = (text: string) =>
    `<p style="margin:0 0 16px;font:16px/1.5 system-ui,sans-serif;color:#222">${text.replace(/https:\S+/, (url) => `<a href="${url}" style="color:#0b57d0">${url}</a>`)}</p>`;
  return {
    text: [m.subject, '', ...paragraphs].join('\n'),
    html: `<!doctype html><html><body style="margin:0;padding:32px;background:#f6f6f4"><div style="max-width:560px;margin:auto;padding:32px;background:#fff;border-radius:8px"><h1 style="margin:0 0 16px;font:600 20px/1.3 system-ui,sans-serif;color:#111">${m.subject}</h1>${paragraphs.map(styled).join('')}</div></body></html>`,
  };
}
