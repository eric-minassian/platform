import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { HtmlPlay } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { forgetsLocal, keepsLocal } from '../testing/storage.ts';
import { awaited, heldHeight, heldRoom, heldRows, sectionRoom, sectionsOr, Slots } from './held.ts';

/** A browser that drew these shapes before, by memory and key. */
const drew = (shapes: Readonly<Record<string, Readonly<Record<string, unknown>>>>) =>
  keepsLocal({
    getItem: (key) => {
      const kept = shapes[key.replace('platform-console:', '')];
      return kept === undefined ? null : JSON.stringify(kept);
    },
    setItem: () => {},
  });

/** A window as narrow as a phone's. */
const onPhone = () =>
  Object.defineProperty(globalThis, 'matchMedia', {
    value: () => ({ matches: true }),
    configurable: true,
    writable: true,
  });

afterEach(() => {
  forgetsLocal();
  Reflect.deleteProperty(globalThis, 'matchMedia');
});

/** A line of two facts, the first of them read, or still on its way. */
const Line = Html.component({
  name: 'Line',
  props: Schema.Struct({ age: Schema.optional(Schema.String), size: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.p.children(
      Slots(h, {
        key: 'file:cover.png',
        like: 'file',
        items: [h.props.age, null, h.props.size],
        usual: [null, null, 40],
      }),
    ),
});

const slots = (props: { readonly age?: string; readonly size?: string }) =>
  HtmlPlay.make(Line, props).pipe(
    Effect.map((play) =>
      Locator.all(play.root.container, Locator.attr('data-slot')).map((node) => ({
        at: node.attrs?.['data-slot'],
        text: Locator.textOf(node),
        width: /width:([^;]+)/.exec(node.attrs?.['style'] ?? '')?.[1],
      })),
    ),
    Effect.provide(TestHost.layer()),
    Effect.scoped,
  );

describe('the room things keep while they are read', () => {
  it('a list stands with as many rows as it last had, each as tall; one never seen, with the usual', () => {
    drew({ heights: { 'jobs:atlas/prod': [52, 69, 52] } });
    expect(heldRows('jobs:atlas/prod', 5)).toEqual([
      { height: '52px' },
      { height: '69px' },
      { height: '52px' },
    ]);
    expect(heldRows('jobs:inbox/prod', 2)).toEqual([{}, {}]);
    // One that was empty holds none.
    drew({ heights: { 'jobs:atlas/prod': [] } });
    expect(heldRows('jobs:atlas/prod', 5)).toEqual([]);
  });

  it('a phone remembers its own shapes', () => {
    drew({ heights: { card: [120], 'phone:card': [180] } });
    expect(heldHeight('card')).toBe('120px');
    onPhone();
    expect(heldHeight('card')).toBe('180px');
  });

  it('a part lets go of its room once all of it is read', () => {
    drew({ heights: { card: [120] }, sections: { page: [{ title: 'What', height: 300 }] } });
    expect(heldRoom('card', true)).toEqual({ minHeight: '120px', alignContent: 'start' });
    expect(heldRoom('card', false).minHeight).toBeUndefined();
    expect(sectionRoom('page', 'What', true).minHeight).toBe('300px');
    expect(sectionRoom('page', 'Why', true).minHeight).toBeUndefined();
    expect(sectionRoom('page', 'What', false).minHeight).toBeUndefined();
  });

  it('sections never drawn are as tall as their kind usually is, on a phone or a wide window', () => {
    const usual = [{ title: 'What', height: 140, phone: 214 }];
    drew({ sections: { seen: [{ title: 'What', height: 300 }] } });
    expect(sectionsOr(usual, 'seen')).toEqual([{ title: 'What', height: 300 }]);
    expect(sectionsOr(usual, 'new')).toEqual([{ title: 'What', height: 140 }]);
    onPhone();
    expect(sectionsOr(usual, 'new')).toEqual([{ title: 'What', height: 214 }]);
  });

  it.live('each fact on a line has its own place, as wide as it was, until it is read', () =>
    Effect.gen(function* () {
      drew({
        boxes: {
          'file:cover.png': [
            [60, 16],
            [0, 0],
            [48.5, 16],
          ],
        },
      });
      expect(yield* slots({ size: '4 KB' })).toEqual([
        { at: '0', text: '', width: '60px' },
        { at: '2', text: '4 KB', width: undefined },
      ]);
    }),
  );

  it.live('a thing never opened takes the shape of the last of its kind, or the usual one', () =>
    Effect.gen(function* () {
      drew({
        boxes: {
          'any:file': [
            [70, 16],
            [0, 0],
            [52, 16],
          ],
        },
      });
      expect((yield* slots({ age: 'Now' })).map(({ width }) => width)).toEqual([undefined, '52px']);
      drew({});
      expect((yield* slots({ age: 'Now' })).map(({ width }) => width)).toEqual([undefined, '40px']);
    }),
  );

  it('what is not asked for is not waited on', () => {
    expect(awaited(AsyncResult.initial(true))).toBe(true);
    expect(awaited(AsyncResult.initial(false))).toBe(false);
    expect(awaited(AsyncResult.success(1), AsyncResult.initial(false))).toBe(false);
  });
});
