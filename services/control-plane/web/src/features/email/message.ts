/**
 * One sent message, in its inspector: what went wrong with it, what SES said of it and when, what
 * sent it, and its body as the recipient got it where the app keeps bodies.
 */
import type { EmailBodyResponse, SentEmail } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtBytes, fmtSpan, listMomentFormat } from '#domain/format';
import { timeFormat } from '#domain/time';
import { emailHref, type Here, nodeHref, traceHref } from '../../links.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { NodeName } from '../../ui/NodeName.ts';
import { KeyValues, Skeleton, WithCode } from '../../ui/parts.ts';
import { EmailFrame, FRAME_MAX_CHARS, framedHtml, framedText, hasRemoteImages } from './frame.ts';
import { answerOf, DELIVERY, reasonOf } from './words.ts';

interface Detail {
  readonly app: AppName;
  readonly here: Here;
  readonly utc: boolean;
  readonly message: SentEmail;
  /** Its recipient is on the suppression list. */
  readonly listed: boolean;
  readonly body: AsyncResult.AsyncResult<EmailBodyResponse, ApiFailure>;
}

export const MessageDetail = <M>(h: Html.H<M>, detail: Detail) => {
  const { app, here, message } = detail;
  const by = message.sentBy;
  const byHref = by === undefined ? undefined : nodeHref(app, here, by);
  return h.div
    .key(message.id)
    .class('mail-message')
    .children(
      h.p.class('mail-to').children(h.span.class('t-secondary').children('To '), message.to),
      callout(h, detail),
      timeline(h, detail),
      KeyValues(h, [
        ['From', message.from],
        ['Template', message.tag === undefined ? undefined : h.span.class('mono').children(message.tag)],
        [
          'Sent by',
          by === undefined
            ? undefined
            : byHref === undefined
              ? NodeName(h, by)
              : h.a.class('mail-by').attr('href', byHref).children(NodeName(h, by)),
        ],
        [
          'Trace',
          message.trace === undefined
            ? undefined
            : h.a
                .class('link mono')
                .attrs({
                  href: traceHref(app, here, message.trace, Date.parse(message.ts)),
                  title: message.trace,
                })
                .children(message.trace.slice(0, 8)),
        ],
        [
          'Message ID',
          h.span.class('mail-id').children(
            h.span.class('mono truncate').attr('title', message.id).children(message.id),
            CopyButton(h, {
              key: 'copy-id',
              props: { text: message.id, what: 'message ID', size: 's', quiet: true },
            }),
          ),
        ],
        ['Size', message.bytes === undefined ? undefined : fmtBytes(message.bytes)],
      ]),
      preview(h, detail),
    );
};

/** What went wrong, and what follows from it. */
const callout = <M>(h: Html.H<M>, { app, here, utc, message, listed }: Detail) => {
  const { word, tone } = DELIVERY[message.status];
  if (tone === undefined) return null;
  const clock = timeFormat(utc, { hour: '2-digit', minute: '2-digit' });
  const at = message.events.findLast((e) => e.type === message.status)?.ts;
  const reason = reasonOf(message);
  return h.div.class('mail-callout').children(
    h.span.class('status-dot').attr('data-tone', tone),
    h.div.children(
      message.status === 'complained'
        ? [h.b.children('Marked as spam'), ` by the recipient${at === undefined ? '' : ` at ${clock(at)}`}.`]
        : [
            h.b.children(`${word}.`),
            message.status === 'delayed'
              ? ' The receiving server hasn’t taken it yet; SES keeps trying.'
              : null,
            reason === undefined ? null : ` ${reason}`,
          ],
      listed
        ? [
            ' The address is on the suppression list, so the app can’t mail it.',
            h.div.class('mail-callout-links').children(
              h.a
                .class('btn')
                .attrs({ 'data-size': 'xs', href: emailHref(app, here, { tab: 'suppressed' }) })
                .children('Suppression list'),
            ),
          ]
        : null,
    ),
  );
};

/** Each thing SES said of it, when, and how long after it was sent. */
const timeline = <M>(h: Html.H<M>, { utc, message }: Detail) => {
  const time = timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const moment = listMomentFormat(utc);
  const start = Date.parse(message.events[0]?.ts ?? message.ts);
  return h.ol
    .class('mail-timeline')
    .attr('aria-label', 'Delivery')
    .children(
      message.events.map((event, i) => {
        const { word, tone } = DELIVERY[event.type];
        return h.li
          .key(`${event.type}:${event.ts}:${i}`)
          .attr('data-tone', tone)
          .children(
            h.span.class('mail-timeline-what').children(word),
            h.time
              .class('tabular')
              .attrs({ datetime: event.ts, title: moment(event.ts).full })
              .children(time(event.ts)),
            h.span
              .class('t-secondary tabular truncate')
              .attr('title', answerOf(event.detail))
              .children(i === 0 ? null : `+${fmtSpan(Date.parse(event.ts) - start)}`),
          );
      }),
    );
};

/** Its body, where there is one, and why not where there isn't. */
const preview = <M>(h: Html.H<M>, { message, body: result }: Detail) => {
  const body = AsyncResult.isSuccess(result) ? result.value : undefined;
  const failure = failureOf(result);
  const lost =
    !message.body ||
    failure?.status === 404 ||
    (body !== undefined && body.html === undefined && body.text === undefined);
  const text = body?.html ?? body?.text ?? '';
  return h.section
    .class('mail-preview')
    .attr('aria-label', 'Preview')
    .children(
      h.h3.class('insp-heading').children('Preview'),
      lost
        ? h.p
            .key('lost')
            .class('t-secondary')
            .children(
              ...WithCode(
                h,
                'The body wasn’t kept. With `email.keepBodies` in `plat.config.ts`, each is kept for 30 days.',
              ),
            )
        : failure !== undefined && body === undefined
          ? ErrorState(h, {
              key: 'failed',
              props: { title: 'Couldn’t load the body', failure, inline: true, flush: true },
            })
          : text.length > FRAME_MAX_CHARS
            ? h.p
                .key('large')
                .class('t-secondary')
                .children(`The body is ${fmtBytes(text.length)}, too large to preview.`)
            : h.figure
                .key('figure')
                .class('mail-figure')
                .attr('aria-busy', body === undefined ? 'true' : undefined)
                .children(
                  h.figcaption.children(
                    h.span.class('truncate').children('Rendered for ', h.b.children(message.to)),
                    body?.html !== undefined && hasRemoteImages(body.html)
                      ? h.span.class('mail-blocked').children('Remote images blocked')
                      : null,
                  ),
                  body === undefined
                    ? h.div.key('reading').class('mail-frame').children(Skeleton(h, 'h-full w-full'))
                    : EmailFrame(h, {
                        title: `The message as sent to ${message.to}`,
                        document: body.html === undefined ? framedText(text) : framedHtml(text),
                      }).key(message.id),
                ),
    );
};
