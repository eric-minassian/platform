import { describe, expect, it } from '@effect/vitest';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Option } from 'effect';
import { PAGE_CODE } from './pages/code.ts';
import { AppRoute } from './routes.ts';

const parse = (url: string) => Option.getOrThrow(AppRoute.parse(url));

describe('routes', () => {
  it('read the URLs the console has always written', () => {
    const logs = parse(
      `/apps/atlas/logs?stage=pr-41&range=6h&q=timeout&f=${encodeURIComponent('{"levels":["error"]}')}&live=true`,
    );
    expect(logs._tag).toBe('Logs');
    expect(logs).toMatchObject({
      params: { app: 'atlas' },
      search: { stage: 'pr-41', range: '6h', q: 'timeout', f: { levels: ['error'] }, live: true },
    });
    // A string that would read back as a number was quoted; a quoted phrase was quoted again.
    expect(parse('/apps/atlas/logs?q=%22123%22').search).toMatchObject({ q: '123' });
    expect(parse(`/apps/atlas/logs?q=${encodeURIComponent('"\\"a b\\""')}`).search).toMatchObject({
      q: '"a b"',
    });
    expect(parse('/apps/atlas?from=1700000000000&to=1700003600000').search).toMatchObject({
      from: 1700000000000,
      to: 1700003600000,
    });
    expect(parse('/apps/atlas/traces/abc123?at=1700000000000')).toMatchObject({
      _tag: 'Trace',
      params: { trace: 'abc123' },
      search: { at: 1700000000000 },
    });
    const events = parse(
      `/apps/atlas/events?tab=funnels&steps=${encodeURIComponent('[{"kind":"page","route":"/"},{"kind":"event","name":"signup"}]')}&within=1d`,
    );
    expect(events.search).toMatchObject({ tab: 'funnels', within: '1d' });
    expect((events.search as { steps?: unknown[] }).steps).toHaveLength(2);
  });

  it('drop a value that does not decode rather than failing the page', () => {
    const route = parse('/apps/atlas/errors?status=bogus&fp=abc&from=nope');
    expect(route._tag).toBe('Errors');
    expect(route.search).toEqual({ fp: 'abc' });
  });

  it('write a string that would read as JSON the way the console always did', () => {
    expect(AppRoute.Logs.href({ params: { app: AppName.make('atlas') }, search: { q: '123' } })).toBe(
      '/apps/atlas/logs?q=%22123%22',
    );
    expect(AppRoute.Logs.href({ params: { app: AppName.make('atlas') }, search: { q: 'level:error' } })).toBe(
      '/apps/atlas/logs?q=level%3Aerror',
    );
  });

  it('name paths no page answers', () => {
    expect(parse('/apps/atlas/nope')._tag).toBe('AppNotFound');
    expect(parse('/nope')._tag).toBe('NotFound');
  });

  // `preload.ts` starts the URL's page before the console's code has run, so it can't parse the route.
  it("know every route's page by the route's own path", () => {
    const paths = (entries: Record<string, { readonly path: string }>) =>
      Object.fromEntries(Object.entries(entries).map(([tag, { path }]) => [tag, path]));
    expect(paths(PAGE_CODE)).toEqual(paths(AppRoute.routes));
  });
});
