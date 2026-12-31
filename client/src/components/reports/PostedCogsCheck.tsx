import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { ReportNotice } from '@/components/report-kit';

/** glCheck of GET /reports/hpp and /reports/profitability-per-sku (E3-R14). */
export interface PostedCogsGlCheck {
  glCogs: number;
  salesGlCogs: number;
  reportCogs: number;
  difference: number;
  salesDifference: number;
  sources: Array<{ source: string; amount: number }>;
}

/** meta of the same responses. */
export interface PostedCogsMeta {
  /** Invoices whose lines do not add up to their total (revenue split as computed). */
  invoiceTotalMismatch?: string[];
  /** Invoices from before per-line PPN whose header PPN was posted as revenue; left out of the report. */
  headerTaxInRevenue?: Array<{ invoiceNumber: string; amount: number }>;
  /** First day the month-end accrual covers; null while it is off. */
  accrualFrom?: string | null;
}

/** Origins the server can send for the COGS account; any other is shown with a generic label and its code. */
const KNOWN_SOURCES = [
  'SalesInvoice', 'SalesReturn', 'InventoryTrueUp', 'ProductionRun', 'StockOpname', 'NegativeStockSettle', 'LegacyCogsSettle',
  'PurchaseRevision', 'PurchaseLandedCost', 'PurchaseInvoice', 'GoodsReceipt', 'StockTransfer', 'OpeningBalance', 'DeliveryOrder', 'DeliveryRestVat', 'Other',
] as const;
type KnownSource = (typeof KNOWN_SOURCES)[number];
const isKnown = (s: string): s is KnownSource => (KNOWN_SOURCES as readonly string[]).includes(s);

interface Props {
  check: PostedCogsGlCheck | undefined;
  meta?: PostedCogsMeta;
}

const money = (n: number) => formatRupiah(n, { symbol: false, negative: 'parens' });

/**
 * The report COGS against the COGS account's ledger movement of the same period, with the GL rows by
 * origin. A difference is expected for COGS that is not a sale (production rest, true-up, stock
 * count, manual journal); a sales difference is a posting to look at.
 */
export function PostedCogsCheck({ check, meta }: Props) {
  const { t } = useTranslation('reports');
  if (!check) return null;
  const mismatch = meta?.invoiceTotalMismatch ?? [];
  const headerTax = meta?.headerTaxInRevenue ?? [];
  const sourceLabel = (s: string): string => (isKnown(s) ? t(`postedCogs.sources.${s}`) : t('postedCogs.sourceOther', { code: s }));
  const salesOff = check.salesDifference !== 0;
  return (
    <ReportNotice tone={salesOff || mismatch.length > 0 || headerTax.length > 0 ? 'warning' : 'info'}>
      <p className="font-medium">{t('postedCogs.title')}</p>
      <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 text-xs tabular-nums">
        <dt>{t('postedCogs.reportCogs')}</dt>
        <dd className="text-right">{money(check.reportCogs)}</dd>
        <dt>{t('postedCogs.glCogs')}</dt>
        <dd className="text-right">{money(check.glCogs)}</dd>
        {check.sources.map((s) => (
          <div key={s.source} className="contents">
            <dt className="pl-3">{sourceLabel(s.source)}</dt>
            <dd className="text-right">{money(s.amount)}</dd>
          </div>
        ))}
        <dt className="font-medium">{t('postedCogs.difference')}</dt>
        <dd className="text-right font-medium">{money(check.difference)}</dd>
      </dl>
      <p className="mt-1 text-xs">{salesOff ? t('postedCogs.salesDifference', { amount: money(check.salesDifference) }) : t('postedCogs.explain')}</p>
      {mismatch.length > 0 && <p className="mt-1 text-xs">{t('postedCogs.mismatch', { invoices: mismatch.join(', ') })}</p>}
      {headerTax.length > 0 && (
        <p className="mt-1 text-xs">
          {t('postedCogs.headerTax', { invoices: headerTax.map((h) => `${h.invoiceNumber} (${money(h.amount)})`).join(', ') })}
        </p>
      )}
    </ReportNotice>
  );
}
