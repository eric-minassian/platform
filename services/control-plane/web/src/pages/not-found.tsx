/**
 * Every "not found", one look: a path no page answers (at the top level or
 * under an app) and an app that doesn't exist, all inside the console's frame.
 */
import { Link } from '@tanstack/react-router';
import { SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState } from '../components/page.tsx';
import { Shell } from '../components/shell/shell.tsx';
import { Button } from '../components/ui/button.tsx';

export function NotFound({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="grid min-h-[50dvh] place-items-center">
      <EmptyState
        icon={<SearchX />}
        title={title}
        action={
          action ?? (
            <Button variant="outline" render={<Link to="/" />}>
              All apps
            </Button>
          )
        }
      >
        {children}
      </EmptyState>
    </div>
  );
}

/** A top-level path no route matches: the console's frame around the message. */
export function NotFoundPage() {
  return (
    <Shell notFound>
      <NotFound title="Page not found">The link may be out of date.</NotFound>
    </Shell>
  );
}
