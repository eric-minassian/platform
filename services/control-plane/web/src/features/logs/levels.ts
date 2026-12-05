/** A log line's levels, in order, and how each reads: errors and warnings stand out of grey. */
import { LogLevelName } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import type { Tone } from '#domain/format';

export const LEVELS = LogLevelName.literals;

const isLevel = Schema.is(LogLevelName);

/** Where a value sorts among `LEVELS`: a value that isn't a level sorts after them all. */
export const levelRank = (value: string): number => (isLevel(value) ? LEVELS.indexOf(value) : LEVELS.length);

export const LEVEL_COLORS: Record<string, string> = {
  error: 'var(--s5xx)',
  warn: 'var(--s4xx)',
  info: 'color-mix(in srgb, var(--text-2) 60%, transparent)',
  debug: 'color-mix(in srgb, var(--text-2) 35%, transparent)',
  // The platform's own lines (a function's REPORT): a quiet blue-grey apart from info's grey, which
  // still shows on a black canvas.
  system: 'var(--chart-slate)',
};

export const LEVEL_TONE: Record<string, Tone> = {
  error: 'bad',
  warn: 'warn',
  info: 'muted',
  debug: 'muted',
  system: 'muted',
};
