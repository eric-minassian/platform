import { cn } from 'cn';
import type { ComponentProps } from 'react';

/**
 * A block of placeholder. A `<span>` (shown as a block), so it can stand in for text anywhere,
 * a description's `<p>` included, where a `<div>` isn't allowed.
 */
function Skeleton({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      className={cn('block animate-pulse rounded-md bg-accent motion-reduce:animate-none', className)}
      {...props}
    />
  );
}

export { Skeleton };
