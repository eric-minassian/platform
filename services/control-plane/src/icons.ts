/**
 * App icons: the favicon of an app's prod, which the console shows in place
 * of the app's letter mark. It's read from the files a deployment published
 * to the sites bucket rather than over HTTP: a fetch would count as a page
 * view of the app, could reach an edge still serving the previous deployment,
 * and could wake its server. So an app whose pages only its server renders
 * has none, and keeps the letter.
 *
 * The icon is picked as a browser picks a tab's: the home page's
 * `<link rel="icon">`s (an SVG first, then the raster nearest the console's
 * size), then `/favicon.ico`, then an `apple-touch-icon`. Only the
 * deployment's own files and `data:` URLs count, never another origin's.
 *
 * It's kept on the deployment as a `data:` URL of at most 16 KB (a multi-size
 * `.ico` keeps only its best image), so the app summary carries it without a
 * request of its own, rollback brings back the icon of the deployment rolled
 * back to, and an SVG never runs on the console's origin: an `<img>` doesn't
 * run its scripts.
 */
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { hostsOf, PROD_STAGE } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option } from 'effect';
import { Aws, AwsError, tryAws } from './aws.ts';
import { Settings } from './config.ts';
import { type DeploymentItem, Store } from './store.ts';

/** The largest icon kept, after an `.ico` is cut down to one image. */
export const MAX_ICON_BYTES = 16 * 1024;
/** The most of the home page, or of an icon file, that's read. */
const MAX_READ_BYTES = 512 * 1024;
/** Icon files tried at most, so a page full of links can't make a deploy read them all. */
const MAX_CANDIDATES = 6;
/** The size an icon is best at: the console draws it at 16–20 CSS pixels, 32–40 on a 2x screen. */
const BEST_PX = 32;

/** Where a candidate icon is: a file of the deployment's, by path, or the bytes of a `data:` URL. */
export type IconSource = { readonly path: string } | { readonly data: Uint8Array };

/** A page's hrefs resolve against this origin, so a path of the page's own comes back on it. */
const PAGE_ORIGIN = 'https://page.invalid';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** An attribute value as the page means it: `&amp;` is `&`. */
const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
    const code =
      name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Each `<tag …>` in `html`, by its lowercased attributes (pure). Quoted values may hold `>`. */
function tags(html: string, name: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const tag = new RegExp(`<${name}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>`, 'gi');
  const attr = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const [, body = ''] of html.matchAll(tag)) {
    const attrs: Record<string, string> = {};
    for (const [, key = '', dq, sq, bare] of body.matchAll(attr)) {
      const k = key.toLowerCase();
      // The first of a repeated attribute wins, as in a browser.
      if (!(k in attrs)) attrs[k] = decodeEntities(dq ?? sq ?? bare ?? '');
    }
    out.push(attrs);
  }
  return out;
}

/** The largest size a `sizes` attribute lists, `any` for a vector, or none (pure). */
function largestSize(sizes: string | undefined): number | 'any' | undefined {
  if (!sizes) return undefined;
  let px: number | undefined;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    if (token === 'any') return 'any';
    const m = /^(\d+)x(\d+)$/.exec(token);
    if (m) px = Math.max(px ?? 0, Number(m[1]), Number(m[2]));
  }
  return px;
}

