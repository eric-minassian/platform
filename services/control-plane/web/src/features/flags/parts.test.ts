import { describe, expect, it } from '@effect/vitest';
import { flagFromShape, flagShapeOf } from './parts.ts';

describe('a flag from its link', () => {
  it('the shape a link carries draws back as the same shape', () => {
    for (const shape of [
      { variants: 'list,cards', held: 'x_layout' },
      { declared: false, pins: 1, exposed: false },
      { held: 'x_health' },
      { variants: 'a,b,c', pins: 3 },
    ]) {
      const flag = flagFromShape('f', shape);
      expect(flag).toBeDefined();
      const back = Object.fromEntries(Object.entries(flagShapeOf(flag!)).filter(([, v]) => v !== undefined));
      expect(back).toEqual(shape);
    }
  });

  it('a link that says nothing gives nothing: the page guesses an on-or-off flag', () => {
    expect(flagFromShape('f', {})).toBeUndefined();
  });
});
