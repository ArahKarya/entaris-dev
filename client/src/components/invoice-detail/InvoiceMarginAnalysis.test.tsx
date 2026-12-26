/** UI/UX 84: the margin table follows the language of the screen, without phase names or mixed terms. */
import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { InvoiceMarginAnalysis } from './InvoiceMarginAnalysis';

const items = [{ inventoryItemId: 'i1', amount: 1000, quantity: 1, unitCostLoaded: 600, inventoryItem: { averageCost: 500 } }];

afterEach(() => i18n.changeLanguage('id'));

describe('InvoiceMarginAnalysis', () => {
  it('is written in Indonesian terms', async () => {
    await i18n.changeLanguage('id');
    const { container } = render(<InvoiceMarginAnalysis items={items} />);
    expect(screen.getByText('HPP lengkap')).toBeTruthy();
    expect(container.textContent).not.toMatch(/Phase|WAC|Loaded|Revenue|COGS|tracked/);
  });

  it('is written in English in the English screen', async () => {
    await i18n.changeLanguage('en');
    const { container } = render(<InvoiceMarginAnalysis items={items} />);
    expect(screen.getByText('Full COGS')).toBeTruthy();
    expect(container.textContent).not.toMatch(/Phase|WAC|pakai|HPP|biaya/);
  });
});
