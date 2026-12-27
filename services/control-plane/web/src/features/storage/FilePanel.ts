/** The open file: what it looks like, what's known of it, its links, and how often the edge had it. */
import { CONSOLE_WRITER } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { agoFormat, fmtBytes, fmtCount, momentFormat } from '#domain/format';
import { Here, nodeHref, storeHref } from '../../links.ts';
import { GetFile, PREVIEW_BYTES, ReadFileStart } from '../../queries/files.ts';
import { GetUses } from '../../queries/uses.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Code } from '../../ui/Code.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { NodeName } from '../../ui/NodeName.ts';
import {
  Button,
  EmptyState,
  IconButton,
  KeyValues,
  Meter,
  QuietLink,
  Skeleton,
  SkeletonText,
} from '../../ui/parts.ts';
import { cachedShare, LAST_DAY } from '../database/Callers.ts';
import { kindOf, nameOfKey } from './kinds.ts';
import { UrlText } from './links.ts';
import { Place } from './uploads.ts';

/** An image past this isn't fetched to look at: its link opens it. */
const IMAGE_MAX = 20 * 1024 * 1024;

const DetailsMessage = UiSchema.TaggedEnum({
  ClickedDownload: {},
  ClickedCopy: {},
  ClickedDelete: { size: Schema.Finite },
  Measured: { file: Schema.String, width: Schema.Finite, height: Schema.Finite },
});
type H = Html.H<typeof DetailsMessage.Type>;

const FileDetailsEvents = UiSchema.TaggedEnum({
  RequestedDownload: {},
  RequestedCopy: {},
  RequestedDelete: { size: Schema.Finite },
});

/** An image's own size, once the browser has read it. */
const MeasuresImage = Mount.make(
  'MeasuresImage',
  { args: { file: Schema.String } },
  (image: HTMLImageElement, { file }) =>
    Effect.callback<typeof DetailsMessage.Type>((resume) => {
      const measured = () =>
        resume(
          Effect.succeed(
            DetailsMessage.Measured({ file, width: image.naturalWidth, height: image.naturalHeight }),
          ),
        );
      if (image.complete && image.naturalWidth > 0) return measured();
      image.addEventListener('load', measured, { once: true });
      return Effect.sync(() => image.removeEventListener('load', measured));
    }),
);

const FileDetails = Html.component({
  name: 'FileDetails',
  props: Schema.Struct({
    place: Place,
    here: Here,
    file: Schema.String,
    /** The edge serves it to anyone. */
    public: Schema.Boolean,
  }),
  model: Schema.Struct({
    measured: Schema.NullOr(
      Schema.Struct({ file: Schema.String, width: Schema.Finite, height: Schema.Finite }),
    ),
  }),
  message: DetailsMessage,
  events: FileDetailsEvents,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    file: {
      query: GetFile,
      args: ({ props }) => ({ ...props.place, key: props.file }),
      dropPrevious: true,
    },
    start: {
      query: ReadFileStart,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.file) &&
        queries.file.value.size > 0 &&
        kindOf(props.file, queries.file.value.type).shows === 'text'
          ? { ...props.place, key: props.file }
          : undefined,
      dropPrevious: true,
    },
    uses: {
      query: GetUses,
      args: ({ props }) =>
        props.public ? { app: props.place.app, stage: props.place.stage, window: LAST_DAY } : undefined,
    },
  },
  restore: false,
}).make({
  init: () => ({ measured: null }),
  update: ($, message) =>
    DetailsMessage.match(message, {
      ClickedDownload: () => $.emit(FileDetailsEvents.RequestedDownload()),
      ClickedCopy: () => $.emit(FileDetailsEvents.RequestedCopy()),
      ClickedDelete: ({ size }) => $.emit(FileDetailsEvents.RequestedDelete({ size })),
      Measured: ({ file, width, height }) => $.evolve({ measured: { file, width, height } }),
    }),
  view: (h, model) => {
    const { place, here, file } = h.props;
    const result = h.queries.file;
    const failure = failureOf(result);
    if (!AsyncResult.isSuccess(result)) {
      if (failure === undefined) return loading(h, file);
      return failure.status === 404
        ? EmptyState(h, { icon: 'search', title: `No file ${file} in ${place.store}` })
        : ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t read the file', failure, inline: true },
          });
    }
    const object = result.value;
    const { size, type, lastModified, writtenBy, cacheControl, publicUrl } = object;
    const kind = kindOf(file, type);
    const measured = model.measured?.file === file ? model.measured : null;
    const when = momentFormat(h.reads.prefs?.utc ?? false, 'second');
    const uses = AsyncResult.isSuccess(h.queries.uses) ? h.queries.uses.value : undefined;
    const edge = uses?.edge.stores.find((s) => s.store === place.store);
    const mono = (text: string) => h.span.class('mono').children(text);
    return h.div
      .key(file)
      .class('st-file')
      .children(
        kind.shows === 'image' && size <= IMAGE_MAX
          ? h.div
              .class('st-look')
              .children(
                h.img
                  .attrs({ src: object.url, alt: nameOfKey(file), draggable: 'false' })
                  .onMount(MeasuresImage({ file })),
              )
          : kind.shows === 'video'
            ? h.video.class('st-play').attrs({ src: object.url, controls: '', preload: 'metadata' })
            : kind.shows === 'audio'
              ? h.audio.class('st-play').attrs({ src: object.url, controls: '', preload: 'metadata' })
              : null,
        KeyValues(h, [
          ['Key', mono(file)],
          [
            'Size',
            `${fmtBytes(size)}${measured === null || measured.width === 0 ? '' : ` · ${fmtCount(measured.width)} × ${fmtCount(measured.height)}`}`,
          ],
          ['Type', type === undefined ? '—' : type],
          [
            'Modified',
            lastModified === undefined
              ? '—'
              : h.time
                  .attrs({ datetime: lastModified, title: when(lastModified) })
                  .children(agoFormat(h.reads.prefs?.utc ?? false)(lastModified)),
          ],
          ['Written by', writtenBy === undefined ? '—' : writer(h, place, here, writtenBy)],
          ['Cache-Control', cacheControl === undefined ? null : mono(cacheControl)],
        ]),
        publicUrl === undefined
          ? null
          : h.div.class('st-field').children(
              h.span.class('field-label').children('Public URL'),
              h.div.class('st-url-box').children(
                UrlText(h, publicUrl),
                CopyButton(h, {
                  key: 'url',
                  props: { text: publicUrl, what: 'the public URL', size: 'xs' },
                }),
              ),
            ),
        !h.props.public || edge === undefined || edge.requests === 0
          ? null
          : h.div
              .class('st-field')
              .children(
                h.div
                  .class('st-field-head')
                  .children(
                    h.span.class('field-label').children('Edge cache'),
                    h.span
                      .class('t-small t-secondary tabular')
                      .children(`${cachedShare(edge)}% of the store’s reads · last 24 hours`),
                  ),
                Meter(h, edge.hits / edge.requests, `${cachedShare(edge)}% from the edge’s cache`),
              ),
        h.div.class('st-acts').children(
          Button(h, { size: 's', icon: 'download' })
            .on('click', DetailsMessage.ClickedDownload())
            .children('Download'),
          Button(h, { size: 's', icon: 'link' })
            .attr('title', h.props.public ? undefined : 'The link works for 5 minutes')
            .on('click', DetailsMessage.ClickedCopy())
            .children(h.props.public ? 'Copy URL' : 'Copy download link'),
          Button(h, { size: 's', icon: 'trash', variant: 'danger' })
            .on('click', DetailsMessage.ClickedDelete({ size }))
            .children('Delete'),
        ),
        kind.shows === 'text'
          ? h.div
              .class('st-field')
              .children(
                h.div
                  .class('st-field-head')
                  .children(
                    h.span.class('field-label').children('Preview'),
                    h.span
                      .class('t-small t-secondary tabular')
                      .children(
                        size === 0
                          ? 'empty'
                          : size > PREVIEW_BYTES
                            ? `first 2 KB of ${fmtBytes(size)}`
                            : 'the whole file',
                      ),
                  ),
                size === 0 ? null : preview(h, h.queries.start, kind.language),
              )
          : null,
      );
  },
});

