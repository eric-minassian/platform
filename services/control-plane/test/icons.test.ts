import type { S3Client } from '@aws-sdk/client-s3';
import { assert, describe, it } from '@effect/vitest';
import type { AppRecord } from '@ericminassian/platform-core';
import { Effect, Layer, Option } from 'effect';
import {
  bestIcoImage,
  decodeDataUrl,
  type IconSource,
  iconDataUrl,
  iconSources,
  MAX_ICON_BYTES,
  SiteIcons,
  sniffImage,
} from '../src/icons.ts';
import { type DeploymentItem, type StageItem, Store } from '../src/store.ts';
import { awsLayer, memoryStore, settingsLayer } from './support.ts';

const text = (s: string) => new TextEncoder().encode(s);
const paths = (sources: ReadonlyArray<IconSource>) =>
  sources.map((s) => ('path' in s ? s.path : `data:${new TextDecoder().decode(s.data)}`));

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size = 24) => Uint8Array.from({ length: size }, (_, i) => PNG_SIGNATURE[i] ?? 7);
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

/** An `.ico` of `images`, each a square of `px` with `bpp` bits per pixel and `data` for its bytes. */
function ico(images: ReadonlyArray<{ px: number; bpp: number; data: Uint8Array }>): Uint8Array {
  const header = 6 + images.length * 16;
  const out = new Uint8Array(header + images.reduce((n, i) => n + i.data.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, images.length, true);
  let offset = header;
  images.forEach((image, i) => {
    const at = 6 + i * 16;
    out[at] = image.px % 256;
    out[at + 1] = image.px % 256;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, image.bpp, true);
    view.setUint32(at + 8, image.data.length, true);
    view.setUint32(at + 12, offset, true);
    out.set(image.data, offset);
    offset += image.data.length;
  });
  return out;
}

const bitmap = (px: number, fill: number) => new Uint8Array(40 + px * px * 4).fill(fill);

describe('iconSources', () => {
  it('puts an SVG first, then the raster nearest 32 px, then /favicon.ico, then the touch icon', () => {
    const html = `<!doctype html><html><head>
      <link rel="apple-touch-icon" href="/apple-touch-icon.png">
      <link rel="icon" href="/favicon-16.png" sizes="16x16">
      <link rel="icon" href="/favicon-192.png" sizes="192x192">
      <LINK REL="shortcut icon" HREF="/favicon-32.png" SIZES="32x32">
      <link rel="icon" type="image/svg+xml" href="/favicon.svg">
      <link rel="stylesheet" href="/app.css">
    </head><body></body></html>`;
    assert.deepStrictEqual(paths(iconSources(html, [])), [
      'favicon.svg',
      'favicon-32.png',
      'favicon-192.png',
      'favicon-16.png',
      'favicon.ico',
      'apple-touch-icon.png',
    ]);
  });

  it('tries a dark-mode variant only after the plain icons', () => {
    const html = `<link rel="icon" href="/dark.svg" media="(prefers-color-scheme: dark)">
      <link rel="icon" href="/light.png" sizes="32x32">`;
    assert.deepStrictEqual(paths(iconSources(html, [])), ['light.png', 'dark.svg', 'favicon.ico']);
  });

  it('resolves hrefs against the page and its base, decoded, and keeps the app’s own hosts', () => {
    const html = `<head><base href="/static/">
      <link rel="icon" href="icons/a%20b.svg?v=3&amp;x=1">
      <link rel="icon" href="https://shop.example.com/abs.png" sizes="32x32">
      <link rel="icon" href="https://cdn.example.net/elsewhere.png" sizes="32x32">
      <link rel="icon" href="//cdn.example.net/protocol-relative.png">
      <link rel="icon" href="/__platform/page.js">
    </head>`;
    assert.deepStrictEqual(paths(iconSources(html, ['shop.example.com'])), [
      'static/icons/a b.svg',
      'abs.png',
      'favicon.ico',
    ]);
  });

  it('decodes a data: URL in place, percent-encoded or base64', () => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg'><rect fill='%23171717'/></svg>`;
    const html = `<link rel="icon" href="data:image/svg+xml,${svg}">
      <link rel="icon" href="data:image/png;base64,${Buffer.from('png!').toString('base64')}" sizes="32x32">`;
    assert.deepStrictEqual(paths(iconSources(html, [])), [
      `data:<svg xmlns='http://www.w3.org/2000/svg'><rect fill='#171717'/></svg>`,
      'data:png!',
      'favicon.ico',
    ]);
  });

  it('skips links in comments, scripts and the body', () => {
    const html = `<head>
      <!-- <link rel="icon" href="/old.svg"> -->
      <script>document.head.insertAdjacentHTML('beforeend', '<link rel="icon" href="/js.svg">')</script>
      <link rel="icon" href="/real.png">
    </head><body><link rel="icon" href="/body.svg"></body>`;
    assert.deepStrictEqual(paths(iconSources(html, [])), ['real.png', 'favicon.ico']);
  });

  it('falls back to /favicon.ico without a page or a link', () => {
    assert.deepStrictEqual(paths(iconSources(undefined, [])), ['favicon.ico']);
    assert.deepStrictEqual(paths(iconSources('<title>x</title>', [])), ['favicon.ico']);
  });
});

