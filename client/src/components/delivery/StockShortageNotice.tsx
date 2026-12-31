import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Field } from '@/components/shared';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { LOCALE } from '@/lib/format';

export interface StockShortage {
  id: string;
  name: string;
  unit: string;
  warehouse: string;
  available: number;
  needed: number;
}

interface StockShortageNoticeProps {
  shortages: readonly StockShortage[];
  /** Only a sale may go below zero stock. */
  sale: boolean;
  /** May allow it at once; anybody else asks for approval. */
  isAdmin: boolean;
  allow: boolean;
  onAllow: (allow: boolean) => void;
  reason: string;
  onReason: (reason: string) => void;
}

const fmt3 = (n: number) => n.toLocaleString(LOCALE, { maximumFractionDigits: 3 });

/** What a Surat Jalan takes beyond the stock of its warehouses, and the way to post it anyway. */
export function StockShortageNotice({ shortages, sale, isAdmin, allow, onAllow, reason, onReason }: StockShortageNoticeProps) {
  const { t } = useTranslation(['sales', 'delivery']);
  return (
    <div role="alert" className="rounded-lg border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
      <div className="mb-2 flex items-start gap-2">
        <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div>
          <p className="font-medium">{t('sales:deliveryOrderModal.shortage.title')}</p>
          <ul className="ml-1 mt-1 list-inside list-disc space-y-0.5 text-xs">
            {shortages.map((s) => (
              <li key={s.id}>
                <span className="font-medium">{s.name}</span> @ {s.warehouse}: {t('sales:deliveryOrderModal.shortage.line', { available: fmt3(s.available), needed: fmt3(s.needed), unit: s.unit })}
                <span> {t('sales:deliveryOrderModal.shortage.short', { qty: fmt3(s.needed - s.available) })}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      {!sale && <p className="pl-6 text-xs">{t('delivery:form.noNegativeStock')}</p>}
      {sale && <div className="mt-2 space-y-2 pl-6">
        <label className="flex cursor-pointer items-start gap-2 text-xs max-sm:min-h-11">
          <Checkbox
            className="mt-0.5"
            checked={allow}
            onCheckedChange={(checked) => onAllow(checked === true)}
          />
          {isAdmin ? (
            <span>
              <strong>{t('sales:deliveryOrderModal.shortage.adminOverride')}</strong> {t('sales:deliveryOrderModal.shortage.adminOverrideText')}
            </span>
          ) : (
            <span>
              <strong>{t('sales:deliveryOrderModal.shortage.requestApproval')}</strong> {t('sales:deliveryOrderModal.shortage.requestApprovalText')} <strong>{t('sales:deliveryOrderModal.shortage.managerApproved')}</strong>.
            </span>
          )}
        </label>
        {allow && (
          <Field label={isAdmin ? t('sales:deliveryOrderModal.shortage.reasonBypass') : t('sales:deliveryOrderModal.shortage.reasonRequest')} required>
            <Textarea
              value={reason}
              onChange={(e) => onReason(e.target.value)}
              placeholder={isAdmin ? t('sales:deliveryOrderModal.shortage.reasonBypassPlaceholder') : t('sales:deliveryOrderModal.shortage.reasonPlaceholder')}
              className="text-xs"
              rows={2}
            />
          </Field>
        )}
      </div>}
    </div>
  );
}
