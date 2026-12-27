// @vitest-environment jsdom
import { describe, expect, it } from '@effect/vitest';
import { putBack, revealCell } from './grid.ts';

/**
 * A grid `width` wide, whose cursor is on a cell 260px wide that starts `left` in; jsdom lays nothing out.
 */
const grid = (left: number) => {
  document.body.innerHTML =
    '<div class="db-grid-wrap"><table><tbody><tr><td data-cell="a" tabindex="0"></td></tr></tbody></table></div>';
  const wrap = document.querySelector<HTMLElement>('.db-grid-wrap')!;
  const cell = document.querySelector<HTMLElement>('td')!;
  const size = { width: 1198 };
  Object.defineProperty(wrap, 'clientWidth', { get: () => size.width });
  Object.defineProperty(wrap, 'clientHeight', { get: () => 500 });
  wrap.getBoundingClientRect = () => new DOMRect(0, 0, size.width, 500);
  cell.getBoundingClientRect = () => new DOMRect(left - wrap.scrollLeft, 0, 260, 32);
  return { wrap, cell, size };
};

describe('a document’s panel over the grid', () => {
  it('moves the columns to the cursor’s cell only while it’s open', () => {
    const { wrap, cell, size } = grid(544);
    size.width = 778;
    revealCell(cell, false);
    expect(wrap.scrollLeft).toBe(26);
    size.width = 1198;
    putBack(wrap);
    expect(wrap.scrollLeft).toBe(0);
  });

  it('leaves them where someone has scrolled to since', () => {
    const { wrap, cell, size } = grid(544);
    size.width = 778;
    revealCell(cell, false);
    wrap.scrollLeft = 300;
    size.width = 1198;
    putBack(wrap);
    expect(wrap.scrollLeft).toBe(300);
  });

  it('keeps the cursor’s cell in view where it went further', () => {
    const { wrap, cell, size } = grid(1100);
    size.width = 778;
    revealCell(cell, false);
    expect(wrap.scrollLeft).toBe(582);
    size.width = 1198;
    putBack(wrap);
    expect(wrap.scrollLeft).toBe(162);
  });
});
