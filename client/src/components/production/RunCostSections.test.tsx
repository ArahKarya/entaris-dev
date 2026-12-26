import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RunCostSection } from './RunCostSections';
import type { CostLine, CostStandard } from './run-form-utils';

const standard = (id: string): CostStandard => ({
  id, name: `Standar ${id}`, description: null, costSide: 'InputSide', basis: 'InputQty', defaultRate: 300, costAccountId: null, itemId: null,
});
const line = (standardId: string): CostLine => ({
  standardId, description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: '300', costAccountId: '',
});

const noProblems = { filled: [], refuses: () => false, messages: [], isMissing: () => false, errorOf: () => undefined };

function renderSection(standards: CostStandard[], rows: CostLine[]) {
  render(
    <RunCostSection
      title="Biaya input"
      hint=""
      rows={rows.map((c, idx) => ({ c, idx }))}
      standards={standards}
      usedStandardIds={new Set(rows.map((c) => c.standardId).filter(Boolean))}
      onAdd={vi.fn()}
      onRemove={vi.fn()}
      rowKey={(idx) => idx}
      onUpdate={vi.fn()}
      onPickStandard={vi.fn()}
      computeTotal={() => 0}
      canAdhoc={false}
      check={noProblems}
    />,
  );
  return screen.getByRole('button', { name: /add cost|tambah biaya/i });
}

describe('RunCostSection add button without production.cost_adhoc', () => {
  it('stays enabled when a stored line cites a standard no longer offered and another is free', () => {
    // S1 was switched off since the run was posted, so only S2 is offered.
    expect(renderSection([standard('s2')], [line('s1')])).toBeEnabled();
  });

  it('is disabled once every offered standard is used', () => {
    expect(renderSection([standard('s2')], [line('s1'), line('s2')])).toBeDisabled();
  });
});