describe('decodeDataUrl', () => {
  it('answers none for something malformed', () => {
    assert.isUndefined(decodeDataUrl('data:image/svg+xml,%E0%A4%A'));
    assert.isUndefined(decodeDataUrl('data:image/png;base64'));
  });
});

describe('sniffImage', () => {
  it('names the image types a browser draws, and nothing else', () => {
    assert.strictEqual(sniffImage(png()), 'image/png');
    assert.strictEqual(sniffImage(ico([{ px: 16, bpp: 32, data: bitmap(16, 1) }])), 'image/x-icon');
    assert.strictEqual(sniffImage(text('GIF89a....')), 'image/gif');
    assert.strictEqual(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.strictEqual(sniffImage(text('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
    assert.strictEqual(
      sniffImage(text(`\uFEFF<?xml version="1.0"?>\n<!-- made by hand -->\n${SVG}`)),
      'image/svg+xml',
    );
    assert.strictEqual(
      sniffImage(text('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [<!ENTITY a "b">]>\n<svg/>')),
      'image/svg+xml',
    );
    assert.isUndefined(sniffImage(text('<!doctype html><html><body>Not found</body></html>')));
    assert.isUndefined(sniffImage(text('<!doctype html><html><body><svg viewBox="0 0 1 1"/></body></html>')));
    assert.isUndefined(sniffImage(text('Not Found')));
    assert.isUndefined(sniffImage(new Uint8Array()));
  });
});

describe('bestIcoImage', () => {
  it('keeps the smallest image of at least 32 px with the most colors, as an .ico of one', () => {
    const best = bitmap(32, 3);
    const out = bestIcoImage(
      ico([
        { px: 16, bpp: 32, data: bitmap(16, 1) },
        { px: 32, bpp: 8, data: bitmap(32, 2) },
        { px: 32, bpp: 32, data: best },
        { px: 48, bpp: 32, data: bitmap(48, 4) },
      ]),
    );
    assert.strictEqual(out?.type, 'image/x-icon');
    const bytes = out!.bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    assert.deepStrictEqual([view.getUint16(2, true), view.getUint16(4, true)], [1, 1]);
    assert.deepStrictEqual([bytes[6], view.getUint16(12, true)], [32, 32]);
    assert.deepStrictEqual([view.getUint32(14, true), view.getUint32(18, true)], [best.length, 22]);
    assert.deepStrictEqual(bytes.subarray(22), best);
  });

  it('answers a PNG image as a PNG, and the largest when none is 32 px', () => {
    const large = png(40);
    const out = bestIcoImage(
      ico([
        { px: 16, bpp: 32, data: bitmap(16, 1) },
        { px: 24, bpp: 32, data: large },
      ]),
    );
    assert.deepStrictEqual(out, { type: 'image/png', bytes: large });
  });

  it('answers none for a malformed file', () => {
    assert.isUndefined(bestIcoImage(new Uint8Array([0, 0, 1, 0, 1, 0])));
    const truncated = ico([{ px: 32, bpp: 32, data: bitmap(32, 1) }]).subarray(0, 100);
    assert.isUndefined(bestIcoImage(truncated));
  });
});

describe('iconDataUrl', () => {
  it('answers an image as a data: URL, and nothing for a page or an icon too large', () => {
    assert.strictEqual(
      iconDataUrl(text(SVG)),
      `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}`,
    );
    assert.isUndefined(iconDataUrl(text('<html>Not found</html>')));
    assert.isUndefined(iconDataUrl(png(MAX_ICON_BYTES + 1)));
    // A large .ico is cut to its best image first.
    const big = ico([
      { px: 32, bpp: 32, data: bitmap(32, 1) },
      { px: 64, bpp: 32, data: bitmap(64, 2) },
    ]);
    assert.isAbove(big.length, MAX_ICON_BYTES);
    assert.match(iconDataUrl(big) ?? '', /^data:image\/x-icon;base64,/);
  });
});

describe('SiteIcons', () => {
  const shop: AppRecord = {
    name: 'shop',
    repo: 'bob/shop',
    owners: ['bob'],
    createdBy: 'bob',
    createdAt: '2026-11-01T00:00:00.000Z',
  };
  const route = (d: string) => ({ v: 1 as const, app: 'shop', stage: 'prod', d, s: `shop/prod/${d}` });
  const dep = (id: string, over: Partial<DeploymentItem> = {}): DeploymentItem => ({
    id,
    app: 'shop',
    stage: 'prod',
    status: 'succeeded',
    actor: 'bob',
    events: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    url: 'https://shop.example.com',
    route: route(id),
    ...over,
  });
  const stage = (over: Partial<StageItem> = {}): StageItem => ({
    app: 'shop',
    stage: 'prod',
    host: 'shop.example.com',
    url: 'https://shop.example.com',
    status: 'active',
    preview: false,
    currentDeployment: 'd1',
    route: route('d1'),
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  });

  /** The service over a sites bucket of `files` (by key) and a state table of `seed`. */
  const icons = (
    files: Record<string, Uint8Array | string>,
    seed: Parameters<typeof memoryStore>[0] = {},
    gets: Array<string> = [],
  ) => {
    const s3 = {
      send: async (command: { input: { Bucket: string; Key: string; Range?: string } }) => {
        assert.strictEqual(command.input.Bucket, 'sites');
        assert.match(command.input.Range ?? '', /^bytes=0-\d+$/);
        gets.push(command.input.Key);
        const body = files[command.input.Key];
        if (body === undefined)
          throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
        if (body === 'throttle') throw Object.assign(new Error('slow down'), { name: 'SlowDown' });
        const bytes = typeof body === 'string' ? text(body) : body;
        return { Body: { transformToByteArray: async () => bytes } };
      },
    } as unknown as S3Client;
    return SiteIcons.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(awsLayer({ s3: () => s3 }), settingsLayer(), memoryStore({ apps: [shop], ...seed })),
      ),
    );
  };
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}`;

  it.effect('reads the icon the home page links to from the deployment’s files', () => {
    const gets: string[] = [];
    return Effect.gen(function* () {
      const icon = yield* SiteIcons.use((i) => i.read('shop/prod/d1', []));
      assert.deepStrictEqual(icon, Option.some(svgUrl));
      // The SVG that's missing is passed over for the next one.
      assert.deepStrictEqual(gets, [
        'shop/prod/d1/index.html',
        'shop/prod/d1/missing.svg',
        'shop/prod/d1/favicon.svg',
      ]);
    }).pipe(
      Effect.provide(
        icons(
          {
            'shop/prod/d1/index.html':
              '<link rel="icon" href="/missing.svg"><link rel="icon" type="image/svg+xml" href="/favicon.svg">',
            'shop/prod/d1/favicon.svg': SVG,
          },
          {},
          gets,
        ),
      ),
    );
  });

  it.effect('passes over a file that isn’t an image for /favicon.ico', () =>
    Effect.gen(function* () {
      const icon = yield* SiteIcons.use((i) => i.read('shop/prod/d1', []));
      assert.match(Option.getOrThrow(icon), /^data:image\/x-icon;base64,/);
    }).pipe(
      Effect.provide(
        icons({
          'shop/prod/d1/index.html': '<link rel="icon" href="/icon.png">',
          'shop/prod/d1/icon.png': '<!doctype html><title>Not found</title>',
          'shop/prod/d1/favicon.ico': ico([{ px: 32, bpp: 32, data: bitmap(32, 1) }]),
        }),
      ),
    ),
  );

  it.effect('records a deployment’s icon, or null when its files have none', () =>
    Effect.gen(function* () {
      yield* SiteIcons.use((i) => i.capture(dep('d1')));
      yield* SiteIcons.use((i) => i.capture(dep('d2')));
      // Without static files there's nothing to read.
      const { s: _static, ...serverOnly } = route('d3');
      yield* SiteIcons.use((i) => i.capture(dep('d3', { route: serverOnly })));
      const store = yield* Store;
      const icon = (id: string) => Effect.map(store.getDeployment(id), (d) => Option.getOrThrow(d).icon);
      assert.strictEqual(yield* icon('d1'), svgUrl);
      assert.isNull(yield* icon('d2'));
      assert.isNull(yield* icon('d3'));
    }).pipe(
      Effect.provide(
        icons(
          {
            'shop/prod/d1/index.html': '<link rel="icon" href="https://shop.example.com/favicon.svg">',
            'shop/prod/d1/favicon.svg': SVG,
            'shop/prod/d2/index.html': '<title>shop</title>',
          },
          { deployments: [dep('d1'), dep('d2'), dep('d3')] },
        ),
      ),
    ),
  );

  it.effect('leaves a read that failed unrecorded, so the job tries again', () =>
    Effect.gen(function* () {
      yield* SiteIcons.use((i) => i.capture(dep('d1')));
      const d = Option.getOrThrow(yield* Store.use((s) => s.getDeployment('d1')));
      assert.isUndefined(d.icon);
    }).pipe(Effect.provide(icons({ 'shop/prod/d1/index.html': 'throttle' }, { deployments: [dep('d1')] }))),
  );

  it.effect('reads the icon of each live prod deployment that has none recorded', () => {
    const gets: string[] = [];
    return Effect.gen(function* () {
      const { read } = yield* SiteIcons.use((i) => i.run);
      assert.strictEqual(read, 1);
      assert.deepStrictEqual(gets, ['shop/prod/d1/index.html', 'shop/prod/d1/favicon.ico']);
      const d = Option.getOrThrow(yield* Store.use((s) => s.getDeployment('d1')));
      assert.isNull(d.icon);
      assert.strictEqual((yield* SiteIcons.use((i) => i.run)).read, 0);
    }).pipe(
      Effect.provide(
        icons(
          { 'shop/prod/d1/index.html': '<title>shop</title>' },
          {
            apps: [shop, { ...shop, name: 'blog' }, { ...shop, name: 'wiki' }],
            stages: [
              stage(),
              // Read already, a preview, and a destroyed prod: none is read again.
              stage({ app: 'blog', currentDeployment: 'b1' }),
              stage({ stage: 'pr-1', preview: true, currentDeployment: 'p1' }),
              stage({ app: 'wiki', status: 'destroyed', currentDeployment: 'w1' }),
            ],
            deployments: [
              dep('d1'),
              dep('b1', { app: 'blog', icon: svgUrl }),
              dep('p1', { stage: 'pr-1' }),
              dep('w1', { app: 'wiki' }),
            ],
          },
          gets,
        ),
      ),
    );
  });
});
