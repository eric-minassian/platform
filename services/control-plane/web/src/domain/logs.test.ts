import { assert, describe, it } from '@effect/vitest';
import type { LogsFilters } from './logs.ts';
import { askedFor, chipsOf, failedWith, lineFilters, readTyped, requestFilters } from './logs.ts';

const known = { deployments: ['01kc4e2v9ntasgq7dp'], jobs: ['queue:refresh', 'cron:digest'] };

describe('carrying filters between requests and lines', () => {
  it('says each in the other view’s words, and leaves out what it can’t say', () => {
    const f: LogsFilters = {
      kind: 'req',
      outcome: 'error',
      routes: ['GET /api/search', 'POST /api/search'],
      status: ['5xx'],
      jobs: ['queue:refresh'],
      minMs: 500,
    };
    assert.deepStrictEqual(lineFilters(f), {
      levels: ['error'],
      streams: ['web'],
      routes: ['/api/search'],
      status: ['5xx'],
    });
    assert.deepStrictEqual(
      requestFilters({ levels: ['error'], streams: ['worker'], routes: ['/api/search'], trace: 'abcd1234' }),
      { kind: 'job', outcome: 'error', routes: ['/api/search'], trace: 'abcd1234' },
    );
    // Two levels or two streams aren't one outcome or one kind.
    assert.deepStrictEqual(requestFilters({ levels: ['error', 'warn'], streams: ['web', 'worker'] }), {});
  });
});

describe('what’s typed', () => {
  it('reads key:value parts as filters and keeps the rest as text', () => {
    assert.deepStrictEqual(readTyped('requests', 'timeout status:503 route:GET /api/search', {}, known), {
      q: 'timeout',
      f: { status: ['5xx'], routes: ['GET /api/search'] },
    });
    assert.deepStrictEqual(
      readTyped('requests', 'job:refresh deploy:tasgq7dp duration:>1.5s source:worker', {}, known),
      { q: '', f: { jobs: ['queue:refresh'], revs: known.deployments, minMs: 1_500, kind: 'job' } },
    );
    assert.deepStrictEqual(readTyped('lines', 'level:warning source:server route:GET /a', {}, known), {
      q: '',
      f: { levels: ['warn'], streams: ['web'], routes: ['/a'] },
    });
  });

  it('leaves as text what names no filter, or no value of one', () => {
    for (const typed of [
      'status:nope',
      'colour:red',
      'job:unknown',
      'http://example.com/a',
      '{ $.status >= 500 }',
    ])
      assert.deepStrictEqual(readTyped('requests', typed, {}, known), { q: typed, f: {} });
    // Lines have no job or duration to filter by.
    assert.deepStrictEqual(readTyped('lines', 'job:refresh', {}, known), { q: 'job:refresh', f: {} });
  });

  it('adds to what’s in force, once', () => {
    assert.deepStrictEqual(readTyped('lines', 'status:500', { status: ['5xx'] }, known).f, {
      status: ['5xx'],
    });
    assert.deepStrictEqual(readTyped('lines', 'status:404', { status: ['5xx'] }, known).f, {
      status: ['5xx', '4xx'],
    });
  });
});

describe('chips', () => {
  it('names each condition, and what’s left without it', () => {
    const f: LogsFilters = { kind: 'job', jobs: ['queue:refresh'], status: ['4xx', '5xx'], minMs: 1_000 };
    const chips = chipsOf(f);
    assert.deepStrictEqual(
      chips.map((c) => `${c.field} ${c.value}`),
      ['status 4xx', 'status 5xx', 'source worker', 'job queue refresh', 'duration ≥ 1.0s'],
    );
    assert.deepStrictEqual(chips[0]!.without, { ...f, status: ['5xx'] });
    assert.deepStrictEqual(chips[2]!.without, { jobs: f.jobs, status: f.status, minMs: 1_000 });
    assert.strictEqual(askedFor('src_27', { outcome: 'error' }), '“src_27” · outcome failed');
  });
});

it('names what a run failed with by the error’s name', () => {
  assert.strictEqual(failedWith('FetchError: 429 Too Many Requests'), 'FetchError');
  assert.strictEqual(failedWith('boom'), 'boom');
  assert.strictEqual(failedWith('it broke: badly'), 'it broke: badly');
  assert.strictEqual(failedWith(undefined), undefined);
});
