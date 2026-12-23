import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { put, get, post } = vi.hoisted(() => ({ put: vi.fn(), get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { put, get, post } }));

import RecurringTemplateModal from './RecurringTemplateModal';

const template = (dayOfMonth: number, nextRunDate: string) => ({
  id: 'tpl-1', name: 'Sewa gudang', templateType: 'journal', frequency: 'monthly', dayOfMonth, isActive: true,
  nextRunDate: `${nextRunDate}T00:00:00.000Z`,
  templateData: {
    narration: 'Sewa gudang',
    items: [
      { accountId: 'a-1', debit: '7500000.00', credit: '0.00' },
      { accountId: 'a-2', debit: '0.00', credit: '7500000.00' },
    ],
  },
});

beforeEach(() => {
  put.mockReset().mockResolvedValue({ data: {} });
  get.mockReset().mockResolvedValue({ data: { data: [] } });
});

function renderEdit(dayOfMonth: number, nextRunDate: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <RecurringTemplateModal isOpen onClose={vi.fn()} editTemplate={template(dayOfMonth, nextRunDate)} />
    </QueryClientProvider>,
  );
}

const typeDate = (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });

async function saved() {
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  return put.mock.calls[0][1];
}

describe('RecurringTemplateModal (edit): day of month', () => {
  it('follows the new next date when only the date is changed', async () => {
    renderEdit(10, '2455-01-10');
    typeDate('10/01/2455', '25/02/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-02-25', dayOfMonth: 25 });
  });

  it('keeps the 31st when the new date is the last day of a shorter month', async () => {
    renderEdit(31, '2455-01-31');
    typeDate('31/01/2455', '30/06/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-06-30', dayOfMonth: 31 });
  });

  it('keeps the day the user typed', async () => {
    renderEdit(10, '2455-01-10');
    fireEvent.change(screen.getByPlaceholderText('1-31'), { target: { value: '15' } });
    typeDate('10/01/2455', '25/02/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-02-25', dayOfMonth: 15 });
  });

  it('restores the stored day when the date is put back', async () => {
    renderEdit(10, '2455-02-25');
    typeDate('25/02/2455', '03/03/2455');
    typeDate('03/03/2455', '25/02/2455');
    const body = await saved();
    expect(body.dayOfMonth).toBe(10);
    expect(body).not.toHaveProperty('nextRunDate');
  });
});
