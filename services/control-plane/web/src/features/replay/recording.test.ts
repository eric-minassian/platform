import { describe, expect, it } from '@effect/vitest';
import { readRecording } from './recording.ts';

const T = 1_000_000;
const el = (id: number, tagName: string, attributes: object = {}, childNodes: unknown[] = []) => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes,
});
const text = (id: number, textContent: string) => ({ type: 3, id, textContent });
const click = (at: number, id: number) => ({
  type: 3,
  timestamp: T + at,
  data: { source: 2, type: 2, id, x: 0, y: 0 },
});
const move = (at: number) => ({
  type: 3,
  timestamp: T + at,
  data: { source: 1, positions: [{ x: 0, y: 0, id: 1, timeOffset: 0 }] },
});

const page = [
  { type: 4, timestamp: T, data: { href: 'https://atlas.example.com/sources', width: 1280, height: 800 } },
  {
    type: 2,
    timestamp: T + 1,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          el(2, 'html', {}, [
            el(3, 'body', {}, [
              el(4, 'button', { class: 'btn primary' }, [text(5, 'Refresh  now')]),
              el(6, 'td', { class: 'health wide' }),
              el(7, 'input', { id: 'q' }),
              el(8, 'p', {}, [text(9, '****** ***')]),
              el(10, 'button', { 'aria-label': 'Close' }, [text(11, '×')]),
            ]),
          ]),
        ],
      },
    },
  },
];

describe('a recording', () => {
  it('names what was clicked by its words, else by its id or class', () => {
    const { clicks, host } = readRecording([
      ...page,
      click(100, 4),
      click(200, 5),
      click(300, 6),
      click(400, 7),
      click(500, 9),
      click(600, 10),
      click(700, 3),
      click(800, 99),
    ]);
    expect(host).toBe('atlas.example.com');
    expect(clicks.map((each) => each.target)).toEqual([
      'button › Refresh now',
      'button › Refresh now',
      'td.health',
      'input#q',
      'p',
      'button › Close',
      'the page',
      'the page',
    ]);
  });

  it('knows what the page added after it loaded', () => {
    const added = {
      type: 3,
      timestamp: T + 50,
      data: { source: 0, adds: [{ parentId: 3, nextId: null, node: el(20, 'a', {}, [text(21, 'Search')]) }] },
    };
    expect(readRecording([...page, added, click(100, 21)]).clicks).toEqual([
      { ts: T + 100, target: 'a › Search' },
    ]);
  });

  it('names what was clicked by what it said then, however the page changed it', () => {
    const mutation = (at: number, data: object) => ({
      type: 3,
      timestamp: T + at,
      data: { source: 0, texts: [], attributes: [], removes: [], adds: [], ...data },
    });
    const { clicks } = readRecording([
      ...page,
      click(100, 4),
      mutation(110, { texts: [{ id: 5, value: 'Refreshing' }] }),
      click(200, 4),
      // Its text node replaced, by two: the last is added first, as the first is placed before it.
      mutation(210, {
        removes: [{ parentId: 4, id: 5 }],
        adds: [
          { parentId: 4, nextId: null, node: el(31, 'b', {}, []) },
          { parentId: 4, nextId: 31, node: text(30, 'Refreshed') },
          { parentId: 31, nextId: null, node: text(32, 'just now') },
        ],
      }),
      click(300, 4),
      // Moved: taken out of one place and added in another, as it was.
      mutation(310, {
        removes: [{ parentId: 4, id: 31 }],
        adds: [
          { parentId: 6, nextId: null, node: el(31, 'b', {}, []) },
          { parentId: 31, nextId: null, node: text(32, 'just now') },
        ],
      }),
      click(400, 4),
      click(500, 6),
      mutation(510, { attributes: [{ id: 10, attributes: { 'aria-label': 'Close the panel' } }] }),
      click(600, 10),
      mutation(610, { attributes: [{ id: 10, attributes: { 'aria-label': null } }] }),
      click(700, 10),
    ]);
    expect(clicks.map((each) => each.target)).toEqual([
      'button › Refresh now',
      'button › Refreshing',
      'button › Refreshed just now',
      'button › Refreshed',
      'td › just now',
      'button › Close the panel',
      'button › ×',
    ]);
  });

  it('is idle between two things done more than ten seconds apart, and to its end', () => {
    const changed = { type: 3, timestamp: T + 60_000, data: { source: 0, adds: [] } };
    expect(readRecording([...page, move(1_000), move(9_000), move(30_000), changed]).idle).toEqual([
      { from: T + 9_000, to: T + 30_000 },
      { from: T + 30_000, to: T + 60_000 },
    ]);
  });
});
