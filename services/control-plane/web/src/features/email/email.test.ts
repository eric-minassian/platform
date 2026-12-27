import { describe, expect, it } from '@effect/vitest';
import { FRAME_POLICY, framedHtml, framedText, hasRemoteImages } from './frame.ts';
import { nameParts, rateNote, rateTone, recordState } from './records.ts';
import { answerOf, reasonOf, stepsOf } from './words.ts';

describe('the frame a message is drawn in', () => {
  it('is under its policy before any of the message is read', () => {
    const document = framedHtml('<html><head><style>p{}</style></head><body>hi</body></html>');
    const policy = document.indexOf(`content="${FRAME_POLICY}"`);
    expect(policy).toBeGreaterThan(-1);
    expect(policy).toBeLessThan(document.indexOf('<style>p{}'));
    expect(FRAME_POLICY).toMatch(/^default-src 'none'/);
    // Nothing named but what's in the document itself.
    expect(FRAME_POLICY).not.toMatch(/https?:|\*|'self'/);
  });

  it('has nothing left in it that leads out: links, bases, refreshes', () => {
    const document = framedHtml(
      [
        '<base href="https://evil.example/">',
        '<META http-equiv="refresh" content="0;url=https://evil.example/">',
        '<link rel="stylesheet" href="https://evil.example/a.css"/>',
        '<a\nhref="https://evil.example/">go</a>',
        '<svg><a href="https://evil.example/"><text>go</text></a></svg>',
        '<map><area/href="https://evil.example/"></map>',
        '<math href="https://evil.example/"></math>',
      ].join(''),
    );
    const body = document.slice(document.indexOf('</head>'));
    expect(body).not.toMatch(/<\/?(a|area|base|link|math|meta)[\s/>]/i);
    expect(body).toContain('go</x-a>');
    // Only whole names: `<article>` and `<abbr>` aren't links.
    expect(framedHtml('<article><abbr>x</abbr></article>')).toContain('<article><abbr>x</abbr></article>');
  });

  it('draws a message that’s only text as text', () => {
    expect(framedText('<script>x</script> & <b>')).toContain(
      '<pre>&lt;script&gt;x&lt;/script&gt; &amp; &lt;b&gt;</pre>',
    );
  });

  it.each([
    ['<img alt="" src="https://cdn.example.com/open.gif">', true],
    ["<IMG src='//cdn.example.com/a.png'>", true],
    ['<img srcset="https://cdn.example.com/a.png 2x">', true],
    ['<td background="http://cdn.example.com/a.png">', true],
    ['<div style="background:url(\'https://cdn.example.com/a.png\')">', true],
    ['<img src="data:image/png;base64,AAAA">', false],
    ['<img src="cid:logo">', false],
    ['<a href="https://example.com/">no image</a>', false],
  ])('%s has remote images: %s', (html, remote) => {
    expect(hasRemoteImages(html)).toBe(remote);
  });
});

describe('how a message fared', () => {
  it('goes through the steps it reached, and the one it was headed for', () => {
    const steps = (status: Parameters<typeof stepsOf>[0]['status']) =>
      stepsOf({ status }).map((step) => (step.reached ? step.type : `(${step.type})`));
    expect(steps('sent')).toEqual(['sent', '(delivered)']);
    expect(steps('delayed')).toEqual(['sent', 'delayed', '(delivered)']);
    expect(steps('bounced')).toEqual(['sent', 'bounced']);
    expect(steps('complained')).toEqual(['sent', 'delivered', 'complained']);
    expect(steps('rejected')).toEqual(['rejected']);
  });

  it('is told in the receiving server’s words, without the protocol', () => {
    expect(answerOf('smtp; 550 5.1.1 No such user')).toBe('550 5.1.1 No such user');
    expect(answerOf('smtp; ')).toBeUndefined();
    const ts = '2026-01-01T00:00:00.000Z';
    expect(
      reasonOf({
        status: 'bounced',
        events: [
          { type: 'delayed', ts, detail: 'smtp; 451 later' },
          { type: 'bounced', ts, detail: 'smtp; 550 no' },
        ],
      }),
    ).toBe('550 no');
  });
});

describe('the domain’s records', () => {
  it('are found, missing, or not what’s asked for', () => {
    expect(recordState({ purpose: 'dkim', found: ['x'], ok: true })).toMatchObject({ word: 'Found' });
    expect(recordState({ purpose: 'dkim', found: [], ok: false })).toEqual({ tone: 'bad', word: 'Missing' });
    // Mail is sent without it.
    expect(recordState({ purpose: 'dmarc', found: [], ok: false })).toMatchObject({ tone: 'warn' });
    expect(recordState({ purpose: 'spf', found: ['v=spf1 -all'], ok: false })).toMatchObject({
      word: 'Different',
    });
    expect(recordState({ purpose: 'dmarc', found: ['v=DMARC1; p=none'], ok: false })).toMatchObject({
      tone: 'warn',
      word: 'Policy none',
    });
  });

  it('are named under the domain they’re in', () => {
    expect(nameParts('_dmarc.mail.example.com', 'mail.example.com')).toEqual(['_dmarc', '.mail.example.com']);
    expect(nameParts('mail.example.com', 'mail.example.com')).toEqual(['mail.example.com', '']);
  });

  it('a rate is judged at the lines SES draws', () => {
    expect([null, 0.049, 0.05, 0.1].map((rate) => rateTone(rate, 'bounce'))).toEqual([
      undefined,
      undefined,
      'warn',
      'bad',
    ]);
    expect(rateTone(0.001, 'complaint')).toBe('warn');
    // In words too, not by its colour alone.
    expect([null, 0.049, 0.07, 0.1].map((rate) => rateNote(rate, 'bounce'))).toEqual([
      'SES reviews at 5%',
      'SES reviews at 5%',
      'over the 5% SES reviews at',
      'over the 10% SES may pause sending at',
    ]);
    expect(rateNote(0.002, 'complaint')).toBe('over the 0.1% SES reviews at');
  });
});
