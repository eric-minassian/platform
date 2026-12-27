import { describe, expect, it } from '@effect/vitest';
import { accessAfter, isNoDraft, NO_DRAFT, typedAddress, withListed } from './access.ts';

const saved = { protect: 'previews' as const, members: ['jo-marsh'], emails: ['demo@example.com'] };

describe('a draft of who may open an app', () => {
  it('leaves what someone else saved meanwhile', () => {
    const draft = withListed(
      withListed(NO_DRAFT, 'members', 'sam-ferris', true),
      'emails',
      '@example.com',
      true,
    );
    const since = { protect: 'all' as const, members: ['jo-marsh', 'kit-lowe'], emails: [] };
    expect(accessAfter(saved, draft)).toEqual({
      protect: 'previews',
      members: ['jo-marsh', 'sam-ferris'],
      emails: ['demo@example.com', '@example.com'],
    });
    expect(accessAfter(since, draft)).toEqual({
      protect: 'all',
      members: ['jo-marsh', 'kit-lowe', 'sam-ferris'],
      emails: ['@example.com'],
    });
  });

  it('doesn’t list twice what they added too, or miss what they took off', () => {
    const draft = withListed(
      withListed(NO_DRAFT, 'members', 'sam-ferris', true),
      'members',
      'jo-marsh',
      false,
    );
    expect(accessAfter({ ...saved, members: ['sam-ferris'] }, draft).members).toEqual(['sam-ferris']);
  });

  it('is none once what was done is undone', () => {
    const added = withListed(NO_DRAFT, 'members', 'sam-ferris', true);
    expect(isNoDraft(added)).toBe(false);
    expect(isNoDraft(withListed(added, 'members', 'sam-ferris', false))).toBe(true);
    const removed = withListed(NO_DRAFT, 'emails', 'demo@example.com', false);
    expect(accessAfter(saved, removed).emails).toEqual([]);
    expect(isNoDraft(withListed(removed, 'emails', 'demo@example.com', true))).toBe(true);
    expect(isNoDraft({ ...NO_DRAFT, typed: 'd' })).toBe(false);
  });

  it('knows when what’s typed is an address', () => {
    expect(typedAddress({ ...NO_DRAFT, typed: ' Demo@Example.com ' })).toBe('demo@example.com');
    expect(typedAddress({ ...NO_DRAFT, typed: 'demo@' })).toBeUndefined();
  });
});
