import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { canOpen } from '@/lib/routeAccess';

const LINK = 'hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** A list row that links to its page; the same row without a link when the user may not open that page. */
export function PermRowLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  if (!canOpen(to)) return <div className={className}>{children}</div>;
  return <Link to={to} className={cn(className, LINK)}>{children}</Link>;
}
