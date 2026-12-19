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

  it('reads past <body> and </head> in comments, as a browser does', () => {
    // The website's head (eric-minassian/website#328): its agent tag landed inside this comment.
    const comment = '<!--\n  Chrome reads the opt-in as its <body> begins, before </head> is done.\n-->';
    expect(injectAgentTag(`<head>${comment}<style>a{}</style></head><body></body>`, TAG)).toBe(
      `<head>${comment}<style>a{}</style>${TAG}</head><body></body>`,
    );
    // `<!-->` and `<!--->` end where they begin; `--!>` ends one too.
    expect(injectAgentTag('<head><!--><!---></head>', TAG)).toBe(`<head><!--><!--->${TAG}</head>`);
    expect(injectAgentTag('<head><!-- <body> --!></head>', TAG)).toBe(`<head><!-- <body> --!>${TAG}</head>`);
    expect(injectAgentTag('<head><!---- </head> ----></head>', TAG)).toBe(
      `<head><!---- </head> ---->${TAG}</head>`,
    );
    // Doctypes and bogus comments end at their `>`.
    expect(injectAgentTag('<!DOCTYPE html><?xml x?><head><!x <body>></head>', TAG)).toBe(
      `<!DOCTYPE html><?xml x?><head><!x <body>>${TAG}</head>`,
    );
    // A comment that never closes holds the rest of the page.
    expect(injectAgentTag('<head><!-- </head><body>', TAG)).toBe('<head><!-- </head><body>');
  });

  it('reads past <body> and </head> in scripts, styles, titles and other text elements', () => {
    const script = '<script>document.write("<body>"); const end = "</head>";</script>';
    expect(injectAgentTag(`<head>${script}</head>`, TAG)).toBe(`<head>${script}${TAG}</head>`);
    expect(injectAgentTag('<head><SCRIPT type=module>"</head>"</SCRIPT ></head>', TAG)).toBe(
      `<head><SCRIPT type=module>"</head>"</SCRIPT >${TAG}</head>`,
    );
    // `</scripts>` isn't the script's end.
    expect(injectAgentTag('<head><script>"</scripts></head>"</script></head>', TAG)).toBe(
      `<head><script>"</scripts></head>"</script>${TAG}</head>`,
    );
    for (const el of ['style', 'title', 'noscript', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']) {
      const page = `<head><${el}><body></head></${el}></head>`;
      expect(injectAgentTag(page, TAG)).toBe(`<head><${el}><body></head></${el}>${TAG}</head>`);
    }
    expect(injectAgentTag('<head><noscript><style>.a{}</style></noscript></head>', TAG)).toBe(
      `<head><noscript><style>.a{}</style></noscript>${TAG}</head>`,
    );
    // Past `<plaintext>`, everything is text.
    expect(injectAgentTag('<plaintext></head><body>', TAG)).toBe('<plaintext></head><body>');
  });

  it('reads past > and tags in attribute values', () => {
    expect(injectAgentTag('<head><meta content="a </head> b"><meta content=\'<body>\'></head>', TAG)).toBe(
      `<head><meta content="a </head> b"><meta content='<body>'>${TAG}</head>`,
    );
    expect(injectAgentTag('<body data-x="a>b" class=c>hi', TAG)).toBe(`<body data-x="a>b" class=c>${TAG}hi`);
    expect(injectAgentTag('<body =x a = "1" b>hi', TAG)).toBe(`<body =x a = "1" b>${TAG}hi`);
    expect(injectAgentTag('<body/>hi', TAG)).toBe(`<body/>${TAG}hi`);
    // `<` that starts no tag is text.
    expect(injectAgentTag('<p>1 < 2 <3</p></>< /head></head>', TAG)).toBe(
      `<p>1 < 2 <3</p></>< /head>${TAG}</head>`,
    );
  });

  it('counts an agent tag only where it runs', () => {
    const commented = '<head><!-- <script async src="/__platform/page.old.js"></script> --></head>';
    expect(injectAgentTag(commented, TAG)).toBe(commented.replace('</head>', `${TAG}</head>`));
    const unquoted = '<head><script async src=/__platform/page.old.js></script></head>';
    expect(injectAgentTag(unquoted, TAG)).toBe(unquoted);
    // Another script's `src`, or another attribute naming the path, isn't the agent's.
    const other = '<head><script src="/app.js" data-x="/__platform/page.x.js"></script></head>';
    expect(injectAgentTag(other, TAG)).toBe(other.replace('</head>', `${TAG}</head>`));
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

  it('waits on an unfinished comment or text element, wherever the bytes end in it', () => {
    const page = '<head><!-- <body> --><script>"</head>"</script><title>t</title></head><body>';
    const at = page.indexOf('</head><body>');
    const whole = bytes(page);
    // However the page is split, the scan that ends in a comment, script or title waits at its
    // start, and the scan from there finds the head's end once the rest arrives.
    for (let cut = 1; cut < whole.length; cut++) {
      const first = agentTagPlace(whole.subarray(0, cut));
      const wait = first && 'wait' in first ? first.wait : undefined;
      expect(wait === undefined || whole[wait] === 0x3c || wait === cut).toBe(true);
      expect(wait === undefined ? first : agentTagPlace(whole, wait, true)).toEqual({ at });
    }
    expect(agentTagPlace(bytes('<head><!-- x --'))).toEqual({ wait: 6 });
    expect(agentTagPlace(bytes('<head><script>a</scr'))).toEqual({ wait: 6 });
    expect(agentTagPlace(bytes('<head><!-'))).toEqual({ wait: 6 });
  });

  it('gives up at the end of the page or past 64 KB', () => {
    expect(agentTagPlace(bytes('<li>a</li>'))).toEqual({ wait: 10 });
    expect(agentTagPlace(bytes('<li>a</li>'), 0, true)).toBeUndefined();
    expect(agentTagPlace(bytes('<body'), 0, true)).toBeUndefined();
    expect(agentTagPlace(new Uint8Array(AGENT_TAG_WITHIN_BYTES).fill(0x61))).toBeUndefined();
  });
});
