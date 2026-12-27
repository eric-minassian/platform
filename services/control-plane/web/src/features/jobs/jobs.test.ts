import { describe, expect, it } from '@effect/vitest';
import type { DeadLetterItem, TelemetryEvent, TraceSummary, Use } from '@ericminassian/platform-core';
import { jobHealth } from '#domain/jobs';
import { attemptsOf } from './attempts.ts';
import { besideLetters } from './DeadLetters.ts';
import { stepsOf } from './Path.ts';
import { attemptOf, errorParts, payloadGist, runIn, runOf } from './run.ts';
import { isByHand, stripFor } from './Schedule.ts';
import { type JobTarget, whyUnsendable } from './send.ts';

describe('a run', () => {
  it('is told from another by what it was given', () => {
    expect(payloadGist('{"source":"src_27","reason":"manual"}')).toBe('src_27 · manual');
    expect(payloadGist('{"ids":[1,2],"by":{"id":1},"force":true}')).toBe('[2] · {…} · true');
    // A line keeps the start of a long one: what's whole in it is still said.
    expect(payloadGist('{"source":"src_27","note":"cut sho')).toBe('src_27');
    expect(payloadGist('not json')).toBe('not json');
    expect(payloadGist('')).toBeUndefined();
    expect(payloadGist(JSON.stringify('x'.repeat(500)))!.length).toBeLessThan(130);
  });

  it('ended with an error that has a name, or only words', () => {
    expect(errorParts('TypeError: x is not a function: y')).toEqual({
      name: 'TypeError',
      message: 'x is not a function: y',
    });
    expect(errorParts('it broke: badly')).toEqual({ message: 'it broke: badly' });
  });

  it('is found by its row’s id, whose trace can have dots of its own', () => {
    expect(runOf('1-abc.1767225600000')).toEqual({ trace: '1-abc', at: 1_767_225_600_000 });
    expect(runOf('1-abc')).toEqual({ trace: '1-abc' });
    expect(runOf('a.b')).toEqual({ trace: 'a.b' });
  });

  it('is the try that started then, without the others or the request that queued it', () => {
    const job = (invocation: string, ts: number) =>
      ({
        t: 'job',
        kind: 'queue',
        name: 'refresh',
        ts,
        dur: 100,
        inv: invocation,
        trace: 'T',
        out: 'ok',
      }) as unknown as TelemetryEvent;
    const one = job('i1', 1_100);
    const two = job('i2', 5_100);
    const queued = { t: 'req', ts: 900, dur: 50, trace: 'T', inv: 'i0' } as unknown as TelemetryEvent;
    const refresh = { kind: 'queue', name: 'refresh' } as const;
    expect(runIn([queued, one, two], refresh, 1_000)?.event).toBe(one);
    expect(runIn([queued, one, two], refresh, undefined)?.event).toBe(two);
    expect(runIn([queued, one, two], refresh, 5_000)?.events).not.toContain(one);
    expect(runIn([queued], refresh, undefined)).toBeUndefined();
  });

  it('says which try it was, of how many while that’s known', () => {
    expect(attemptOf({ attempt: 2 }, 3)).toBe('2 of 3');
    expect(attemptOf({}, undefined)).toBe('1');
  });
});

describe('a job’s path', () => {
  it('is what starts it, the busiest first, and what it does to each, by kind', () => {
    const use = (from: string, to: string, mode: Use['mode'], calls: number, errors = 0): Use => ({
      from,
      to,
      mode,
      calls,
      errors,
      ms: 0,
    });
    const node = 'queue:refresh';
    expect(
      stepsOf(
        [
          use('cron:poll', node, 'send', 5),
          use('route:POST /api/refresh', node, 'send', 50),
          use(node, 'collection:items', 'write', 9, 1),
          use(node, 'collection:sources', 'write', 90, 2),
          use(node, 'channel:updates', 'send', 1),
          use(node, 'queue:notify', 'send', 1),
          use(node, node, 'send', 8),
          use('queue:other', 'collection:items', 'write', 9),
        ],
        node,
      ),
    ).toEqual({
      from: ['route:POST /api/refresh', 'cron:poll'],
      steps: [
        { verb: 'writes', to: ['collection:sources', 'collection:items'], errors: 3 },
        { verb: 'sends to', to: ['queue:notify'], errors: 0 },
        { verb: 'publishes', to: ['channel:updates'], errors: 0 },
      ],
    });
  });
});

