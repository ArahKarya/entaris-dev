/** UI/UX 45: AIRA filters the audit trail by the actions its tools name, so they must name what is stored. */
import { describe, expect, it } from 'vitest';
import { AUDITED_STEP_ACTIONS } from '../../middleware/auditAction';
import { loadRegistry } from '../registry';

const { registry } = loadRegistry(true);

describe.each(['audit_list', 'audit_summary'])('%s', (name) => {
  const tool = registry.tools.find((t) => t.name === name)!;
  const text = (param: string) => tool.params!.find((p) => p.name === param)!.description!;

  it('names every action a step is stored under, and how older rows are stored', () => {
    const named = new Set(text('action').match(/[A-Z_]{3,}/g));
    expect(['CREATE', 'UPDATE', 'DELETE', ...AUDITED_STEP_ACTIONS].filter((action) => !named.has(action))).toEqual([]);
    expect(text('action')).toMatch(/audit_facets/);
    expect(text('action')).toMatch(/lama.*CREATE/);
  });

  it('says that the search also finds document numbers', () => expect(text('search')).toMatch(/nomor dokumen/));
});
