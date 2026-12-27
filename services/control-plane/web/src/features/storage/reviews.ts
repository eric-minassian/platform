/** What an upload would write, and what a deletion would take away, before either is made. */
import { PROD_STAGE, STORAGE_PATH, uploadLengthError } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { counted, fmtBytes, fmtCount, relTime } from '#domain/format';
import { Icon } from '../../ui/Icon.ts';
import { Button, Flash, IconButton, SkeletonText } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { kindOf } from './kinds.ts';
import { type Deletion, type Draft, StoreMessage } from './storeModel.ts';
import { type HeldFile, type Place, whereTo } from './uploads.ts';

type H = Html.H<StoreMessage>;

const sizeOf = (all: ReadonlyArray<{ readonly size: number }>) =>
  fmtBytes(all.reduce((n, f) => n + f.size, 0));

/** A file that's still in the browser: the image itself, or its kind. */
export const heldThumb = <M>(h: Html.H<M>, { id, name, preview }: HeldFile) =>
  HeldThumb(h, { key: `thumb:${id}`, props: { name, ...(preview === undefined ? {} : { preview }) } });

const HeldThumbMessage = UiSchema.TaggedEnum({ FailedToOpen: {} });

/** A picked file's picture, or what kind it is: one that says it's a picture may not open as one. */
const HeldThumb = Html.component({
  name: 'HeldThumb',
  props: Schema.Struct({ name: Schema.String, preview: Schema.optional(Schema.String) }),
  model: Schema.Struct({ failed: Schema.Boolean }),
  message: HeldThumbMessage,
}).make({
  init: () => ({ failed: false }),
  update: { FailedToOpen: ($) => $.evolve({ failed: true }) },
  view: (h, { failed }) =>
    h.span
      .class('st-thumb')
      .attr('aria-hidden', 'true')
      .children(
        h.props.preview === undefined || failed
          ? Icon(h, kindOf(h.props.name).icon)
          : h.img
              .class('st-img')
              .attrs({ src: h.props.preview, alt: '', draggable: 'false' })
              .on('error', HeldThumbMessage.FailedToOpen()),
      ),
});

/** Why a file can't be uploaded at all. */
export const cannotSend = (file: HeldFile): string | undefined =>
  uploadLengthError(file.size) === undefined ? undefined : 'Larger than the 5 GiB one upload takes';

/** Files a deletion lists by name; past them it says how many more. */
const LISTED = 12;

