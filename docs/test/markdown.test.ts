import { describe, expect, it } from 'vitest';
import {
  escapePlaceholders,
  firstParagraph,
  headingText,
  mapProse,
  pageSlugger,
  promoteHeadings,
  rewriteLinks,
  sentence,
  splitSections,
} from '../scripts/lib/markdown.ts';

describe('headings', () => {
  it('slugs headings the way Astro ids them, deduplicated per page', () => {
    const slug = pageSlugger();
    expect(slug('SDK reference (`@ericminassian/platform`)')).toBe('sdk-reference-ericminassianplatform');
    expect(slug('Observability (built in, ~$0 per app)')).toBe('observability-built-in-0-per-app');
    expect(slug('Reading it back')).toBe('reading-it-back');
    expect(slug('Reading it back')).toBe('reading-it-back-1');
  });

  it('reduces code, links and emphasis to their text', () => {
    expect(headingText('The **`plat`** [CLI](https://x.dev)')).toBe('The plat CLI');
  });

  it('promotes headings outside code only', () => {
    const md = '### A\n\n```sh\n### not a heading\n```\n\n#### B';
    expect(promoteHeadings(md, 1)).toBe('## A\n\n```sh\n### not a heading\n```\n\n### B');
  });
});

describe('splitSections', () => {
  it('splits at a depth, ignoring headings in code blocks, and drops the title', () => {
    const md = '# Title\n\nIntro.\n\n## One\n\nFirst.\n\n```md\n## Not one\n```\n\n## Two\n\nSecond.';
    const { intro, sections } = splitSections(md, 2);
    expect(intro).toBe('Intro.');
    expect(sections.map((s) => [s.title, s.slug])).toEqual([
      ['One', 'one'],
      ['Two', 'two'],
    ]);
    expect(sections[0]!.body).toContain('## Not one');
  });
});

describe('prose', () => {
  it('leaves code spans and blocks alone', () => {
    const md = 'a `b` c\n```\nd\n```';
    expect(mapProse(md, (s) => s.toUpperCase())).toBe('A `b` C\n```\nd\n```');
  });

  it('rewrites link targets outside code', () => {
    const md = 'See [Compute](#compute) and `[not](#a-link)`, or ![x](img.png "t").';
    expect(rewriteLinks(md, (t) => `/to/${t}`)).toBe(
      'See [Compute](/to/#compute) and `[not](#a-link)`, or ![x](/to/img.png "t").',
    );
  });

  it('escapes placeholders but keeps real HTML tags', () => {
    expect(escapePlaceholders('Visit <app>.example.com, then <details><summary>x</summary></details>')).toBe(
      'Visit &lt;app>.example.com, then <details><summary>x</summary></details>',
    );
    expect(escapePlaceholders('`<app>` stays')).toBe('`<app>` stays');
  });
});

describe('firstParagraph', () => {
  it('takes the first paragraph, skipping headings and code', () => {
    expect(firstParagraph('### Sub\n\n```\ncode\n```\n\nOne\ntwo.\n\nThree.')).toBe('One two.');
  });

  it('takes the first list item when a list comes first', () => {
    const md = '- **Zero setup.** No DNS\n  change.\n- **Second.**\n\nLater paragraph.';
    expect(firstParagraph(md)).toBe('**Zero setup.** No DNS change.');
  });
});

describe('sentence', () => {
  it('capitalizes and ends with a full stop once', () => {
    expect(sentence('how far back')).toBe('How far back.');
    expect(sentence('streams live (SSE)')).toBe('Streams live (SSE)');
    expect(sentence('done.')).toBe('Done.');
    expect(sentence('')).toBe('');
  });
});

describe('links with code in their text', () => {
  it('rewrites the target of a link whose text is a code span', () => {
    expect(rewriteLinks('See [`docs/MOVE-APP.md`](MOVE-APP.md).', (t) => `/to/${t}`)).toBe(
      'See [`docs/MOVE-APP.md`](/to/MOVE-APP.md).',
    );
  });
});
