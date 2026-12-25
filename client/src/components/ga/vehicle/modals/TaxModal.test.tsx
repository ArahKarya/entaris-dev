// The server keeps the posted values of a tax: the form shows them, PAID included, but does not offer to change them.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';
import type { TaxRecord } from '../types';

const { patch } = vi.hoisted(() => ({ patch: vi.fn() }));
vi.mock('../../../../lib/api', () => ({ default: { patch } }));

import { TaxModal } from './TaxInsuranceModals';

const te = i18n.getFixedT(null, 'eam') as unknown as (key: string) => string;
const POSTED_FIELDS = ['fleet.taxModals.type', 'fleet.taxModals.year', 'fleet.taxModals.cost', 'fleet.taxModals.paidAt', 'fleet.field.status'];

const record = (over: Partial<TaxRecord>): TaxRecord => ({
  id: 't1', type: 'KIR', periodYear: 2026, amount: 500_000, paidAt: '2026-03-10T00:00:00.000Z',
  dueDate: '2026-03-31T00:00:00.000Z', status: 'PAID', notes: null, ...over,
});
const field = (key: string) => screen.getByLabelText(te(key), { exact: false }) as HTMLInputElement | HTMLSelectElement;

function open(editRecord: TaxRecord) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TaxModal assetId="v1" editRecord={editRecord} onClose={vi.fn()} onSaved={vi.fn()} />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  patch.mockReset();
  patch.mockResolvedValue({ data: { id: 't1' } });
});

describe('TaxModal', () => {
  it.each([
    ['posted by journal', { journalEntryId: 'je1' }, 'fleet.taxModals.lockedPosted'],
    ['posted by invoice', { purchaseInvoiceId: 'pi1' }, 'fleet.taxModals.lockedPosted'],
    ['paid by hand in finance', {}, 'fleet.taxModals.lockedPaid'],
  ])('a tax %s shows PAID with its posted fields locked, and still saves notes', async (_label, links, hint) => {
    open(record(links));
    expect(screen.getByText(te(hint))).toBeTruthy();
    const status = field('fleet.field.status') as HTMLSelectElement;
    expect([status.value, status.selectedOptions[0]?.textContent]).toEqual(['PAID', te('vehicle.recordStatus.PAID')]);
    for (const key of POSTED_FIELDS) expect(field(key).disabled, key).toBe(true);
    expect(field('fleet.taxModals.dueDate').disabled).toBe(false);

    fireEvent.change(field('fleet.field.notes'), { target: { value: 'Bukti di map 3' } });
    fireEvent.click(screen.getByRole('button', { name: te('fleet.form.save') }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toMatchObject({ status: 'PAID', amount: 500_000, paidAt: '2026-03-10', notes: 'Bukti di map 3' });
  });

  it('an unposted tax stays editable and does not offer PAID', () => {
    open(record({ status: 'ACTIVE', paidAt: null }));
    for (const key of POSTED_FIELDS) expect(field(key).disabled, key).toBe(false);
    const options = [...(field('fleet.field.status') as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(['ACTIVE', 'EXPIRED', 'IN_PROCESS']);
    expect(screen.queryByText(te('fleet.taxModals.lockedPosted'))).toBeNull();
  });
});
