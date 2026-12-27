/**
 * A sent message's body, drawn as mail clients do. It's HTML an app wrote, often with someone else's
 * words in it, so it's drawn where it can do nothing: a frame sandboxed with no permissions (no
 * scripts, an origin of its own, no forms or popups), under a policy that lets nothing load: no
 * remote image reports that the message was opened, and no style or font is fetched. What neither
 * covers is renamed before the parser sees it: a link would open in the frame when pressed, and
 * `<link>`, `<meta>` and `<base>` can reach a host or send the document elsewhere.
 */
import type { Html } from 'effect/ui/html';

/** What isn't drawn past this: the browser would lay it all out at once. */
export const FRAME_MAX_CHARS = 512 * 1024;

/** Its own styles, `data:` images, and nothing from the network. */
export const FRAME_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";

/** Elements that take their reader, or the document, somewhere: drawn under a name that means nothing. */
const LEADS = /<(\/?)(?=(?:a|area|base|link|math|meta)(?:[\s/>]|$))/gi;

/** The page's own style under the message's: a mail client's defaults, and links that read as links. */
const DEFAULTS = `
:root{color-scheme:light}
body{margin:0;padding:16px;background:#fff;color:#18181b;font:14px/20px system-ui,sans-serif;overflow-wrap:anywhere}
x-a{color:#1a5fb4;text-decoration:underline}
img{max-width:100%;height:auto}
pre{margin:0;white-space:pre-wrap;font:13px/20px ui-monospace,monospace}
`;

const page = (body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="content-security-policy" content="${FRAME_POLICY}"><style>${DEFAULTS}</style></head>${body}`;

/** The document a frame draws for a message's HTML. */
export const framedHtml = (html: string): string => page(html.replace(LEADS, '<$1x-'));

/** The document a frame draws for a message that has only text. */
export const framedText = (text: string): string =>
  page(`<body><pre>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre></body>`);

/** Whether it has images the frame won't load: any that aren't in the message itself. */
export const hasRemoteImages = (html: string): boolean =>
  /<(?:img|source|body|table|td|th)\b[^>]*\b(?:src|srcset|background)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(
    html,
  ) || /\burl\(\s*["']?\s*(?:https?:)?\/\//i.test(html);

export const EmailFrame = <M>(h: Html.H<M>, options: { readonly title: string; readonly document: string }) =>
  h.iframe.class('mail-frame').attrs({
    title: options.title,
    // Empty: every restriction there is.
    sandbox: '',
    referrerpolicy: 'no-referrer',
    srcdoc: options.document,
  });
