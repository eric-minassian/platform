/**
 * jsdom stand-ins for what ui-sdk's popups and the charts need, and `fetch`
 * routed to the demo API in this process, so pages render the demo's data.
 *
 * The page tests run without isolation (vitest.config.ts): a worker's files share
 * one document and one copy of every module, and this file runs again before
 * each of them. So what a file could leave behind for the next (the demo's
 * writes, toasts, dialogs, live regions) is put back here.
 */
import { cleanup, configure } from '@testing-library/react';
import { overlays } from '@ui-sdk/core/overlays';
import { toast } from '@ui-sdk/react/toast';
import { afterEach, beforeEach, vi } from 'vitest';
import { fetched, resetDemo } from './demo-api.ts';

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;

// Pages load on demand and the demo answers in-process, which a busy machine (CI, several test
// workers) slows past testing-library's 1 s for `findBy*` and `waitFor`.
configure({ asyncUtilTimeout: 5_000 });

HTMLElement.prototype.showPopover = function () {};
HTMLElement.prototype.hidePopover = function () {};
Element.prototype.getAnimations = () => [];
Element.prototype.scrollIntoView = function () {};
window.scrollTo = () => {};
Element.prototype.scrollTo = function () {};
Element.prototype.checkVisibility = () => true;
Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.matchMedia ??= (query: string) =>
  Object.assign(new EventTarget(), {
    matches: false,
    media: query,
    onchange: null,
  }) as unknown as MediaQueryList;

// Once a document: the pages run in this one for every file of the worker.
if (!document.getElementById('test-popovers')) {
  document.head.append(
    Object.assign(document.createElement('style'), {
      id: 'test-popovers',
      textContent: '[popover] { display: block !important }',
    }),
  );
}
// What a file left open goes with it: its toasts and dialogs, and what libraries added to the
// page outside the rendered tree (ui-sdk's live regions, made again when next announced). The
// shared toaster's own entry stays: it mounts that once, with its first toast, and never again.
document.body.replaceChildren();
toast.dismiss();
for (const entry of overlays.entries()) if (entry.type !== 'toaster') overlays.unmount(entry.id);

globalThis.fetch = fetched;
fetched.mockClear();
resetDemo();

/**
 * rrweb rebuilds a recording into a sandboxed iframe, which jsdom can't
 * provide; this stands in for its replayer with the clock the player drives.
 */
vi.mock('@rrweb/replay', () => ({
  Replayer: class {
    private offset = 0;
    private readonly start: number;
    private readonly end: number;
    constructor(events: ReadonlyArray<{ timestamp: number }>) {
      this.start = events[0]!.timestamp;
      this.end = events.at(-1)!.timestamp;
    }
    on() {
      return this;
    }
    getMetaData() {
      return { startTime: this.start, endTime: this.end, totalTime: this.end - this.start };
    }
    getCurrentTime() {
      return this.offset;
    }
    play(offset = this.offset) {
      this.offset = offset;
    }
    pause(offset = this.offset) {
      this.offset = offset;
    }
    setConfig() {}
    destroy() {}
  },
}));

// ui-sdk checks, a second after an overlay opens, that a host renders it, and strict mode makes a
// failed check throw. A toast opened in a test's last second is checked after `cleanup` has unmounted
// the console's host: in the next test, or in the worker's teardown. So one host counts for the whole
// run; a console that stopped mounting its own still fails the tests, which look for toasts' text.
// (It's a count, and the registry is the page's: attaching again for each file changes nothing.)
overlays.attachHost();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(cleanup);
