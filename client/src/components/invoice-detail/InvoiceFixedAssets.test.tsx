import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { form, rights } = vi.hoisted(() => ({ form: vi.fn(), rights: { edit: true } }));
vi.mock('@/lib/permissions', () => ({ can: () => rights.edit }));
vi.mock('../fixed-assets/FixedAssetFormDialog', () => ({ FixedAssetFormDialog: (props: object) => { form(props); return null; } }));

import { InvoiceFixedAssets, type InvoiceFixedAssetsData } from './InvoiceFixedAssets';

const account = { accountId: 'a-mesin', accountNumber: '1.6.4', name: 'Mesin', itemNames: ['Mesin giling'], booked: 120_000_000, registered: 60_000_000, left: 60_000_000 };
const asset = { id: 'fa-1', assetNumber: 'FA-209703-0001', name: 'Mesin A', acquisitionCost: 60_000_000, status: 'Active' };
const show = (data: InvoiceFixedAssetsData) =>
  render(<InvoiceFixedAssets invoiceId="pi-1" invoiceNumber="PI-209703-0001" day="2097-03-05" data={data} />);
const button = () => screen.queryByRole('button', { name: 'Daftarkan sebagai aset' });

beforeEach(() => {
  form.mockReset();
  rights.edit = true;
});

describe('InvoiceFixedAssets (E8-R4)', () => {
  it('lists the registered assets and offers what is left, filled in from the invoice', () => {
    show({ accounts: [account], assets: [asset] });
    expect(screen.getByText(/Belum didaftarkan: Rp\s?60\.000\.000 dari Rp\s?120\.000\.000/)).toBeInTheDocument();
    expect(screen.getByText('FA-209703-0001')).toBeInTheDocument();
    expect(screen.getByText(/tidak bisa dibatalkan/)).toBeInTheDocument();
    expect(screen.getByText(/tidak bisa direvisi/)).toBeInTheDocument();
    fireEvent.click(button()!);
    expect(form).toHaveBeenLastCalledWith(expect.objectContaining({
      open: true,
      purchase: { invoiceId: 'pi-1', invoiceNumber: 'PI-209703-0001', day: '2097-03-05', assetAccountId: 'a-mesin', left: 60_000_000, itemName: 'Mesin giling' },
    }));
  });

  it('offers nothing when all is registered or without the right to edit assets', () => {
    const { unmount } = show({ accounts: [{ ...account, registered: 120_000_000, left: 0 }], assets: [asset] });
    expect(button()).toBeNull();
    unmount();
    rights.edit = false;
    show({ accounts: [account], assets: [] });
    expect(button()).toBeNull();
  });

  it('renders nothing for an invoice without a fixed asset line', () => {
    expect(show({ accounts: [], assets: [] }).container).toBeEmptyDOMElement();
  });
});
