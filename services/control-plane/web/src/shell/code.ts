/**
 * The shell's own chunks, as `../pages/code.ts` has the pages': the console once signed in, and the
 * parts of it that its first frame does without. It imports nothing, so `../preload.ts` can start one
 * before the console's own code runs.
 */
export const SHELL_CODE = {
  SignedIn: () => import('./SignedIn.ts'),
  ItemSwitcher: () => import('./ItemSwitcher.ts'),
  HelpDialog: () => import('./HelpDialog.ts'),
  CommandPalette: () => import('./CommandPalette.ts'),
  PrefetchReads: () => import('./PrefetchReads.ts'),
};
