/** Platform members as the console shows them: a GitHub photo, a login, a row of faces. */
import { cn } from '../lib/utils.ts';
import { Avatar, AvatarFallback, AvatarImage } from './ui/avatar.tsx';

/** A member's GitHub photo; a plain circle while it loads, their initials only when it's slow or fails. */
export function MemberAvatar({ github, className }: { github: string; className?: string }) {
  return (
    <Avatar aria-hidden="true" className={cn('size-6', className)}>
      <AvatarImage
        src={`https://github.com/${encodeURIComponent(github)}.png?size=64`}
        alt=""
        className="animate-fade-in"
      />
      <AvatarFallback delay={1200}>{github.slice(0, 2)}</AvatarFallback>
    </Avatar>
  );
}

/** A member's photo and login, side by side. */
export function MemberName({ github, className }: { github: string; className?: string }) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      <MemberAvatar github={github} />
      <span className="truncate">{github}</span>
    </span>
  );
}

/**
 * The first few members' photos, overlapping, and how many more there are:
 * who's in an org at a glance. Screen readers hear the logins.
 */
export function MemberStack({ members, max = 4 }: { members: readonly string[]; max?: number }) {
  const shown = members.slice(0, max);
  const more = members.length - shown.length;
  return (
    <span title={members.join(', ')} className="flex items-center">
      {shown.map((m) => (
        <MemberAvatar key={m} github={m} className="-ml-1.5 ring-2 ring-card first:ml-0" />
      ))}
      {more > 0 && (
        <span aria-hidden className="pl-1.5 text-xs text-muted-foreground tabular">
          +{more}
        </span>
      )}
      <span className="sr-only">{members.join(', ')}</span>
    </span>
  );
}
