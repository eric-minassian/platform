/**
 * What scrolls a page: on a desktop the frame's body, under a top bar that
 * stays; on a phone the document itself, so the browser's own bars fold away.
 */

/** What scrolls the page `node` is in. */
export const scrollerOf = (node: Element): Element => {
  const document = node.ownerDocument;
  const body = node.closest('.frame-body');
  return body !== null && getComputedStyle(body).overflowY !== 'visible'
    ? body
    : (document.scrollingElement ?? document.documentElement);
};
