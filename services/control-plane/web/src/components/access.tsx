/** Protected stages as the console marks them: a small lock beside the stage or its address. */
import { type AppRecord, stageProtected } from '@ericminassian/platform-core';
import { Lock } from 'lucide-react';
import { cn } from '../lib/utils.ts';

/** Whether the app's access closes `stage` to everyone it doesn't let in. */
export const isProtected = (app: Pick<AppRecord, 'access'> | undefined, stage: string): boolean =>
  stageProtected(app?.access?.protect, stage);

/** A lock, its label said by screen readers and shown on hover. */
export function ProtectedMark({ label = 'Protected', className }: { label?: string; className?: string }) {
  return (
    <span title={label} className={cn('inline-flex shrink-0 items-center text-subtle', className)}>
      <Lock aria-hidden className="size-3" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
