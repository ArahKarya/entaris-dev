import { matchRoute, routeAllowed } from '@/app/routes';
import { can, getStoredUser } from './permissions';

/** Whether the signed-in user may open the page at `href`, by the module of its route. Only a help: the page and the server check too. */
export function canOpen(href: string): boolean {
  const route = matchRoute(href);
  return !route || !getStoredUser() || routeAllowed(route, (module) => can(module, 'view'));
}
