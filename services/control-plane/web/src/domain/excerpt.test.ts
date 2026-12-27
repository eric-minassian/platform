import { describe, expect, it } from 'vitest';
import { excerpt, excerpts } from './excerpt.ts';

const long = (middle: string) => `${'a'.repeat(5_000)}${middle}${'z'.repeat(5_000)}`;

describe('long values in a review', () => {
  it('are whole while they fit', () => {
    expect(excerpts(['one', 'two'], 400)).toEqual(['one', 'two']);
    expect(excerpt('one', 400)).toBe('one');
  });

  it('show where they differ, however far in that is', () => {
    const [before, after] = excerpts([long('"daily"'), long('"weekly"')], 400);
    expect(before).toContain('"daily"');
    expect(after).toContain('"weekly"');
    for (const text of [before!, after!]) {
      expect(text.length).toBeLessThan(410);
      expect(text).toMatch(/^….*…$/);
    }
  });

  it('show three versions of a conflict at the same place', () => {
    const three = excerpts([long('one'), long('two'), long('three')], 400);
    expect(three.map((text) => /a(one|two|three)z/.exec(text)?.[1])).toEqual(['one', 'two', 'three']);
  });

  it('show how a change that is itself too long begins and ends', () => {
    const [, after] = excerpts([long(''), long(`<${'b'.repeat(3_000)}>`)], 400);
    expect(after).toMatch(/a<b+ … b+>z/);
    expect(after!.length).toBeLessThan(420);
  });

  it('start at the start when there is nothing to compare, and never split a character', () => {
    expect(excerpt('a'.repeat(1_000), 400)).toBe(`${'a'.repeat(400)}…`);
    expect(excerpt('😀'.repeat(1_000), 401)).toBe(`${'😀'.repeat(200)}…`);
  });
});