const isSvgLink = (link: Record<string, string>): boolean => {
  const href = (link.href ?? '').trim().toLowerCase();
  return (
    (link.type ?? '').toLowerCase().includes('svg') ||
    href.startsWith('data:image/svg+xml') ||
    /\.svgz?(?:[?#]|$)/.test(href)
  );
};

/**
 * How well a `rel="icon"` link suits the console, lower first (pure): an SVG,
 * then `sizes="any"`, then the smallest raster of at least 32 px, then one of
 * unknown size, then smaller ones, largest first. One for a media query (a
 * dark variant) comes after all those without.
 */
function rank(link: Record<string, string>): number {
  const media = link.media && link.media.trim().toLowerCase() !== 'all' ? 10 : 0;
  if (isSvgLink(link)) return media;
  const px = largestSize(link.sizes);
  if (px === 'any') return media + 1;
  if (px === undefined) return media + 3;
  return media + (px >= BEST_PX ? 2 + px / 100_000 : 4 + (BEST_PX - px) / 100);
}

/** The bytes of a `data:` URL, or none when it's malformed (pure). */
export function decodeDataUrl(url: string): Uint8Array | undefined {
  const comma = url.indexOf(',');
  if (!url.toLowerCase().startsWith('data:') || comma < 0) return undefined;
  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  try {
    return /;base64$/i.test(meta)
      ? new Uint8Array(Buffer.from(decodeURIComponent(body).replace(/\s+/g, ''), 'base64'))
      : new TextEncoder().encode(decodeURIComponent(body));
  } catch {
    return undefined;
  }
}

/**
 * Where a page's icon may be, best first (pure; see the module docs). `html`
 * is the home page (none when the deployment has no `index.html`); `hosts`
 * are the app's own, whose absolute URLs are files of its too.
 */
export function iconSources(html: string | undefined, hosts: ReadonlyArray<string>): IconSource[] {
  // Links in comments and scripts don't count, and an icon belongs in the head (a body may be a
  // whole app).
  const page = (html ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  const end = page.search(/<body\b|<\/head>/i);
  const head = end < 0 ? page : page.slice(0, end);
  const baseHref = tags(head, 'base').find((b) => b.href)?.href;
  let base: URL;
  try {
    base = new URL(baseHref ?? '/', PAGE_ORIGIN);
  } catch {
    base = new URL('/', PAGE_ORIGIN);
  }
  const own = new Set(hosts.map((h) => h.toLowerCase()));
  const sourceOf = (href: string): IconSource | undefined => {
    const trimmed = href.trim();
    if (trimmed.toLowerCase().startsWith('data:')) {
      const data = decodeDataUrl(trimmed);
      return data ? { data } : undefined;
    }
    let url: URL;
    try {
      url = new URL(trimmed, base);
    } catch {
      return undefined;
    }
    if (url.origin !== PAGE_ORIGIN && !(/^https?:$/.test(url.protocol) && own.has(url.host)))
      return undefined;
    let path: string;
    try {
      path = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      return undefined;
    }
    // The router's own paths aren't the deployment's files.
    if (!path || path.startsWith('__platform/')) return undefined;
    return { path };
  };

  const links = tags(head, 'link').filter((l) => l.href?.trim());
  const rels = (l: Record<string, string>) => (l.rel ?? '').toLowerCase().split(/\s+/);
  const icons = links
    .filter((l) => rels(l).includes('icon'))
    .map((l, i) => ({ l, i, r: rank(l) }))
    .toSorted((a, b) => a.r - b.r || a.i - b.i)
    .map(({ l }) => l.href!);
  const touch = links
    .filter((l) => rels(l).some((r) => r === 'apple-touch-icon' || r === 'apple-touch-icon-precomposed'))
    .map((l) => l.href!);

  const out: IconSource[] = [];
  const seen = new Set<string>();
  for (const href of [...icons, '/favicon.ico', ...touch]) {
    const source = sourceOf(href);
    if (!source) continue;
    const key = 'path' in source ? source.path : href;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out.slice(0, MAX_CANDIDATES);
}

/** An image's type from its first bytes, for the types browsers draw in an `<img>`; none otherwise (pure). */
export function sniffImage(bytes: Uint8Array): string | undefined {
  const starts = (offset: number, ...sig: number[]) => sig.every((b, i) => bytes[offset + i] === b);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0, 0, 0, 1, 0)) return 'image/x-icon';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (starts(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 12) === 'ftypavif') return 'image/avif';
  // The root element is `<svg>`, after an XML declaration, doctype or comments at most (TextDecoder
  // drops a byte order mark): an HTML page with an inline `<svg>` isn't an icon.
  const head = new TextDecoder().decode(bytes.subarray(0, 4096));
  if (/^(?:\s|<\?xml[\s\S]*?\?>|<!doctype[^[>]*(?:\[[\s\S]*?\])?\s*>|<!--[\s\S]*?-->)*<svg[\s/>]/i.test(head))
    return 'image/svg+xml';
  return undefined;
}

/**
 * An `.ico` cut to the one image that suits the console best (the smallest
 * of at least 32 px, else the largest; the most colors among equals), as a PNG
 * when that image is one and otherwise as an `.ico` of one image. None when the
 * file is malformed (pure).
 */
export function bestIcoImage(ico: Uint8Array): { type: string; bytes: Uint8Array } | undefined {
  if (ico.length < 6) return undefined;
  const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  const count = view.getUint16(4, true);
  if (count === 0 || ico.length < 6 + count * 16) return undefined;
  const entries = Array.from({ length: count }, (_, i) => {
    const at = 6 + i * 16;
    return {
      at,
      // A width of 0 means 256.
      px: ico[at] || 256,
      bpp: view.getUint16(at + 6, true),
      size: view.getUint32(at + 8, true),
      offset: view.getUint32(at + 12, true),
    };
  }).filter((e) => e.size > 0 && e.offset >= 6 + count * 16 && e.offset + e.size <= ico.length);
  const fit = (px: number) => (px >= BEST_PX ? px : 1000 - px);
  const best = entries.toSorted((a, b) => fit(a.px) - fit(b.px) || b.bpp - a.bpp)[0];
  if (!best) return undefined;
  const image = ico.subarray(best.offset, best.offset + best.size);
  if (sniffImage(image) === 'image/png') return { type: 'image/png', bytes: image };
  const one = new Uint8Array(22 + image.length);
  // The header with a count of one, the entry with its image right after it, then the image.
  one.set(ico.subarray(0, 4), 0);
  one[4] = 1;
  one.set(ico.subarray(best.at, best.at + 12), 6);
  new DataView(one.buffer).setUint32(18, 22, true);
  one.set(image, 22);
  return { type: 'image/x-icon', bytes: one };
}

/** A file's bytes as the icon the console shows, or none when they aren't an image or are too large (pure). */
export function iconDataUrl(bytes: Uint8Array): string | undefined {
  const type = sniffImage(bytes);
  if (!type) return undefined;
  const image = type === 'image/x-icon' ? bestIcoImage(bytes) : { type, bytes };
  if (!image || image.bytes.length > MAX_ICON_BYTES) return undefined;
  return `data:${image.type};base64,${Buffer.from(image.bytes).toString('base64')}`;
}

/** What `capture` needs of a deployment. */
export type IconTarget = Pick<DeploymentItem, 'app' | 'id' | 'url' | 'route'>;

export class SiteIcons extends Context.Service<
  SiteIcons,
  {
    /** The icon a deployment's static files (under `prefix` in the sites bucket) give; `hosts` are the app's. */
    read(prefix: string, hosts: ReadonlyArray<string>): Effect.Effect<Option.Option<string>, AwsError>;
    /**
     * Reads a prod deployment's icon and keeps it on the deployment (null for
     * none). Never fails: a read that does is logged, and the icons job tries
     * again while the deployment is live.
     */
    capture(deployment: IconTarget): Effect.Effect<void>;
    /** Hourly: captures the icon of each live prod deployment that has none recorded; answers how many. */
    readonly run: Effect.Effect<{ readonly read: number }>;
  }
>()('@ericminassian/platform-control-plane/SiteIcons') {
  static readonly layer: Layer.Layer<SiteIcons, never, Aws | Settings | Store> = Layer.effect(
    SiteIcons,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const store = yield* Store;

      /** Up to `MAX_READ_BYTES` of a file in the sites bucket; none when it doesn't exist. */
      const readFile = (Bucket: string, Key: string) =>
        tryAws(async (signal) => {
          const res = await aws
            .s3()
            .send(new GetObjectCommand({ Bucket, Key, Range: `bytes=0-${MAX_READ_BYTES - 1}` }), {
              abortSignal: signal,
            });
          return Option.some(await res.Body!.transformToByteArray());
        }).pipe(
          // An empty file has no first byte to read, which S3 answers with InvalidRange.
          Effect.catchIf(AwsError.is('NoSuchKey', 'NotFound', 'InvalidRange'), () => Effect.succeedNone),
        );

      const read = Effect.fn('SiteIcons.read')(function* (prefix: string, hosts: ReadonlyArray<string>) {
        const { sitesBucket } = yield* settings.runtime;
        const page = yield* readFile(sitesBucket, `${prefix}/index.html`);
        const html = Option.map(page, (bytes) => new TextDecoder().decode(bytes));
        for (const source of iconSources(Option.getOrUndefined(html), hosts)) {
          const bytes =
            'data' in source
              ? Option.some(source.data)
              : yield* readFile(sitesBucket, `${prefix}/${source.path}`);
          if (Option.isNone(bytes)) continue;
          const url = iconDataUrl(bytes.value);
          if (url) return Option.some(url);
        }
        return Option.none<string>();
      });

      const capture = Effect.fn('SiteIcons.capture')(
        function* (dep: IconTarget) {
          const prefix = dep.route?.s;
          let icon: string | null = null;
          if (prefix) {
            // An alias's absolute URLs name the app's files too.
            const hosts = [
              ...(dep.url ? [new URL(dep.url).host] : []),
              ...hostsOf(settings.platform.hosts, dep.app),
            ];
            icon = Option.getOrNull(yield* read(prefix, hosts));
          }
          yield* store.updateDeployment(dep.app, dep.id, { icon });
        },
        (effect, dep) =>
          effect.pipe(
            Effect.catchCause((cause) => Effect.logWarning('could not read the app icon', cause)),
            Effect.annotateLogs({ app: dep.app, deployment: dep.id }),
          ),
      );

      const run = Effect.gen(function* () {
        const live = (yield* store.listAllStages).filter(
          (s) => s.stage === PROD_STAGE && s.status === 'active' && s.currentDeployment,
        );
        const captured = yield* Effect.forEach(
          live,
          (s) =>
            Effect.gen(function* () {
              const dep = Option.getOrUndefined(yield* store.getDeployment(s.currentDeployment!));
              if (!dep || dep.icon !== undefined) return false;
              yield* capture(dep);
              return true;
            }),
          { concurrency: 4 },
        );
        return { read: captured.filter(Boolean).length };
      }).pipe(Effect.withSpan('SiteIcons.run'));

      return SiteIcons.of({ read, capture, run });
    }),
  );
}
