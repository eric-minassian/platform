import { inflateSync } from 'node:zlib';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { convergeLoginStyles, ensureLoginStyle } from '../src/drivers/cognito.ts';
import { type LoginBranding, loginBranding } from '../src/login-branding.ts';
import { awsError, fakeAws as testAws, rejection } from './support.ts';

const branding = loginBranding({ domain: 'ericminassian.com' });
const text = (b: LoginBranding, category: string, mode: string) => {
  const asset = b.assets.find((a) => a.Category === category && a.ColorMode === mode);
  if (!asset) throw new Error(`no ${category} ${mode}`);
  return Buffer.from(asset.Bytes).toString();
};
const svgSize = (svg: string) => {
  const m = /<svg[^>]* width="([\d.]+)" height="([\d.]+)"/.exec(svg);
  if (!m) throw new Error(`no size in ${svg.slice(0, 80)}`);
  return { width: Number(m[1]), height: Number(m[2]) };
};

describe('login branding', () => {
  it('has a favicon and header logo for each color mode, and nothing of an app’s own', () => {
    expect(branding.assets.map((a) => `${a.Category} ${a.ColorMode} ${a.Extension}`).toSorted()).toEqual([
      'FAVICON_ICO DARK ICO',
      'FAVICON_ICO LIGHT ICO',
      'FAVICON_SVG DARK SVG',
      'FAVICON_SVG LIGHT SVG',
      'PAGE_HEADER_LOGO DARK SVG',
      'PAGE_HEADER_LOGO LIGHT SVG',
    ]);
    expect(text(branding, 'PAGE_HEADER_LOGO', 'LIGHT')).toContain('fill="#171717"');
    expect(text(branding, 'PAGE_HEADER_LOGO', 'DARK')).toContain('fill="#ededed"');
  });

  it('keeps every logo within the 1:1 to 4:1 Cognito accepts, for short and long domains', () => {
    for (const domain of ['a.co', 'ericminassian.com', 'apps.a-rather-long-company-name.example.com']) {
      const b = loginBranding({ domain });
      for (const category of ['PAGE_HEADER_LOGO', 'FAVICON_SVG']) {
        const { width, height } = svgSize(text(b, category, 'LIGHT'));
        expect(width / height, `${category} for ${domain}`).toBeGreaterThanOrEqual(1);
        expect(width / height, `${category} for ${domain}`).toBeLessThanOrEqual(4);
      }
    }
  });

  it('draws the domain as paths, with nothing outside the SVG elements Cognito allows', () => {
    for (const a of branding.assets.filter((x) => x.Extension === 'SVG')) {
      const elements = new Set(
        [
          ...Buffer.from(a.Bytes)
            .toString()
            .matchAll(/<(\w+)/g),
        ].map((m) => m[1]),
      );
      expect(
        [...elements].every((e) => ['svg', 'g', 'path', 'rect'].includes(e!)),
        [...elements].join(),
      ).toBe(true);
    }
    // One path per letter.
    expect(text(branding, 'PAGE_HEADER_LOGO', 'LIGHT').match(/<path /g)).toHaveLength(
      'ericminassian.com'.length,
    );
  });

  it('lowercases the domain and refuses a character it has no outline for', () => {
    expect(loginBranding({ domain: 'EricMinassian.com' })).toEqual(branding);
    expect(() => loginBranding({ domain: 'münchen.de' })).toThrow('no outline for "ü" in "münchen.de"');
  });

  it('is the same every time, so an unchanged style costs nothing', () => {
    expect(loginBranding({ domain: 'ericminassian.com' })).toEqual(branding);
  });

  it("follows the device's color mode, with a header and no card", () => {
    const s = branding.settings as Record<string, Record<string, Record<string, unknown>>>;
    expect(s.categories?.global).toMatchObject({
      colorSchemeMode: 'DYNAMIC',
      pageHeader: { enabled: true },
      pageFooter: { enabled: false },
    });
    expect(s.components?.pageHeader).toMatchObject({ logo: { enabled: true, location: 'START' } });
    expect(s.components?.form).toMatchObject({
      logo: { enabled: false },
      lightMode: { backgroundColor: 'ffffffff', borderColor: 'ffffff00' },
      darkMode: { backgroundColor: '0a0a0aff', borderColor: '0a0a0a00' },
    });
    expect(s.components?.primaryButton).toMatchObject({
      lightMode: { defaults: { backgroundColor: '171717ff', textColor: 'ffffffff' } },
      darkMode: { defaults: { backgroundColor: 'edededff', textColor: '0a0a0aff' } },
    });
  });

  it("writes every color in Cognito's rrggbbaa form", () => {
    const colors: string[] = [];
    const walk = (v: unknown, key = '') => {
      if (typeof v === 'string' && /colou?r$/i.test(key)) colors.push(v);
      else if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) walk(c, k);
    };
    walk(branding.settings);
    expect(colors.length).toBeGreaterThan(50);
    expect(colors.filter((c) => !/^[0-9a-f]{8}$/.test(c))).toEqual([]);
  });

  it('rasterizes the mark into an ICO of 16, 32 and 48px PNGs', () => {
    const ico = Buffer.from(
      branding.assets.find((a) => a.Category === 'FAVICON_ICO' && a.ColorMode === 'LIGHT')!.Bytes,
    );
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 3]);
    const images = [0, 1, 2].map((i) => {
      const entry = 6 + 16 * i;
      const offset = ico.readUInt32LE(entry + 12);
      return { size: ico[entry]!, png: ico.subarray(offset, offset + ico.readUInt32LE(entry + 8)) };
    });
    expect(images.map((i) => i.size)).toEqual([16, 32, 48]);
    const { size: px, png } = images[1]!;
    const pixel = decodePng(png, px);
    // Transparent outside the rounded corner, the foreground on the frame, the page color inside.
    expect(pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(pixel(16, 3)).toEqual([0x17, 0x17, 0x17, 255]);
    expect(pixel(16, 16)).toEqual([255, 255, 255, 255]);
  });
});

