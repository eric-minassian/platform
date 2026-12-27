/**
 * A session's replay in its page: the player in place over the journey, and on a phone a strip saying
 * what the replay is, which opens the player in a sheet over the page. The sheet's player stays once
 * it's opened, paused while the sheet is closed, so it opens as it was left.
 */
import { REPLAY_RETENTION_DAYS } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtOffset } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { GetReplay } from '../../queries/sessions.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { EmptyState, IconButton, Skeleton, SkeletonText, Status } from '../../ui/parts.ts';
import { PhoneSheet } from '../../ui/PhoneSheet.ts';
import { Recording } from '../replay/recording.ts';
import {
  fillStyle,
  frameStyle,
  HoldRoom,
  RecordedSize,
  ReplayChrome,
  ReplayMark,
  ReplayPage,
  ReplayPlayer,
  ReplaySeek,
} from '../replay/ReplayPlayer.ts';

/**
 * The replay's place while there's no player in it (loading, failed, gone), with the player's own
 * proportions and room, and its track and controls unseen, so the player takes exactly its place.
 */
const replayFrame = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  children: C,
  style: ReturnType<typeof frameStyle> | ReturnType<typeof fillStyle>,
  /** In a sheet, at the recording's proportions as the player will be (`fillStyle`). */
  fill = false,
) =>
  h.section
    .key('place')
    .class('replay')
    .attrs({ 'aria-label': 'Replay', 'data-fill': fill ? '' : undefined })
    .children(
      h.div
        .class('replay-window')
        .children(
          ReplayChrome(h, ''),
          h.div.class('replay-frame').style(style).onMount(HoldRoom({})).children(children),
        ),
      h.div.class('replay-track').attrs({ 'aria-hidden': 'true', 'data-disabled': '' }),
      h.div
        .class('replay-controls invisible')
        .attr('aria-hidden', 'true')
        .children(h.span.class('btn').attr('data-size', 's').children(Icon(h, 'play'))),
    );

/** The player's place while the session, or its recording, is read. */
export const ReplayLoading = <M>(h: Html.H<M>, recorded: RecordedSize | null) =>
  replayFrame(
    h,
    [Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')],
    frameStyle(recorded),
  );

/** In the replay's place, for a session that wasn't recorded: one line, so what there is comes first. */
export const NotRecorded = <M>(h: Html.H<M>) =>
  h.p
    .key('unrecorded')
    .class('ses-unrecorded')
    .children(Icon(h, 'video-off', 's'), 'This session wasn’t recorded');

export const SessionReplayEvents = UiSchema.TaggedEnum({
  Time: { ts: Schema.Finite },
  Recorded: { recorded: RecordedSize, recording: Recording },
});
const SessionReplayMessage = UiSchema.TaggedEnum({
  PlayedTo: { ts: Schema.Finite },
  Read: { recorded: RecordedSize, recording: Recording },
});

/** Reads the recording's chunks, then plays them; an expired one says so in the player's place. */
export const SessionReplay = Html.component({
  name: 'SessionReplay',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    sid: Schema.String,
    from: Schema.Finite,
    to: Schema.Finite,
    span: Schema.Struct({ start: Schema.Finite, end: Schema.Finite }),
    pages: Schema.Array(ReplayPage),
    marks: Schema.Array(ReplayMark),
    seek: Schema.NullOr(ReplaySeek),
    /** The recorded page's size as this browser last read it: its place's proportions until it's read. */
    recorded: Schema.NullOr(RecordedSize),
    /** In a sheet, at the recording's proportions (`ReplayPlayer`'s `fill`). */
    fill: Schema.Boolean,
    /** Off while its sheet is closed: the player pauses (`ReplayPlayer`'s `shown`). */
    shown: Schema.Boolean,
    utc: Schema.Boolean,
  }),
  model: Schema.Null,
  message: SessionReplayMessage,
  events: SessionReplayEvents,
  queries: {
    replay: {
      query: GetReplay,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        sid: props.sid,
        from: props.from,
        to: props.to,
      }),
      // Its links expire, so Back asks for new ones.
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: ($, message) =>
    SessionReplayMessage.match(message, {
      PlayedTo: ({ ts }) => $.emit(SessionReplayEvents.Time({ ts })),
      Read: ({ recorded, recording }) => $.emit(SessionReplayEvents.Recorded({ recorded, recording })),
    }),
  view: (h) => {
    const { fill, recorded } = h.props;
    const result = h.queries.replay;
    const style = fill ? fillStyle(recorded) : frameStyle(recorded);
    const cover = <R>(child: View.Content<typeof SessionReplayMessage.Type, R>) =>
      replayFrame(h, [h.div.class('replay-cover').children(child)], style, fill);
    const expired = () =>
      cover(
        EmptyState(h, {
          icon: 'video-off',
          title: 'The recording has expired',
          children: [`Recordings are kept for ${REPLAY_RETENTION_DAYS} days.`],
        }),
      );
    if (AsyncResult.isSuccess(result)) {
      return result.value.chunks.length === 0
        ? expired()
        : ReplayPlayer(h, {
            key: h.props.sid,
            props: {
              chunks: result.value.chunks,
              pages: h.props.pages,
              marks: h.props.marks,
              span: h.props.span,
              seek: h.props.seek,
              recorded,
              fill,
              shown: h.props.shown,
              utc: h.props.utc,
            },
            onEmit: {
              Time: ({ ts }) => SessionReplayMessage.PlayedTo({ ts }),
              Recorded: ({ width, height, recording }) =>
                SessionReplayMessage.Read({ recorded: { width, height }, recording }),
            },
          });
    }
    const failure = failureOf(result);
    if (failure === undefined) {
      return replayFrame(
        h,
        [Skeleton(h, 'absolute inset-0 rounded-none').attr('aria-busy', 'true')],
        style,
        fill,
      );
    }
    return failure.kind === 'not_found'
      ? expired()
      : cover(
          ErrorState(h, {
            key: 'replay-error',
            props: { title: 'Couldn’t load the replay', failure, inline: true },
          }),
        );
  },
});

