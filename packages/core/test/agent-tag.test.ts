import { describe, expect, it } from 'vitest';
import { AGENT_TAG_WITHIN_BYTES, agentTagPlace, injectAgentTag } from '../src/analytics.ts';

const TAG = '<script async src="/__platform/page.abc.js" data-rev="d1"></script>';
const bytes = (s: string) => new TextEncoder().encode(s);

describe('injectAgentTag', () => {
  it('goes before </head>', () => {
    expect(injectAgentTag('<html><head><title>é</title></head><body></body></html>', TAG)).toBe(
      `<html><head><title>é</title>${TAG}</head><body></body></html>`,
    );
    expect(injectAgentTag('<HEAD></HEAD >', TAG)).toBe(`<HEAD>${TAG}</HEAD >`);
  });

  it('goes after the opening <body> of a page without a head', () => {
    expect(injectAgentTag('<!doctype html><body class="x">hi</body>', TAG)).toBe(
      `<!doctype html><body class="x">${TAG}hi</body>`,
    );
    // `</header>` isn't the head's end, nor `<bodyguard>` a body.
    expect(injectAgentTag('<body><header>a</header></body>', TAG)).toBe(
      `<body>${TAG}<header>a</header></body>`,
    );
    expect(injectAgentTag('<p><bodyguard></bodyguard></p><body>', TAG)).toBe(
      `<p><bodyguard></bodyguard></p><body>${TAG}`,
    );
  });

  it('leaves fragments, pages that have an agent, and heads past 64 KB alone', () => {
    expect(injectAgentTag('<li>one</li><li>two</li>', TAG)).toBe('<li>one</li><li>two</li>');
    expect(injectAgentTag('<header>a</header>', TAG)).toBe('<header>a</header>');
    const own = '<head><script async src="/__platform/page.old.js"></script></head>';
    expect(injectAgentTag(own, TAG)).toBe(own);
    const long = `<head><style>${'x'.repeat(AGENT_TAG_WITHIN_BYTES)}</style></head>`;
    expect(injectAgentTag(long, TAG)).toBe(long);
  });

  it('keeps every character of the page', () => {
    const html = '<head>\u{1F600} \uD800 café</head><body>日本</body>';
    expect(injectAgentTag(html, TAG)).toBe(`<head>\u{1F600} \uD800 café${TAG}</head><body>日本</body>`);
  });
});

describe('agentTagPlace', () => {
  it('waits on an unfinished tag at the end, and resumes from it', () => {
    const start = bytes('<html><head><title>x</title></he');
    const first = agentTagPlace(start);
    expect(first).toEqual({ wait: start.lastIndexOf(0x3c) });
    const whole = bytes('<html><head><title>x</title></head>');
    expect(agentTagPlace(whole, (first as { wait: number }).wait)).toEqual({ at: 28 });
    expect(agentTagPlace(bytes('<body class="a'))).toEqual({ wait: 0 });
    expect(agentTagPlace(bytes('<'))).toEqual({ wait: 0 });
  });

  it('gives up at the end of the page or past 64 KB', () => {
    expect(agentTagPlace(bytes('<li>a</li>'))).toEqual({ wait: 10 });
    expect(agentTagPlace(bytes('<li>a</li>'), 0, true)).toBeUndefined();
    expect(agentTagPlace(bytes('<body'), 0, true)).toBeUndefined();
    expect(agentTagPlace(new Uint8Array(AGENT_TAG_WITHIN_BYTES).fill(0x61))).toBeUndefined();
  });
});