const writer = (h: H, place: Place, here: Here, by: string) => {
  // The file doesn't say who: the store's activity does.
  if (by === CONSOLE_WRITER)
    return h.span
      .class('st-console')
      .children(
        NodeName(h, by),
        QuietLink(h, storeHref(place.app, here, place.store, { tab: 'activity' }), 'Activity'),
      );
  const href = nodeHref(place.app, here, by);
  return href === undefined
    ? NodeName(h, by)
    : h.a.class('link-plain').attr('href', href).children(NodeName(h, by));
};

const preview = (
  h: H,
  start: AsyncResult.AsyncResult<string, unknown>,
  language: ReturnType<typeof kindOf>['language'],
) =>
  AsyncResult.isSuccess(start)
    ? Code(h, { text: start.value, language, numbered: true, wrap: true, label: 'Preview' })
    : AsyncResult.isFailure(start)
      ? h.p.class('t-small t-secondary').children('Couldn’t read it. Download it to look inside.')
      : Skeleton(h, 'h-48 w-full');

const loading = (h: H, file: string) =>
  h.div
    .key('loading')
    .class('st-file')
    .attr('aria-hidden', 'true')
    .children(
      kindOf(file).shows === 'image' ? h.div.class('st-look skeleton') : null,
      KeyValues(
        h,
        ['Key', 'Size', 'Type', 'Modified', 'Written by'].map(
          (label) => [label, SkeletonText(h, label === 'Key' ? file : '184 KB')] as const,
        ),
      ),
    );

export const filePanel = <M>(
  h: Html.H<M>,
  options: {
    readonly place: Place;
    readonly here: Here;
    readonly file: string;
    readonly public: boolean;
    readonly onClose: M;
    readonly onDownload: M;
    readonly onCopy: M;
    readonly onDelete: (size: number) => M;
  },
) =>
  Inspector(h, {
    key: 'file',
    props: {
      item: options.file,
      title: nameOfKey(options.file),
      mono: true,
      label: 'File',
    },
    onEmit: { RequestedClose: () => options.onClose },
    slots: {
      actions: IconButton(h, { icon: 'download', label: 'Download', size: 's' }).on(
        'click',
        options.onDownload,
      ),
      body: FileDetails(h, {
        key: 'details',
        props: {
          place: options.place,
          here: options.here,
          file: options.file,
          public: options.public,
        },
        onEmit: {
          RequestedDownload: () => options.onDownload,
          RequestedCopy: () => options.onCopy,
          RequestedDelete: ({ size }) => options.onDelete(size),
        },
      }),
      foot: null,
    },
  });
