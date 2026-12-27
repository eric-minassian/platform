/** Links to files, out of the console: where the edge serves a public one, and what a browser saves. */
import { STORAGE_PATH } from '@ericminassian/platform-core';
import { Clock, Effect, Schema } from 'effect';
import { Command } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { listMomentFormat } from '#domain/format';
import { writeClipboard } from '../../ui/clipboard.ts';

/**
 * A public store's address, which its files' keys go on:
 * `https://atlas.example.com/__platform/storage/covers/`.
 */
export const storeUrl = (stage: string, store: string): string =>
  `${stage.replace(/\/$/, '')}${STORAGE_PATH}${store}/`;

export const fileUrl = (base: string, key: string): string =>
  base + key.split('/').map(encodeURIComponent).join('/');

/** How long a link the API signs works. */
const LINK_MS = 5 * 60_000;
export const linkEnds = (utc: boolean, now: number): string =>
  listMomentFormat(utc, 'minute')(now + LINK_MS).time;

/** Copies links, a line each, and says when: a signed one stops working some time after. */
export const CopyLinks = Command.make(
  'CopyLinks',
  { args: { texts: Schema.Array(Schema.String) } },
  ({ texts }) => Effect.all({ ok: writeClipboard(texts.join('\n')), at: Clock.currentTimeMillis }),
);

/**
 * Has the browser save what's at these links, which answer as attachments. Each gets a frame of its
 * own: one after another in the page itself, the next would stop the last before it had answered.
 */
export const SaveFiles = Command.make(
  'SaveFiles',
  { args: { urls: Schema.Array(Schema.String) } },
  ({ urls }) =>
    Effect.sync(() => {
      const document = globalThis.document;
      if (document === undefined) return;
      for (const url of urls) {
        const frame = document.createElement('iframe');
        frame.hidden = true;
        frame.src = url;
        document.body.append(frame);
        // Long after it has answered, and the download is the browser's.
        setTimeout(() => frame.remove(), LINK_MS);
      }
    }),
);

/**
 * A URL that gives way in the middle: its host and the file's name stay whole, and the path between
 * them is what's cut.
 */
export const UrlText = <M>(h: Html.H<M>, url: string) => {
  const shown = url.replace(/^https?:\/\//, '');
  const host = shown.slice(0, shown.indexOf('/'));
  const end = shown.slice(shown.lastIndexOf('/', shown.length - 2));
  return h.span
    .class('st-url mono')
    .attr('title', url)
    .children(
      h.span.children(host),
      h.span.class('st-url-path').children(shown.slice(host.length, shown.length - end.length)),
      h.span.children(end),
    );
};