/** RGBA at (x, y) of an 8-bit RGBA PNG whose rows all use filter 0, as the engine writes them. */
function decodePng(png: Buffer, size: number) {
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.subarray(at + 4, at + 8).toString() === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = size * 4 + 1;
  return (x: number, y: number) => {
    expect(raw[y * stride]).toBe(0);
    const o = y * stride + 1 + x * 4;
    return [...raw.subarray(o, o + 4)];
  };
}

describe('the pool’s login styles', () => {
  interface Style {
    name?: string;
    cognito: boolean;
    settings: unknown;
    assets: Array<{ Category: string; ColorMode: string; Extension: string; Bytes: Uint8Array }>;
    clients: Set<string>;
    created: number;
  }
  const shared = {
    settings: branding.settings as Record<string, unknown>,
    // As the fake (and Cognito) gives them back.
    assets: branding.assets.map((a) => ({ ...a, Bytes: new Uint8Array(a.Bytes) })),
  };
  /** What a stage's own style was, before they shared one: the app's name over the form. */
  const own = (app: string) => ({
    settings: { ...shared.settings, app },
    assets: [
      ...shared.assets,
      {
        Category: 'FORM_LOGO',
        ColorMode: 'LIGHT',
        Extension: 'SVG',
        Bytes: Buffer.from(`<svg>${app}</svg>`),
      },
    ],
  });

  /**
   * A pool's styles as Cognito keeps them: each on any number of clients up to `room`, a client on
   * one at a time, and a style on several clients can't be deleted. `busy` assignments are refused
   * first, as when another is under way.
   */
  function fakePool(
    initial: Array<Partial<Omit<Style, 'clients'>> & { on?: string[] }> = [],
    { room = 100, busy = 0, gone = [] as string[] } = {},
  ) {
    const styles = new Map<string, Style>();
    const calls: string[] = [];
    let clock = 0;
    const add = (style: Partial<Style>) => {
      const id = `style-${styles.size + 1}`;
      // Like Cognito: what comes back is a copy of what was sent, never the same objects.
      styles.set(id, {
        cognito: false,
        ...style,
        settings: JSON.parse(JSON.stringify(style.settings ?? null)) as unknown,
        assets: (style.assets ?? []).map((a) => ({ ...a, Bytes: new Uint8Array(a.Bytes) })),
        clients: style.clients ?? new Set(),
        created: style.created ?? ++clock,
      });
      return id;
    };
    for (const { on = [], ...style } of initial) add({ ...style, clients: new Set(on) });
    let refusals = busy;
    const find = (id: unknown) => {
      const style = styles.get(String(id));
      if (!style) throw awsError('ResourceNotFoundException');
      return style;
    };
    const described = (id: string, s: Style) => ({
      ManagedLoginBranding: {
        ManagedLoginBrandingId: id,
        UseCognitoProvidedValues: s.cognito,
        ...(s.settings === null ? {} : { Settings: s.settings }),
        Assets: s.assets,
      },
    });
    /** Pages of one, so that reading only the first shows. */
    const page = <T>(all: T[], token: unknown) => {
      const at = Number(token ?? 0);
      return { items: all.slice(at, at + 1), ...(at + 1 < all.length ? { NextToken: String(at + 1) } : {}) };
    };
    const ctx = testAws(({ name, input: i }) => {
      calls.push(name.replace(/Command$/, ''));
      switch (name) {
        case 'DescribeManagedLoginBrandingByClientCommand': {
          const held = [...styles].find(([, s]) => s.clients.has(String(i.ClientId)));
          if (!held) throw awsError('ResourceNotFoundException');
          return described(...held);
        }
        case 'DescribeManagedLoginBrandingCommand':
          return described(String(i.ManagedLoginBrandingId), find(i.ManagedLoginBrandingId));
        case 'ListManagedLoginBrandingsCommand': {
          // Newest first: the order isn't promised.
          const { items, ...next } = page([...styles].toReversed(), i.NextToken);
          return {
            ...next,
            ManagedLoginBrandings: items.map(([id, s]) => ({
              ManagedLoginBrandingId: id,
              CreationDate: new Date(s.created),
            })),
          };
        }
        case 'ListManagedLoginBrandingAssociationsCommand': {
          const { items, ...next } = page([...find(i.ManagedLoginBrandingId).clients], i.NextToken);
          return { ...next, ManagedLoginBrandingAssociations: items.map((ClientId) => ({ ClientId })) };
        }
        case 'CreateManagedLoginBrandingCommand': {
          const id = add({
            name: i.ManagedLoginBrandingName as string,
            cognito: Boolean(i.UseCognitoProvidedValues),
            settings: i.Settings,
            assets: i.Assets as Style['assets'],
          });
          return { ManagedLoginBranding: { ManagedLoginBrandingId: id } };
        }
        case 'AssociateManagedLoginBrandingCommand': {
          const client = String(i.ClientId);
          const style = find(i.ManagedLoginBrandingId);
          if (gone.includes(client)) throw awsError('ResourceNotFoundException');
          if (refusals-- > 0) throw awsError('ConcurrentModificationException');
          if (style.clients.size >= room)
            throw awsError(
              'InvalidParameterException',
              `Cannot associate branding x with client ${client} because it is already associated with the maximum of ${room} clients.`,
            );
          for (const s of styles.values()) s.clients.delete(client);
          style.clients.add(client);
          return {};
        }
        case 'DeleteManagedLoginBrandingCommand': {
          const left = [...find(i.ManagedLoginBrandingId).clients].filter((c) => !gone.includes(c));
          if (left.length) throw new Error(`deleted the style ${left.join()} shows`);
          styles.delete(String(i.ManagedLoginBrandingId));
          return {};
        }
        default:
          throw new Error(`unexpected ${name}`);
      }
    });
    const ensure = (clientId: string) =>
      ctx.run(ensureLoginStyle({ userPoolId: 'pool', clientId, name: 'encore--prod', branding }));
    const converge = () => ctx.run(convergeLoginStyles('pool', branding));
    /** Each style's clients, by its id. */
    const held = () => Object.fromEntries([...styles].map(([id, s]) => [id, [...s.clients].toSorted()]));
    return { ensure, converge, held, styles, calls, logs: ctx.logs };
  }

  it.effect('makes the platform’s style for the first client, and shares it with the next', () =>
    Effect.gen(function* () {
      const f = fakePool();
      yield* f.ensure('c1');
      expect(f.styles.get('style-1')).toMatchObject({ name: 'platform', cognito: false, ...shared });
      yield* f.ensure('c2');
      expect(f.held()).toEqual({ 'style-1': ['c1', 'c2'] });
      expect(f.calls.filter((c) => c.startsWith('Create'))).toHaveLength(1);
    }),
  );

  it.effect('costs one read for a client that shows it already', () =>
    Effect.gen(function* () {
      const f = fakePool([{ ...shared, on: ['c1'] }]);
      yield* f.ensure('c1');
      expect(f.calls).toEqual(['DescribeManagedLoginBrandingByClient']);
      expect(f.logs).toEqual([]);
    }),
  );

  it.effect('moves a client off anything else: its own style, Cognito’s, or a changed one', () =>
    Effect.gen(function* () {
      const [logo, ...rest] = shared.assets;
      for (const other of [
        own('encore'),
        { cognito: true },
        { ...shared, settings: { categories: { global: { colorSchemeMode: 'LIGHT' } } } },
        { ...shared, assets: [{ ...logo!, Bytes: Buffer.from('<svg/>') }, ...rest] },
        { ...shared, assets: rest },
      ]) {
        const f = fakePool([
          { ...other, on: ['c1'] },
          { ...shared, on: ['c2'] },
        ]);
        yield* f.ensure('c1');
        expect(f.held()).toEqual({ 'style-1': [], 'style-2': ['c1', 'c2'] });
      }
    }),
  );

  it.effect('tries again while another stage is being put on the style', () =>
    Effect.gen(function* () {
      const f = fakePool([{ ...shared, on: ['c1'] }], { busy: 3 });
      yield* f.ensure('c2');
      expect(f.held()).toEqual({ 'style-1': ['c1', 'c2'] });
    }),
  );

  it.effect('fills the oldest style with room, and makes a twin once all are full', () =>
    Effect.gen(function* () {
      const f = fakePool(
        [
          { ...shared, on: ['c1', 'c2'] },
          { ...shared, on: ['c3'] },
        ],
        { room: 2 },
      );
      yield* f.ensure('c4');
      expect(f.held()).toEqual({ 'style-1': ['c1', 'c2'], 'style-2': ['c3', 'c4'] });
      yield* f.ensure('c5');
      expect(f.held()).toMatchObject({ 'style-3': ['c5'] });
      expect(f.styles.get('style-3')).toMatchObject(shared);
    }),
  );

  it.effect('fails when a style can’t be assigned for any other reason', () =>
    Effect.gen(function* () {
      const f = fakePool([shared], { gone: ['c1'] });
      expect(yield* rejection(f.ensure('c1'))).toThrow('ResourceNotFoundException');
    }),
  );

  it.effect('converges: every client on the platform’s style, and the others deleted', () =>
    Effect.gen(function* () {
      const f = fakePool([
        { ...own('encore'), on: ['c1'] },
        { ...own('orbit'), on: ['c2', 'c3'] },
        // A destroyed stage's, from when Cognito began to keep them.
        own('orbit'),
      ]);
      expect(yield* f.converge()).toEqual({ moved: 3, deleted: 3 });
      expect([...f.styles.values()].map((s) => [...s.clients].toSorted())).toEqual([['c1', 'c2', 'c3']]);
      f.calls.length = 0;
      expect(yield* f.converge()).toEqual({ moved: 0, deleted: 0 });
      expect(f.calls).toEqual(['ListManagedLoginBrandings', 'DescribeManagedLoginBranding']);
    }),
  );

  it.effect('converges across full styles, and past a client deleted meanwhile', () =>
    Effect.gen(function* () {
      const f = fakePool(
        [
          { ...shared, on: ['c1'] },
          { ...own('orbit'), on: ['c2', 'c3', 'c4', 'c5'] },
        ],
        { room: 2, gone: ['c3'] },
      );
      yield* f.converge();
      expect([...f.styles.values()].map((s) => [...s.clients].toSorted())).toEqual([
        ['c1', 'c2'],
        ['c4', 'c5'],
      ]);
    }),
  );

  it.effect('leaves a pool without styles alone', () =>
    Effect.gen(function* () {
      const f = fakePool();
      expect(yield* f.converge()).toEqual({ moved: 0, deleted: 0 });
      expect(f.styles.size).toBe(0);
    }),
  );
});