export const uploadReview = (
  h: H,
  options: {
    readonly draft: Draft | null;
    readonly place: Place;
    readonly public: boolean;
    readonly returnTo: string;
  },
) => {
  const { draft, place } = options;
  const held = draft?.files ?? [];
  const n = held.length;
  const to = whereTo(place.store, draft?.prefix ?? '');
  const replacedBy = (file: HeldFile) =>
    draft?.there?.find((there) => there.key === `${draft.prefix}${file.name}`);
  const replaced = held.filter((file) => replacedBy(file) !== undefined);
  const checking = draft !== null && draft.there === null;
  const again = draft !== null && draft.again !== null;
  return ReviewDialog(h, {
    key: 'upload',
    open: draft?.open === true,
    title:
      again && held[0] !== undefined
        ? `Replace ${held[0].name} in ${to}`
        : `Upload ${counted(n, 'file')} to ${to}`,
    where: { app: place.app, stage: place.stage },
    target: [
      'store ',
      h.span.class('mono').children(place.store),
      ` · ${options.public ? 'public' : 'private'}`,
    ],
    confirmLabel: again ? 'Replace file' : `Upload ${counted(n, 'file')}`,
    running: false,
    notReady: held.some((file) => cannotSend(file) !== undefined)
      ? 'Leave out what’s too large first'
      : checking
        ? 'Still checking what’s there'
        : undefined,
    returnTo: options.returnTo,
    onConfirm: StoreMessage.ConfirmedUpload(),
    onClose: StoreMessage.ClosedUpload(),
    body: [
      h.div.class('diff').children(
        h.div
          .class('diff-head')
          .children(
            h.span.class('mono').children(to),
            h.span
              .class('diff-end tabular')
              .children(
                [
                  counted(n, 'file'),
                  sizeOf(held),
                  ...(replaced.length === 0 ? [] : [counted(replaced.length, 'replaces', 'replace')]),
                ].join(' · '),
              ),
          ),
        h.ul.class('st-up').children(
          held.map((file) => {
            const there = replacedBy(file);
            const cannot = cannotSend(file);
            return h.li
              .key(file.id)
              .class('st-up-row')
              .children(
                heldThumb(h, file),
                h.div.class('min-w-0').children(
                  h.div.class('mono truncate st-up-name').attr('title', file.name).children(file.name),
                  h.div
                    .class('st-up-sub')
                    .attr(
                      'data-tone',
                      cannot !== undefined ? 'bad' : there !== undefined ? 'warn' : undefined,
                    )
                    .children(
                      cannot !== undefined
                        ? cannot
                        : there !== undefined
                          ? `Replaces the live ${fmtBytes(there.size)} file${there.lastModified === undefined ? '' : ` from ${relTime(there.lastModified)}`}`
                          : checking
                            ? draft.problem === null
                              ? SkeletonText(h, 'New file')
                              : 'Not checked'
                            : 'New file',
                    ),
                ),
                h.span.class('tabular t-small t-secondary').children(fmtBytes(file.size)),
                n < 2
                  ? null
                  : IconButton(h, { icon: 'x', label: `Leave ${file.name} out`, size: 'xs' }).on(
                      'click',
                      StoreMessage.LeftOut({ id: file.id }),
                    ),
              );
          }),
        ),
      ),
      draft === null || draft.problem === null
        ? null
        : Flash(h, {
            tone: 'bad',
            alert: true,
            title: 'Couldn’t check what’s there already',
            children: [draft.problem],
            actions: [
              Button(h, { size: 's' }).on('click', StoreMessage.ClickedCheckAgain()).children('Try again'),
            ],
          }),
      replaced.length === 0
        ? null
        : Flash(h, {
            tone: 'warn',
            children: [
              replaced.length === 1
                ? h.span.class('mono').children(replaced[0]!.name)
                : fmtCount(replaced.length),
              ` ${replaced.length === 1 ? 'replaces a file' : 'replace files'} that ${!options.public ? 'the app reads now' : place.stage === PROD_STAGE ? 'visitors load now' : `${place.stage} serves now`}. Storage keeps no earlier versions${options.public ? `, and the edge’s ${replaced.length === 1 ? 'copy is' : 'copies are'} dropped` : ''}.`,
            ],
          }),
      h.p
        .class('t-small t-secondary')
        .children(
          options.public
            ? [
                'Each file is public once it’s written, at ',
                h.span.class('mono').children(`${STORAGE_PATH}${to}`),
                '<name>.',
              ]
            : 'Private: the app reads them, and the console opens them through links that last 5 minutes.',
        ),
    ],
  });
};

export const deleteReview = (
  h: H,
  options: {
    readonly deletion: Deletion | null;
    readonly place: Place;
    readonly prefix: string;
    readonly public: boolean;
    /** The row of a file, to put focus on. */
    readonly rowId: (key: string) => string;
    readonly listId: string;
  },
) => {
  const { deletion, place } = options;
  const gone = deletion?.files ?? [];
  const n = gone.length;
  const listed = gone.slice(0, LISTED);
  return ReviewDialog(h, {
    key: 'delete',
    open: deletion?.open === true,
    title: `Delete ${n === 1 ? gone[0]!.key.slice(gone[0]!.key.lastIndexOf('/') + 1) : counted(n, 'file')}`,
    where: { app: place.app, stage: place.stage },
    target: ['from ', h.span.class('mono').children(whereTo(place.store, options.prefix))],
    confirmLabel: `Delete ${counted(n, 'file')}`,
    danger: true,
    running: deletion?.running === true,
    error: deletion?.error,
    ...(place.stage === PROD_STAGE
      ? {
          typed: {
            name: place.store,
            value: deletion?.typed ?? '',
            onInput: (value: string) => StoreMessage.TypedName({ value }),
          },
        }
      : {}),
    returnTo: deletion === null || deletion.next === null ? options.listId : options.rowId(deletion.next),
    onConfirm: StoreMessage.ConfirmedDeletion(),
    onClose: StoreMessage.ClosedDeletion(),
    body: [
      h.div
        .class('diff')
        .children(
          h.ul
            .class('st-gone')
            .children(
              listed.map((file) =>
                h.li
                  .key(file.key)
                  .children(
                    h.span.class('diff-sign').attr('aria-hidden', 'true').children('−'),
                    h.span.class('mono').children(`${place.store}/${file.key}`),
                    h.span.class('tabular').children(fmtBytes(file.size)),
                  ),
              ),
            ),
          n > listed.length
            ? h.div
                .class('diff-foot')
                .children(`and ${counted(n - listed.length, 'file')} more, ${sizeOf(gone)} in all`)
            : null,
        ),
      h.p
        .class('t-small t-secondary')
        .children(
          `${options.public ? 'Public URLs stop working, and the edge’s copies are dropped. ' : ''}Storage keeps no copies, so this can’t be undone.`,
        ),
    ],
  });
};
