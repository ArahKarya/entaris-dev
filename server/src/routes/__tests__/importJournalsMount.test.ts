/**
 * Only a super-admin role imports (UI/UX 30): the gate sits where /api/import is mounted, so it holds for
 * every file type and for the templates. The journal importer keeps its own journal gate (E7-R9).
 * Read from the static route inventory (the route harness never runs index.ts mounts).
 */
import { describe, it, expect } from 'vitest';
import { buildRouteInventory } from '../../ai/catalog/inventoryRoutes';

const route = buildRouteInventory().find((r) => r.method === 'POST' && r.path === '/api/import/journals');

describe('POST /api/import/journals guards', () => {
  it('exists', () => {
    expect(route).toBeDefined();
  });

  it('is for a super-admin, and needs the journal right', () => {
    const guards = route!.guards.map((g) => `${g.scope}:${g.kind}(${g.args.join(',')})`);
    expect(guards).toContain('mount:requireImportRight()');
    expect(guards).toContain('route:requirePerm(journal)');
  });
});
