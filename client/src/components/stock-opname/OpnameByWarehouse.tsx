/** "Selisih per Gudang": when each warehouse was last counted, and what in it never was. */
import { useQuery } from '@tanstack/react-query';
import { ClipboardCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { DocumentLink, LoadError } from '@/components/shared';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';

interface WarehouseCount {
  warehouseId: string;
  code: string;
  name: string;
  itemsNeverCounted: number;
  /** The same of goods Customers consigned to us. */
  consignedNeverCounted?: number;
  lastCount: { id: string; opnameNumber: string; date: string } | null;
  openDraft: { id: string; draftNumber: string } | null;
}

interface Props {
  canCount: boolean;
  onStart: (warehouseId: string) => void;
  onOpenDraft: (id: string) => void;
  onOpenCount: (id: string) => void;
}

export function OpnameByWarehouse({ canCount, onStart, onOpenDraft, onOpenCount }: Props) {
  const { t } = useTranslation('stockCount');
  const { t: tk } = useTranslation('consignment');
  const { data, isError, refetch } = useQuery({
    queryKey: ['stock-opname', 'by-warehouse'],
    queryFn: async () => (await api.get<{ data?: WarehouseCount[] }>('/stock-opname/by-warehouse')).data.data ?? [],
  });
  if (isError) return <LoadError title={t('byWarehouse.loadFailed')} onRetry={() => void refetch()} />;
  if (!data?.length) return null;
  return (
    <section aria-labelledby="opname-by-warehouse" className="space-y-2">
      <h2 id="opname-by-warehouse" className="text-base font-semibold text-foreground">{t('byWarehouse.title')}</h2>
      <p className="text-sm text-muted-foreground">{t('byWarehouse.description')}</p>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {data.map((w) => (
          <li key={w.warehouseId} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 text-sm">
            <p className="break-words font-medium text-foreground">{w.name}</p>
            <div className="flex-1 space-y-0.5 text-xs text-muted-foreground">
              <p>
                {w.lastCount ? (
                  <>{t('byWarehouse.lastCount', { date: formatDate(w.lastCount.date) })} <DocumentLink onClick={() => onOpenCount(w.lastCount!.id)}>{w.lastCount.opnameNumber}</DocumentLink></>
                ) : t('byWarehouse.noCount')}
              </p>
              <p className={cn(w.itemsNeverCounted > 0 && 'text-warning-text')}>{t('byWarehouse.neverCounted', { count: w.itemsNeverCounted })}</p>
              {!!w.consignedNeverCounted && <p className="text-warning-text">{tk('count.neverCounted', { count: w.consignedNeverCounted })}</p>}
            </div>
            {canCount && (
              <Button
                size="sm" variant="outline" className="self-start"
                aria-label={t(w.openDraft ? 'byWarehouse.continueAria' : 'byWarehouse.startAria', { name: w.name })}
                onClick={() => (w.openDraft ? onOpenDraft(w.openDraft.id) : onStart(w.warehouseId))}
              >
                <ClipboardCheck aria-hidden />
                {t(w.openDraft ? 'byWarehouse.continue' : 'byWarehouse.start')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
