import { describe, expect, it } from 'vitest';
import { parseCommit } from '../scripts/generate/changelog.ts';
import { plainInline, renderInline } from '../scripts/lib/inline.ts';

const commit = (subject: string, body = '') => ({ hash: 'abc1234def', date: '2026-11-28', subject, body });

describe('parseCommit', () => {
  it('reads type, packages and the body’s first paragraph from a conventional commit', () => {
    const c = parseCommit(
      commit(
        'feat(core,sdk): browser analytics',
        '`analytics: true` gives an app real-user monitoring.\n\nMore detail.\n\nCo-Authored-By: Someone <a@b.c>',
      ),
    );
    expect(c).toMatchObject({
      kind: 'feat',
      scopes: ['core', 'sdk'],
      subject: 'Browser analytics',
      summary: '`analytics: true` gives an app real-user monitoring.',
    });
  });

  it('marks breaking changes from `!` or a BREAKING CHANGE footer', () => {
    expect(parseCommit(commit('feat(sdk)!: make the SDK Effect-only')).kind).toBe('breaking');
    expect(parseCommit(commit('fix: x', 'BREAKING CHANGE: y')).kind).toBe('breaking');
  });

  it('keeps fixes to their subject, and files anything else under other', () => {
    expect(parseCommit(commit('fix(cli): plat deploy', 'Long story.'))).toMatchObject({
      kind: 'fix',
      summary: '',
    });
    expect(parseCommit(commit('Update README'))).toMatchObject({
      kind: 'other',
      scopes: [],
      subject: 'Update README',
    });
  });
});

describe('renderInline', () => {
  it('renders code, links and emphasis, escaping the rest', () => {
    expect(renderInline('Use `a<b>` and **bold** [docs](/x/) <script>')).toBe(
      'Use <code>a&lt;b&gt;</code> and <strong>bold</strong> <a href="/x/">docs</a> &lt;script&gt;',
    );
  });

  it('drops links it cannot make safe', () => {
    expect(renderInline('[x](javascript:alert(1))')).not.toContain('href');
  });

  it('gives plain text for filtering', () => {
    expect(plainInline('**One** `two` [three](/3/)')).toBe('One two three');
  });
});
