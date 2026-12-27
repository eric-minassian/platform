/** A log line's levels, in order, and how each reads: errors and warnings stand out of grey. */
import { LogLevelName } from '@ericminassian/platform-core';
import type { Tone } from '#domain/format';

export const LEVELS = LogLevelName.literals;

export const LEVEL_TONE: Record<string, Tone> = {
  error: 'bad',
  warn: 'warn',
  info: 'muted',
  debug: 'muted',
  system: 'muted',
};
