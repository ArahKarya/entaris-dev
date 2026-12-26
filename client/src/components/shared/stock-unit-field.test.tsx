/** Unit of a document line: locked to the stock unit for a stock item (UI audit finding 4). */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@/i18n';
import { StockUnitField } from './stock-unit-field';

const stockItems = [{ id: 'padi', unit: 'kg' }];

function show(props: { inventoryItemId?: string; unit: string; blockedBy?: string }) {
  const onChange = vi.fn();
  render(
    <StockUnitField aria-label="Satuan" stockItems={stockItems} onChange={onChange} {...props}>
      <select aria-label="Satuan bebas" />
    </StockUnitField>,
  );
  return onChange;
}

describe('StockUnitField', () => {
  it('leaves the picker for a line without a stock item', () => {
    show({ unit: 'Ton' });
    expect(screen.getByRole('combobox', { name: 'Satuan bebas' })).toBeInTheDocument();
  });

  it('shows the stock unit without a way to change it', () => {
    show({ inventoryItemId: 'padi', unit: 'Kg' });
    expect(screen.getByRole('textbox', { name: 'Satuan' })).toHaveValue('kg');
    expect(screen.getByRole('textbox', { name: 'Satuan' })).toHaveAttribute('readonly');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('marks an older line in another unit and offers the stock unit', () => {
    const onChange = show({ inventoryItemId: 'padi', unit: 'Ton' });
    const unit = screen.getByRole('textbox', { name: 'Satuan' });
    expect(unit).toHaveValue('Ton');
    expect(unit).toBeInvalid();
    expect(unit).toHaveAccessibleDescription(/kg/);
    fireEvent.click(screen.getByRole('button', { name: 'Pakai kg' }));
    expect(onChange).toHaveBeenCalledWith('kg');
  });

  it('offers no stock unit when the source document fixes the unit, and points at the explanation', () => {
    render(<p id="why">Sales Order memakai Ton</p>);
    show({ inventoryItemId: 'padi', unit: 'Ton', blockedBy: 'why' });
    const unit = screen.getByRole('textbox', { name: 'Satuan' });
    expect(unit).toHaveValue('Ton');
    expect(unit).toBeInvalid();
    expect(unit).toHaveAccessibleDescription('Sales Order memakai Ton');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('keeps the unit of an item the form does not list, locked', () => {
    show({ inventoryItemId: 'nonaktif', unit: 'Sak' });
    expect(screen.getByRole('textbox', { name: 'Satuan' })).toHaveValue('Sak');
  });
});
