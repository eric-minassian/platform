/**
 * What the data, observability, cost and access figures share: the frame
 * (controls on a muted band, the piece, a caption), labelled controls, code
 * spans and the allowed/denied mark, in the console's tokens.
 */
import { cn } from 'cn';
import { Check, X } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';

export function Figure({
  label,
  className,
  children,
}: {
  /** The figure's accessible name. */
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <figure
      aria-label={label}
      className={cn(
        'not-prose my-8 min-w-0 overflow-hidden rounded-xl border bg-background text-[13.5px] leading-relaxed text-foreground',
        className,
      )}
    >
      {children}
    </figure>
  );
}

/** The band of controls at the top of a figure. */
export function Controls({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-end gap-x-6 gap-y-3 border-b bg-canvas px-4 py-3 dark:bg-muted/40',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** A control with its name above it; `id` ties the name to it when it's a single input. */
export function Control({
  label,
  htmlFor,
  labelId,
  className,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  labelId?: string;
  className?: string;
  children: ReactNode;
}) {
  const name = 'block text-xs font-medium text-muted-foreground select-none';
  return (
    <div className={cn('grid min-w-0 gap-1.5', className)}>
      {htmlFor ? (
        <label htmlFor={htmlFor} id={labelId} className={name}>
          {label}
        </label>
      ) : (
        <span id={labelId} className={name}>
          {label}
        </span>
      )}
      {children}
    </div>
  );
}

export function Code({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <code
      className={cn(
        'rounded-[4px] border bg-muted px-1 py-px font-mono text-[0.86em] [overflow-wrap:anywhere]',
        className,
      )}
    >
      {children}
    </code>
  );
}

/** Text whose `backtick` spans are code. */
export function Ticked({ text }: { text: string }) {
  return (
    <>
      {text
        .split(/(`[^`]+`)/g)
        .map((part, i) =>
          part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
            <Code key={i}>{part.slice(1, -1)}</Code>
          ) : (
            <Fragment key={i}>{part}</Fragment>
          ),
        )}
    </>
  );
}

/** A name that may break after each `/` or `#`, and inside a part only when the part alone is too wide. */
export function Breakable({ text }: { text: string }) {
  const parts = text.split(/(?<=[/#])/);
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </>
  );
}

/** Allowed or denied, in words and a mark (never color alone). */
export function Verdict({ ok, className }: { ok: boolean; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap',
        ok ? 'bg-ok-mark/12 text-ok' : 'bg-bad-mark/12 text-bad',
        className,
      )}
    >
      {ok ? <Check aria-hidden className="size-3" /> : <X aria-hidden className="size-3" />}
      {ok ? 'Allowed' : 'Denied'}
    </span>
  );
}

/** A small heading inside a figure's panel. */
export function PanelTitle({ className, children }: { className?: string; children: ReactNode }) {
  return <h4 className={cn('text-xs font-medium text-muted-foreground', className)}>{children}</h4>;
}
