/**
 * Invoices a deposit offset settles, each with its own amount (server: allocations on
 * POST /<deposits>/:id/refund, which must add up to offsetAmount). Lists the party's open invoices
 * dated on or before the offset date, as the server only settles those.
 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { NumberInput } from '@/components/ui/number-input';
import { Button } from '@/components/ui/button';
import type { OffsetAllocationMap, OffsetMode } from './allocations';

export type OffsetSide = 'customer' | 'vendor';

interface OpenInvoice {
  id: string;
  invoiceNumber: string;
  date: string;
  dueDate: string | null;
  status: string;
  outstanding: number;
}

/** Same open statuses as services/depositSettlement.ts. */
const OPEN_STATUSES = ['Submitted', 'PartiallyPaid', 'Overdue'];
const TOLERANCE = 0.01;

const ENDPOINT: Record<OffsetSide, string> = {
  customer: '/sales/invoices',
  vendor: '/purchase/invoices',
};

export function OffsetModeSwitch({ mode, onChange }: { mode: OffsetMode; onChange: (mode: OffsetMode) => void }) {
  const { t } = useTranslation('finance');
  return (
    <div role="group" aria-label={t('depositOffsetPicker.modeLabel')} className="flex flex-wrap gap-2">
      {(['fifo', 'choose'] as const).map((m) => (
        <Button key={m} type="button" size="sm" variant={mode === m ? 'secondary' : 'outline'} aria-pressed={mode === m} onClick={() => onChange(m)}>
          {t(`depositOffsetPicker.mode.${m}`)}
        </Button>
      ))}
    </div>
  );
}

interface Props {
  side: OffsetSide;
  partyId: string;
  /** Offset date (YYYY-MM-DD); later invoices are left out. */
  date: string;
  value: OffsetAllocationMap;
  onChange: (next: OffsetAllocationMap) => void;
}

export function OffsetInvoicePicker({ side, partyId, date, value, onChange }: Props) {
  const { t } = useTranslation('finance');

  const invoicesQuery = useQuery({
    queryKey: ['deposit-offset-invoices', side, partyId],
    queryFn: async () => {
      const res = await api.get(ENDPOINT[side], { params: { partyId, limit: 500 } });
      const rows: Array<Record<string, unknown>> = res.data.data ?? res.data;
      return rows.map((r): OpenInvoice => ({
        id: String(r.id),
        invoiceNumber: String(r.invoiceNumber ?? ''),
        date: String(r.date ?? ''),
        dueDate: r.dueDate ? String(r.dueDate) : null,
        status: String(r.status ?? ''),
        outstanding: Number(r.outstanding ?? 0),
      }));
    },
  });

  const invoices = (invoicesQuery.data ?? []).filter(
    (inv) => OPEN_STATUSES.includes(inv.status) && inv.outstanding > TOLERANCE && inv.date.slice(0, 10) <= date,
  );

  const setAmount = (id: string, amount: number) => onChange({ ...value, [id]: Math.max(0, amount) });

  // Amounts on invoices the list no longer shows (offset date moved back, invoice settled since)
  // would stay in the total and the allocations without a row to clear them, so drop them.
  // An empty date is a half-typed one: keep the amounts until it is a full date again.
  const visibleKey = invoices.map((inv) => inv.id).join(',');
  const loaded = invoicesQuery.isSuccess;
  useEffect(() => {
    if (!loaded || !date) return;
    const visible = new Set(visibleKey ? visibleKey.split(',') : []);
    const hidden = Object.keys(value).filter((id) => value[id] > 0 && !visible.has(id));
    if (hidden.length === 0) return;
    onChange(Object.fromEntries(Object.entries(value).filter(([id]) => visible.has(id))));
  }, [loaded, date, visibleKey, value, onChange]);

  if (invoicesQuery.isLoading) return <p className="text-xs text-muted-foreground">{t('depositOffsetPicker.loading')}</p>;
  if (invoicesQuery.isError) {
    return <p className="text-xs text-danger-text" role="alert">{t('depositOffsetPicker.loadFailed')}</p>;
  }
  if (invoices.length === 0) return <p className="text-xs text-muted-foreground">{t('depositOffsetPicker.empty')}</p>;

  return (
    <ul aria-label={t('depositOffsetPicker.listLabel')} className="divide-y divide-border rounded border border-border">
      {invoices.map((inv) => (
        <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="min-w-0 text-xs">
            <p className="num font-mono font-medium text-foreground">{inv.invoiceNumber}</p>
            <p className="num text-muted-foreground">
              {formatDate(inv.date)} · {t('depositOffsetPicker.outstanding', { amount: formatRupiah(inv.outstanding) })}
            </p>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-1">
            <NumberInput
              step="0.01"
              min={0}
              max={inv.outstanding}
              inputMode="decimal"
              aria-label={t('depositOffsetPicker.amountAria', { number: inv.invoiceNumber })}
              value={value[inv.id] || ''}
              onChange={(e) => setAmount(inv.id, Number(e.target.value) || 0)}
              className="h-9 w-36 text-right"
              placeholder="0"
            />
            <Button type="button" variant="link" size="sm" onClick={() => setAmount(inv.id, inv.outstanding)}>
              {t('depositOffsetPicker.full')}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
