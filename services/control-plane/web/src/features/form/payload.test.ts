import { describe, expect, it } from '@effect/vitest';
import { FormMessage } from './form.ts';
import { payloadLines } from './lines.ts';
import {
  blankPayload,
  payloadAfter,
  PayloadMessage,
  type PayloadState,
  payloadState,
  readPayload,
  schemaName,
  unnamedMark,
} from './payload.ts';
import { PAYLOAD_SHOWN_CHARS, payloadText } from './PayloadCode.ts';

const SCHEMA = {
  $ref: '#/$defs/Refresh',
  $defs: {
    Refresh: {
      type: 'object',
      required: ['source', 'count'],
      properties: {
        source: { type: 'string', pattern: '^src_' },
        count: { type: 'number' },
        reason: { type: 'string' },
      },
    },
  },
};
const typed = (state: PayloadState, text: string) =>
  payloadAfter(state, PayloadMessage.TypedPayload({ text }));

describe('a payload being written', () => {
  it('starts as the plainest the schema has, in a form; without a schema, as JSON', () => {
    expect(payloadState(blankPayload(SCHEMA), SCHEMA).as).toBe('form');
    // No text is a `source` until someone writes one: its pattern refuses the empty one.
    expect(blankPayload(SCHEMA)).toEqual({ count: 0 });
    expect(payloadState(blankPayload(undefined), undefined)).toMatchObject({ as: 'json' });
    expect(readPayload(payloadState({}, undefined), undefined).refused).toBeUndefined();
    expect(schemaName(SCHEMA)).toBe('Refresh');
  });

  it('is refused while it doesn’t match, doesn’t parse, or is too large', () => {
    const start = payloadState(blankPayload(SCHEMA), SCHEMA);
    expect(readPayload(start, SCHEMA).refused).toBe('Needs source');
    expect(readPayload(typed(start, '{"count":"one","source":"src_1"}'), SCHEMA).refused).toBe(
      'It doesn’t match Refresh',
    );
    const good = typed(start, '{"count":1,"source":"src_1"}');
    expect(readPayload(good, SCHEMA).refused).toBeUndefined();
    const broken = typed(good, '{"count":1,');
    expect(readPayload(broken, SCHEMA).refused).toBe('It isn’t valid JSON');
    // What it last read as is kept for the form.
    expect(readPayload(broken, SCHEMA).value).toEqual({ source: 'src_1', count: 1 });
    expect(readPayload(good, SCHEMA, 10).refused).toMatch(/^It’s .*, and at most 10/);
  });

  it('is sent with its fields in the schema’s order, and what the schema doesn’t name after them', () => {
    const state = typed(payloadState({}, SCHEMA), '{"extra":1,"reason":"r","count":2,"source":"src_1"}');
    expect(Object.keys(readPayload(state, SCHEMA).value as object)).toEqual([
      'source',
      'count',
      'reason',
      'extra',
    ]);
  });

  it('is in the order of the alternative it is, for a union', () => {
    const one = (type: string, field: string) => ({
      type: 'object',
      required: ['type', field],
      properties: { type: { type: 'string', enum: [type] }, [field]: { type: 'string' } },
    });
    const union = { anyOf: [one('a', 'x'), one('b', 'y')] };
    const state = typed(payloadState({}, union), '{"y":"1","type":"b"}');
    expect(Object.keys(readPayload(state, union).value as object)).toEqual(['type', 'y']);
  });

  it('keeps what was typed when the view changes', () => {
    const state = typed(payloadState(blankPayload(SCHEMA), SCHEMA), '{"source":"src_1","count":1}');
    const form = payloadAfter(state, PayloadMessage.PickedPayloadView({ as: 'form' }));
    expect(form).toMatchObject({ as: 'form', typed: null });
    const edited = payloadAfter(
      form,
      PayloadMessage.EditedPayload({
        message: FormMessage.SetField({ path: ['payload', 'source'], value: 'src_2' }),
      }),
    );
    expect(readPayload(edited, SCHEMA).value).toEqual({ source: 'src_2', count: 1 });
  });
});

describe('a payload to read', () => {
  it('is indented when it’s JSON, and itself when it isn’t', () => {
    expect(payloadText('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', json: true });
    expect(payloadText('{"a":')).toEqual({ text: '{"a":', json: false });
    expect(payloadText({ a: 1 }).json).toBe(true);
    expect(PAYLOAD_SHOWN_CHARS).toBeLessThan(20_000);
  });
});

describe('a payload under review', () => {
  it('is each of its fields, against what it was sent as before', () => {
    expect(
      payloadLines({ a: 1, b: 2, c: 3 }, { value: { a: 1, b: 9, d: 4 } }).lines.map(
        (line) => `${line.kind} ${line.field} ${line.value}`,
      ),
    ).toEqual(['same a 1', 'removed b 9', 'added b 2', 'removed d 4', 'added c 3']);
    expect(payloadLines('text').lines).toEqual([{ kind: 'added', field: 'payload', value: '"text"' }]);
  });

  it('marks what’s sent that its schema doesn’t name', () => {
    const next = { source: 'src_1', count: 1, extra: true };
    const { lines } = payloadLines(next, { value: { source: 'src_1', old: 1 } }, unnamedMark(next, SCHEMA));
    expect(
      lines.filter((line) => line.mark !== undefined).map((line) => `${line.field}: ${line.mark}`),
    ).toEqual(['extra: Not in Refresh']);
  });

  it('is cut where it’s long, by field and by value', () => {
    const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, i]));
    expect(payloadLines(wide)).toMatchObject({ more: 20 });
    expect(payloadLines({ a: 'x'.repeat(5_000) }).lines[0]!.value.length).toBeLessThan(1_100);
  });
});
