/** A log line's levels, in order, and how each reads: errors and warnings stand out of grey. */
import type { Tone } from '#domain/format';

export const LEVELS = ['error', 'warn', 'info', 'debug', 'system'] as const;

export const LEVEL_COLORS: Record<string, string> = {
  error: 'var(--s5xx)',
  warn: 'var(--s4xx)',
  info: 'color-mix(in srgb, var(--text-2) 60%, transparent)',
  debug: 'color-mix(in srgb, var(--text-2) 35%, transparent)',
  system: 'var(--divider)',
};

export const LEVEL_TONE: Record<string, Tone> = {
  error: 'bad',
  warn: 'warn',
  info: 'muted',
  debug: 'muted',
  system: 'muted',
};
