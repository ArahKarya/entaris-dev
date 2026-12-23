/**
 * Fixed asset lines of a purchase invoice (E8-R4, `fixedAssets` of GET /purchase/invoices/:id): what the
 * invoice booked per asset account, the assets registered from it, and registering what is left.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { formatRupiah } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { PurchaseInvoiceSource } from '../fixed-assets/acquisition';
import { FixedAssetFormDialog } from '../fixed-assets/FixedAssetFormDialog';

export interface InvoiceFixedAssetsData {
  accounts: { accountId: string; accountNumber: string; name: string; itemNames: string[]; booked: number; registered: number; left: number }[];
  assets: { id: string; assetNumber: string; name: string; acquisitionCost: number; status: string }[];
}

interface InvoiceFixedAssetsProps {
  invoiceId: string;
  invoiceNumber: string;
  /** Business day of the invoice, 'YYYY-MM-DD'. */
  day: string;
  data: InvoiceFixedAssetsData;
}

export function InvoiceFixedAssets({ invoiceId, invoiceNumber, day, data }: InvoiceFixedAssetsProps) {
  const { t } = useTranslation('purchasing');
  const [registering, setRegistering] = useState<PurchaseInvoiceSource | null>(null);
  const canRegister = can('fixed_assets', 'edit');
  if (data.accounts.length === 0 && data.assets.length === 0) return null;
  return (
    <section aria-labelledby="invoice-fixed-assets" className="space-y-2">
      <h3 id="invoice-fixed-assets" className="text-sm font-semibold text-foreground">{t('invoiceFixedAssets.title')}</h3>
      {data.accounts.map((a) => (
        <div key={a.accountId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-xs">
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium text-foreground">{a.itemNames.join(', ')} · {a.accountNumber} {a.name}</p>
            <p className="num text-muted-foreground">
              {a.left > 0
                ? t('invoiceFixedAssets.left', { left: formatRupiah(a.left), booked: formatRupiah(a.booked) })
                : t('invoiceFixedAssets.allRegistered', { booked: formatRupiah(a.booked) })}
            </p>
          </div>
          {canRegister && a.left > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="max-sm:h-11"
              onClick={() => setRegistering({
                invoiceId, invoiceNumber, day, assetAccountId: a.accountId, left: a.left, itemName: a.itemNames.length === 1 ? a.itemNames[0] : '',
              })}
            >
              {t('invoiceFixedAssets.register')}
            </Button>
          )}
        </div>
      ))}
      {data.accounts.length > 0 && <p className="text-xs text-muted-foreground">{t('invoiceFixedAssets.priceFixed')}</p>}
      {data.assets.length > 0 && (
        <>
          <ul className="space-y-1 text-xs">
            {data.assets.map((a) => (
              <li key={a.id} className="flex flex-wrap justify-between gap-2">
                <span className="min-w-0"><span className="font-mono">{a.assetNumber}</span> · {a.name}</span>
                <span className="num">{formatRupiah(a.acquisitionCost)}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{t('invoiceFixedAssets.locked')}</p>
        </>
      )}
      {registering && (
        <FixedAssetFormDialog open onOpenChange={(open) => !open && setRegistering(null)} purchase={registering} />
      )}
    </section>
  );
}
