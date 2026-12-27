/**
 * How a sent message fared, in words, a tone and a line of steps. Only what didn't arrive carries a
 * colour: a bounce, a delay or a refusal is amber, a complaint red. SES's answers read as the
 * receiving server gave them, without the protocol's own prefix.
 */
import type { EmailEventType, SentEmail } from '@ericminassian/platform-core';
import { absurd } from 'effect';

export const DELIVERY: Readonly<
  Record<EmailEventType, { readonly word: string; readonly tone: 'warn' | 'bad' | undefined }>
> = {
  sent: { word: 'Sent', tone: undefined },
  delivered: { word: 'Delivered', tone: undefined },
  delayed: { word: 'Delayed', tone: 'warn' },
  bounced: { word: 'Bounced', tone: 'warn' },
  complained: { word: 'Complained', tone: 'bad' },
  rejected: { word: 'Not sent', tone: 'warn' },
};

export interface Step {
  readonly type: EmailEventType;
  readonly reached: boolean;
}

/** The steps a message goes through to where it got, or was headed: sent, delivered, and what went wrong. */
export const stepsOf = ({ status }: Pick<SentEmail, 'status'>): ReadonlyArray<Step> => {
  const reached = (...types: ReadonlyArray<EmailEventType>) =>
    types.map((type): Step => ({ type, reached: true }));
  switch (status) {
    case 'sent':
      return [...reached('sent'), { type: 'delivered', reached: false }];
    case 'delayed':
      return [...reached('sent', 'delayed'), { type: 'delivered', reached: false }];
    case 'delivered':
      return reached('sent', 'delivered');
    case 'bounced':
      return reached('sent', 'bounced');
    case 'complained':
      return reached('sent', 'delivered', 'complained');
    case 'rejected':
      return reached('rejected');
    default:
      return absurd<never>(status);
  }
};

/** What the receiving server said: "smtp; 550 5.1.1 No such user" without the "smtp;". */
export const answerOf = (detail: string | undefined): string | undefined =>
  detail?.replace(/^(smtp|x-[\w-]+)\s*;\s*/i, '').trim() || undefined;

/** The answer behind how it ended: the last event of that kind that has one. */
export const reasonOf = (message: Pick<SentEmail, 'status' | 'events'>): string | undefined =>
  answerOf(message.events.findLast((e) => e.type === message.status && e.detail !== undefined)?.detail);
