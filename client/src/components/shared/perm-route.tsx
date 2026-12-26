import type { ReactNode } from 'react';
import { can } from '@/lib/permissions';
import { NoAccess } from './no-access';

/** Gates a route on the view right of its module, or of the second one that opens a part of it; without it the page says so instead of jumping to the Dashboard. */
export function PermRoute({ module, orModule, children }: { module: string; orModule?: string; children: ReactNode }) {
  return can(module, 'view') || (orModule && can(orModule, 'view')) ? <>{children}</> : <NoAccess />;
}