describe('a cron’s runs', () => {
  const HOURLY = '0 * * * *';
  const ts = (time: string) => `2026-01-05T${time}.000Z`;

  it('are its own when they start on time, and someone’s when they don’t', () => {
    expect(isByHand({ ts: ts('10:00:02') }, HOURLY, undefined)).toBe(false);
    expect(isByHand({ ts: ts('10:20:00') }, HOURLY, undefined)).toBe(true);
    // Its first try was on time.
    expect(isByHand({ ts: ts('10:20:00'), attempt: 2 }, HOURLY, undefined)).toBe(false);
    // No times to be off.
    expect(isByHand({ ts: ts('10:20:00') }, 'rate(1 hour)', undefined)).toBe(false);
  });

  it('are drawn over days, over hours when there are many, and not at all past that', () => {
    const now = Date.parse(ts('10:30:00'));
    const days = stripFor('0 7 * * *', undefined, now, true);
    expect(days).toMatchObject({ unit: 'day', from: Date.parse('2026-01-02T00:00:00Z') });
    expect(days?.ticks).toHaveLength(8);
    expect(stripFor(HOURLY, undefined, now, true)).toMatchObject({
      unit: 'hours',
      from: Date.parse('2026-01-04T22:00:00Z'),
      to: Date.parse('2026-01-05T22:00:00Z'),
    });
    expect(stripFor('* * * * *', undefined, now, true)).toBeUndefined();
    expect(stripFor('rate(1 hour)', undefined, now, true)).toBeUndefined();
  });
});

describe('dead letters', () => {
  it('pass focus to the next that stays, else the one before', () => {
    const letters = ['a', 'b', 'c', 'd'].map((id) => ({ id }) as DeadLetterItem);
    expect(besideLetters(letters, ['b'])).toBe('c');
    expect(besideLetters(letters, ['b', 'c'])).toBe('d');
    expect(besideLetters(letters, ['c', 'd'])).toBe('b');
    expect(besideLetters(letters, ['a', 'b', 'c', 'd'])).toBeNull();
  });

  it('are what their job’s last runs of the same payload left, up to when they were given up on', () => {
    const letter = {
      id: 'm1',
      kind: 'queue',
      name: 'refresh',
      attempts: 2,
      failedAt: '2026-12-01T10:10:00.000Z',
      preview: '{"source":"src_19","note":"cut sho',
    } as unknown as DeadLetterItem;
    const run = (
      trace: string,
      time: string,
      payload: string | undefined = '{"source":"src_19","note":"cut',
    ) => ({ trace, ts: `2026-12-01T${time}.000Z`, payload }) as unknown as TraceSummary;
    const runs = [
      run('since', '11:00:00'),
      run('second', '10:09:00'),
      run('first', '10:00:00'),
      run('other', '10:05:00', '{"source":"src_20"}'),
      run('unsaid', '10:06:00', ''),
      run('earlier', '06:00:00'),
    ];
    expect(attemptsOf(letter, runs).map(({ trace }) => trace)).toEqual(['first', 'second']);
    // One that doesn't say how many it had takes the last few.
    expect(attemptsOf({ ...letter, attempts: null }, runs)).toHaveLength(3);
    expect(attemptsOf({ ...letter, failedAt: null }, runs)).toEqual([]);
  });
});

describe('how a job is doing', () => {
  it('is failing past one in twenty, or while its alert fires', () => {
    expect(jobHealth({ ok: 100, error: 0, dead: 0 }).text).toBe('Healthy');
    expect(jobHealth({ ok: 99, error: 1, dead: 0 }).text).toBe('Some failures');
    expect(jobHealth({ ok: 9, error: 1, dead: 0 }).text).toBe('Failing');
    expect(jobHealth({ ok: 100, error: 0, dead: 0, firing: true })).toEqual({ tone: 'bad', text: 'Failing' });
    expect(jobHealth({ ok: 0, error: 0, dead: 0 }).text).toBe('No runs');
    expect(jobHealth({ ok: 0, error: 0, dead: 1 }).text).toBe('Some failures');
  });
});

describe('starting a job by hand', () => {
  const target: JobTarget = { kind: 'queue', name: 'stages', declared: true, logged: true };

  it('is for jobs the live deployment has, and never the platform’s own', () => {
    expect(whyUnsendable('atlas', 'prod', target)).toBeUndefined();
    expect(whyUnsendable('atlas', 'prod', { ...target, declared: false })).toBe(
      'The deployment live on prod doesn’t have stages',
    );
    expect(whyUnsendable('platform', 'prod', target)).toMatch(/only the platform sends them/);
  });
});
