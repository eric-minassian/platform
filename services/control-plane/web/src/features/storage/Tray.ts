/**
 * A store's uploads as they run, over its page's corner: each file's progress, and what to do about one that
 * failed.
 */
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { counted, fmtBytes, fmtCount } from '#domain/format';
import { activityHref, Here } from '../../links.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, IconButton, QuietLink, StagePill } from '../../ui/parts.ts';
import { heldThumb } from './reviews.ts';
import { CloseUpload, Place, type Sending, StopUpload, Upload, UploadAgain, whereTo } from './uploads.ts';

const TrayMessage = UiSchema.TaggedEnum({
  ClickedAgain: { upload: Schema.String },
  /** Replace, on a file whose name was taken meanwhile: the page has it reviewed where that's due. */
  AskedReplace: { upload: Schema.String, file: Schema.String },
  ClickedStop: { upload: Schema.String },
  ClickedClose: { upload: Schema.String },
});
type H = Html.H<typeof TrayMessage.Type>;

/** What says where an upload goes, by the upload's id. */
export const trayTitleId = (upload: string) => `store-tray-${upload}`;

export const TrayEvents = UiSchema.TaggedEnum({
  AskedReplace: { upload: Schema.String, file: Schema.String },
});

export const Tray = Html.component({
  name: 'Tray',
  props: Schema.Struct({ place: Place, here: Here, uploads: Schema.Array(Upload) }),
  model: Schema.Null,
  message: TrayMessage,
  events: TrayEvents,
}).make({
  init: () => null,
  update: ($, message) => {
    const { place } = $.props;
    return TrayMessage.match(message, {
      ClickedAgain: ({ upload }) => $.run(UploadAgain.make({ place, upload }).pipe(Command.asNoop)),
      AskedReplace: ({ upload, file }) => $.emit(TrayEvents.AskedReplace({ upload, file })),
      ClickedStop: ({ upload }) => $.run(StopUpload.make({ upload }).pipe(Command.asNoop)),
      ClickedClose: ({ upload }) => $.run(CloseUpload.make({ place, upload }).pipe(Command.asNoop)),
    });
  },
  view: (h) => {
    const { place, here, uploads } = h.props;
    return h.div
      .class('st-trays')
      .children(uploads.map((upload) => tray(h, place, here, upload).key(upload.id)));
  },
});

const tray = (h: H, place: Place, here: Here, upload: Upload) => {
  const { running, unrecorded } = upload;
  const of = (state: Sending['state']) => upload.files.filter((f) => f.state === state).length;
  const total = upload.files.reduce((n, f) => n + f.size, 0);
  const sent = upload.files.reduce((n, f) => n + f.sent, 0);
  const done = of('sent');
  const left = of('failed') + of('stopped');
  const to = h.span.class('mono').children(whereTo(place.store, upload.prefix));
  // What another go by itself would send: a file whose name was taken has its own button.
  const again = upload.files.some((f) => f.state === 'stopped' || (f.state === 'failed' && f.taken !== true));
  return h.section
    .class('st-tray')
    .attr('aria-label', `Upload to ${whereTo(place.store, upload.prefix)}`)
    .children(
      h.header.class('st-tray-head').children(
        h.h2
          .id(trayTitleId(upload.id))
          .class('st-tray-title')
          .attr('tabindex', '-1')
          .children(running ? 'Uploading to ' : done > 0 ? 'Uploaded to ' : 'Not uploaded to ', to),
        StagePill(h, place.stage),
        running
          ? Button(h, { size: 'xs', variant: 'link' })
              .on('click', TrayMessage.ClickedStop({ upload: upload.id }))
              .children('Stop')
          : IconButton(h, { icon: 'x', label: 'Close', size: 'xs' }).on(
              'click',
              TrayMessage.ClickedClose({ upload: upload.id }),
            ),
      ),
      h.ul.class('st-tray-rows').children(
        upload.files.map((file) =>
          h.li
            .key(file.id)
            .class('st-tray-row')
            .children(
              heldThumb(h, file),
              h.div.class('min-w-0').children(
                h.div
                  .class('st-tray-name')
                  .children(
                    h.span.class('mono truncate').attr('title', file.name).children(file.name),
                    h.span.class('st-tray-size tabular').children(stateWords(file)),
                  ),
                file.state === 'failed'
                  ? h.div.class('st-tray-problem').children(file.problem ?? 'It wasn’t uploaded')
                  : h.div
                      .class('st-progress')
                      .attrs({
                        role: 'progressbar',
                        'aria-label': file.name,
                        'aria-valuemin': '0',
                        'aria-valuemax': '100',
                        'aria-valuenow': String(percent(file)),
                      })
                      .children(h.span.style({ width: `${percent(file)}%` })),
              ),
              file.taken === true && !running
                ? Button(h, { size: 'xs' })
                    .attr('aria-label', `Replace ${file.name}`)
                    .on('click', TrayMessage.AskedReplace({ upload: upload.id, file: file.id }))
                    .children('Replace')
                : h.span
                    .class('st-tray-state')
                    .attr('data-state', file.state)
                    .children(Icon(h, STATE_ICON[file.state])),
            ),
        ),
      ),
      h.footer.class('st-tray-foot tabular').children(
        h.span
          .class('min-w-0 flex-1')
          .attr('role', 'status')
          .children(
            running
              ? `${fmtCount(done)} of ${fmtCount(upload.files.length)} done · ${fmtBytes(sent)} of ${fmtBytes(total)}`
              : left > 0
                ? done === 0
                  ? `${counted(left, 'file')} not uploaded`
                  : `${counted(done, 'file')} uploaded, ${fmtCount(left)} not`
                : unrecorded === undefined
                  ? `${counted(done, 'file')} · ${fmtBytes(total)}`
                  : `${counted(done, 'file')} uploaded, but Activity doesn’t have it: ${unrecorded}`,
          ),
        running
          ? null
          : again
            ? Button(h, { size: 'xs' })
                .on('click', TrayMessage.ClickedAgain({ upload: upload.id }))
                .children('Try again')
            : null,
        !running && done > 0 && unrecorded === undefined
          ? QuietLink(h, activityHref(place.app, here, { q: `${place.store}/` }), 'Activity')
          : null,
      ),
    );
};

const STATE_ICON = {
  waiting: 'clock',
  sending: 'loader-circle',
  sent: 'circle-check',
  failed: 'circle-exclamation-point',
  stopped: 'circle-x',
} as const;

/** How far it is; one whose last byte is on its way isn't there yet. */
const percent = ({ state, sent, size }: Sending): number =>
  state === 'sent' ? 100 : size === 0 ? 0 : Math.min(99, Math.floor((sent / size) * 100));

const stateWords = (file: Sending): string =>
  file.state === 'waiting'
    ? 'Waiting'
    : file.state === 'sending'
      ? `${percent(file)}% of ${fmtBytes(file.size)}`
      : file.state === 'stopped'
        ? 'Stopped'
        : fmtBytes(file.size);