/** The strip's own shape, for a phone, before the session says what's in it. */
export const ReplayStripLoading = <M>(h: Html.H<M>) =>
  h.div
    .key('strip')
    .class('ses-strip')
    .attr('aria-busy', 'true')
    .children(
      thumb(h),
      h.span
        .class('ses-strip-main')
        .children(
          h.span.children(SkeletonText(h, 'Replay 6:10')),
          h.span.children(SkeletonText(h, '6 pages · 12 events')),
          h.span.children(SkeletonText(h, 'From the start')),
        ),
    );

/** A small browser with Play on it: what the strip opens, not a picture of the recording. */
const thumb = <M>(h: Html.H<M>) =>
  h.span
    .class('ses-strip-thumb')
    .attr('aria-hidden', 'true')
    .children(
      h.span.class('ses-strip-bar').children(h.i(), h.i(), h.i()),
      h.span.class('ses-strip-play').children(Icon(h, 'play')),
    );

/** A phone's replay: the strip, and the sheet it opens. */
export const ReplaySheet = <M, R>(
  h: Html.H<M>,
  options: {
    readonly open: boolean;
    /** The sheet has been opened: its player stays. */
    readonly kept: boolean;
    /** The id of what opened it, where that wasn't the strip: focus goes back to it. */
    readonly opener: string | null;
    readonly duration: number;
    /** What went wrong in the visit, else how much of it there is. */
    readonly trouble: string | undefined;
    readonly extent: string;
    /** Where the replay was left: `0:12`, and the page it's on. */
    readonly at: { readonly offset: string; readonly path: string } | undefined;
    /** Who, when, and the page the replay is on: the sheet's title. */
    readonly who: string;
    readonly when: string;
    readonly path: string;
    readonly onOpen: M;
    readonly onClose: M;
    readonly player: () => View.Content<M, R>;
  },
) =>
  PhoneSheet(h, {
    key: 'sheet',
    open: options.open,
    onOpen: options.onOpen,
    onClose: options.onClose,
    keep: options.kept,
    opener: options.opener,
    class: 'ses-sheet',
    holds: (sheet) => [
      h.div
        .class('ses-sheet-head')
        .children(
          sheet
            .title(h.h2)
            .children(
              h.b.children(options.who),
              ` · ${options.when} · `,
              h.span.class('mono').children(options.path),
            ),
          sheet.close(IconButton(h, { icon: 'x', label: 'Close the replay', size: 's' })),
        ),
      options.kept ? options.player() : null,
    ],
    view: (sheet, panel) =>
      h.div.class('contents').children(
        sheet
          .trigger(
            h.button.class('ses-strip').attrs({
              id: 'replay',
              type: 'button',
              'aria-label': `Play the replay, ${fmtOffset(options.duration)}`,
            }),
          )
          .children(
            thumb(h),
            h.span
              .class('ses-strip-main')
              .children(
                h.span.children(
                  h.b.children('Replay'),
                  ' ',
                  h.span.class('ses-strip-quiet tabular').children(fmtOffset(options.duration)),
                ),
                options.trouble === undefined
                  ? h.span.class('ses-strip-quiet').children(options.extent)
                  : Status(h, 'bad', options.trouble),
                h.span
                  .class('ses-strip-quiet ses-strip-at tabular')
                  .children(
                    options.at === undefined
                      ? 'From the start'
                      : [`At ${options.at.offset} on `, h.span.class('mono').children(options.at.path)],
                  ),
              ),
          ),
        panel,
      ),
  });
