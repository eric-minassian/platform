/** Which of an app's stages only some people can open, in words: the choices of Access. */
import type { AppAccess } from '@ericminassian/platform-core';

export type Protect = AppAccess['protect'];

export const PROTECT_CHOICES: ReadonlyArray<{
  readonly value: Protect;
  readonly label: string;
  readonly detail: string;
}> = [
  { value: 'none', label: 'Public', detail: 'Anyone can open every stage.' },
  {
    value: 'previews',
    label: 'Previews protected',
    detail: 'Only the people let in can open previews. prod stays public.',
  },
  {
    value: 'all',
    label: 'All stages protected',
    detail: 'Only the people let in can open any stage, prod included.',
  },
];
