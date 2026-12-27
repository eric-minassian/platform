/** What a file is, from its name: how a list draws it, and how its preview reads it. */
import { contentTypeFor } from '@ericminassian/platform-core';
import type { Language } from '../../ui/Code.ts';
import type { IconName } from '../../ui/icons.ts';

export interface FileKind {
  readonly icon: IconName;
  /** On its tile, where it has no picture: "JSON". */
  readonly label: string;
  /** What its preview is. */
  readonly shows?: 'image' | 'audio' | 'video' | 'text' | undefined;
  readonly language: Language;
}

/** Types that are text, though their names don't start with `text/`. */
const TEXT = /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|yaml|toml|x-ndjson|sql)\b)/;
/** Text the platform has no type for: it's stored as bytes. */
const TEXT_NAMES = /\.(?:md|csv|tsv|log|ya?ml|toml|ini|conf|sql|ndjson|jsonl|ts|tsx|jsx|sh|env|rss|atom)$/i;

export const nameOfKey = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

/** By its stored type when that's known, else by its name. */
export function kindOf(key: string, stored?: string): FileKind {
  const name = nameOfKey(key);
  const type = (stored ?? contentTypeFor(key)).toLowerCase();
  const dot = name.lastIndexOf('.');
  const label = dot > 0 && name.length - dot <= 6 ? name.slice(dot + 1).toUpperCase() : 'FILE';
  if (type.startsWith('image/')) return { icon: 'image', label, shows: 'image', language: 'text' };
  if (type.startsWith('audio/')) return { icon: 'file', label, shows: 'audio', language: 'text' };
  if (type.startsWith('video/')) return { icon: 'file', label, shows: 'video', language: 'text' };
  if (/\bjson\b/.test(type)) return { icon: 'braces', label, shows: 'text', language: 'json' };
  if (/\b(?:xml|html)\b/.test(type) || /\.(?:rss|atom)$/i.test(name))
    return { icon: 'file-code', label, shows: 'text', language: 'xml' };
  if (/\bjavascript\b/.test(type) || /\.(?:tsx?|jsx)$/i.test(name))
    return { icon: 'file-code', label, shows: 'text', language: 'ts' };
  if (TEXT.test(type) || TEXT_NAMES.test(name))
    return { icon: 'file-text', label, shows: 'text', language: 'text' };
  return { icon: 'file', label, language: 'text' };
}
