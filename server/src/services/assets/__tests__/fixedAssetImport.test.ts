import { describe, expect, it } from 'vitest';
import { translateMessage } from '../../../i18n/translateMessage';
import { importIssueMessage } from '../fixedAssetImport';

describe('importIssueMessage', () => {
  const body = { assets: [{ name: 'Mesin (A)' }, { name: ' ' }, null] };
  const message = 'Harga perolehan harus lebih dari 0.';

  it.each([
    [['assets', 0, 'acquisitionCost'], `Aset ke-1 (Mesin (A)) kolom acquisitionCost: ${message}`, 'Asset 1 (Mesin (A)) column acquisitionCost: Acquisition cost must be greater than 0.'],
    [['assets', 1, 'acquisitionCost'], `Aset ke-2 (-) kolom acquisitionCost: ${message}`, 'Asset 2 (-) column acquisitionCost: Acquisition cost must be greater than 0.'],
    [['assets', 2], `Aset ke-3 (-): ${message}`, 'Asset 3 (-): Acquisition cost must be greater than 0.'],
    [['assets'], message, 'Acquisition cost must be greater than 0.'],
    [['acquisitionSource'], message, 'Acquisition cost must be greater than 0.'],
  ])('%j', (path, id, en) => {
    expect(importIssueMessage({ path, message }, body)).toBe(id);
    expect(translateMessage(id, 'en')).toBe(en);
  });
});
