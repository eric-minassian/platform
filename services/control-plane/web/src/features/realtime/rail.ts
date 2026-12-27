/**
 * What's beside a channel's messages: how much was published over the range and by what, and the code
 * that subscribes to it. The figures are the calls the stage's own code reported; AppSync has none of
 * its own by channel, nor who is connected.
 */
import { PROD_STAGE, type UsesResponse } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { fmtRate, type Publishing, publishingTo } from '#domain/channels';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, momentFormat } from '#domain/format';
import { countedMinutes } from '#domain/uses';
import { type Here, nodeHref } from '../../links.ts';
import { Code } from '../../ui/Code.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, heldRoom, HoldsBoxes, HoldsHeights, Slots } from '../../ui/held.ts';
import { NodeName } from '../../ui/NodeName.ts';
import { SkeletonText } from '../../ui/parts.ts';

/** How much was published, and what published it. */
export const Published = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly channel: string;
    /** The pattern it's under, when that isn't itself: calls are counted for all of it. */
    readonly under: string | undefined;
    readonly uses: AsyncResult.AsyncResult<UsesResponse, ApiFailure>;
    /** The range the figures are over: "last 24 hours". */
    readonly range: string;
    readonly utc: boolean;
  },
) => {
  const { uses } = options;
  const held = `channel-figures:${options.app}/${options.here.stage ?? PROD_STAGE}/${options.channel}`;
  const read = AsyncResult.isSuccess(uses) ? publishingTo(options.channel, uses.value) : undefined;
  const failure = failureOf(uses);
  const since =
    AsyncResult.isSuccess(uses) && uses.value.sdk.since !== undefined
      ? `since ${momentFormat(options.utc, 'minute')(uses.value.sdk.since)}`
      : undefined;
  const uncounted = AsyncResult.isSuccess(uses) && countedMinutes(uses.value) === 0;
  const range = uncounted ? options.range : (since ?? options.range);
  return h.section
    .class('rt-section')
    .attr('aria-label', 'Published')
    .style(heldRoom(held, awaited(uses)))
    .onMount(HoldsHeights({ key: held, reading: read === undefined }))
    .children(
      h.div
        .class('rt-title')
        .children(
          h.h2.class('section-title').children('Published'),
          options.under === undefined
            ? h.span.class('t-secondary').children(range)
            : h.span
                .class('t-secondary')
                .children('All of ', h.span.class('mono').children(options.under), ` · ${range}`),
        ),
      uncounted
        ? h.p
            .key('uncounted')
            .class('t-secondary')
            .children(`Publishing is counted ${since ?? ''}.`)
        : read === undefined && failure !== undefined
          ? ErrorState(h, {
              key: 'published-failed',
              props: { title: 'Couldn’t load what publishes to it', failure, inline: true, flush: true },
            })
          : h.div
              .key('figures')
              .class('rt-figures')
              .attr('aria-busy', read === undefined ? 'true' : undefined)
              .onMount(HoldsBoxes({ key: held, like: 'channel-figures', reading: read === undefined }))
              .children(
                Slots(h, {
                  key: held,
                  like: 'channel-figures',
                  items: figures(h, read),
                  usual: ['0.0 a minute', '000 in all', '0 failed', '0ms each'],
                }),
              ),
      read === undefined
        ? failure === undefined
          ? h.div.key('reading').class('rt-from-wait').children(SkeletonText(h, 'PUT /api/items/:id'))
          : null
        : uncounted
          ? null
          : read.from.length === 0
            ? h.p
                .key('none')
                .class('rt-from-wait t-secondary')
                .children('Nothing published to it in this range.')
            : h.ul
                .key('from')
                .class('rt-from')
                .attr('aria-label', 'Published by')
                .children(
                  read.from.map((use) => {
                    const href = nodeHref(options.app, options.here, use.from);
                    return h.li
                      .key(`${use.from}>${use.to}`)
                      .children(
                        href === undefined
                          ? NodeName(h, use.from)
                          : h.a.class('rt-from-name').attr('href', href).children(NodeName(h, use.from)),
                        h.span
                          .class('tabular t-secondary')
                          .children(
                            fmtNum(use.calls),
                            use.errors > 0
                              ? h.span.attr('data-tone', 'bad').children(` · ${fmtNum(use.errors)} failed`)
                              : null,
                          ),
                      );
                  }),
                ),
    );
};

const figures = <M>(h: Html.H<M>, read: Publishing | undefined) => {
  const figure = (value: string, words: string) =>
    h.span.children(h.b.class('tabular').children(value), ` ${words}`);
  return read === undefined
    ? [undefined, undefined, undefined, undefined]
    : [
        figure(fmtRate(read.perMinute), 'a minute'),
        figure(fmtNum(read.calls), 'in all'),
        figure(fmtNum(read.errors), 'failed'),
        figure(read.calls === 0 ? '—' : fmtMs(read.ms / read.calls), 'each'),
      ];
};

/** The page's code that hears it: a channel's own events, decoded by the schema it's declared with. */
export const subscribeCode = (channel: string, schema: string | undefined): string =>
  [
    "import { Stream } from 'effect';",
    'import { RealtimeClient }',
    "  from '@ericminassian/platform/client';",
    '',
    'RealtimeClient',
    `  .subscribe('${channel}', ${schema ?? 'Event'})`,
    '  .pipe(Stream.runForEach(draw));',
  ].join('\n');

export const Subscribe = <M>(
  h: Html.H<M>,
  options: {
    readonly channel: string;
    /** The app's name for the schema of its events. */
    readonly schema: string | undefined;
    /** Who may; undefined while it's read, null when it couldn't be. */
    readonly who: 'public' | 'signed-in' | null | undefined;
  },
) => {
  const code = subscribeCode(options.channel, options.schema);
  return h.section
    .class('rt-section')
    .attr('aria-label', 'Subscribe')
    .children(
      h.div
        .class('rt-title')
        .children(
          h.h2.class('section-title').children('Subscribe'),
          CopyButton(h, { key: 'copy', props: { text: code, what: 'the code', size: 'xs', quiet: true } }),
        ),
      Code(h, { text: code, language: 'ts', wrap: true, label: 'How a page subscribes' }),
      options.who === null
        ? null
        : h.p
            .class('t-secondary')
            .children(
              options.who === undefined
                ? SkeletonText(h, 'Users signed in to the app can subscribe.')
                : options.who === 'signed-in'
                  ? 'Users signed in to the app can subscribe.'
                  : 'Anyone can subscribe.',
            ),
    );
};
