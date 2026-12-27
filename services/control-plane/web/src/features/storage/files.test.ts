import { describe, expect, it } from '@effect/vitest';
import { kindOf, nameOfKey } from './kinds.ts';
import { fileUrl, storeUrl } from './links.ts';

describe('a file', () => {
  it('is what its stored type says, else what its name does', () => {
    const shows = (key: string, type?: string) => {
      const { label, shows: as, language } = kindOf(key, type);
      return [label, as, language];
    };
    expect(shows('covers/a.webp')).toEqual(['WEBP', 'image', 'text']);
    expect(shows('raw/feed', 'application/atom+xml')).toEqual(['FILE', 'text', 'xml']);
    expect(shows('parsed/a.json')).toEqual(['JSON', 'text', 'json']);
    expect(shows('2026-11/notes.pdf')).toEqual(['PDF', undefined, 'text']);
    expect(shows('logs/a.csv', 'application/octet-stream')).toEqual(['CSV', 'text', 'text']);
    // Its stored type wins: what's named a picture and stored as text is read as text.
    expect(shows('a.png', 'text/plain')).toEqual(['PNG', 'text', 'text']);
    expect(shows('.env')[0]).toBe('FILE');
  });

  it('is named by what follows its folders', () => {
    expect(nameOfKey('items/a/b.webp')).toBe('b.webp');
    expect(nameOfKey('top.txt')).toBe('top.txt');
  });

  it('in a public store has an address, its key’s odd characters escaped and its folders kept', () => {
    const base = storeUrl('https://atlas.example.com/', 'covers');
    expect(base).toBe('https://atlas.example.com/__platform/storage/covers/');
    expect(fileUrl(base, 'items/50% off #1.webp')).toBe(`${base}items/50%25%20off%20%231.webp`);
  });
});
