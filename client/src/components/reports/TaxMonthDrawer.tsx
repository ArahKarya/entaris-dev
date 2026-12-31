import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import api from '@/lib/api';
import { openableDocumentLink } from '@/lib/documentLink';
import { EMPTY_VALUE, formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { EmptyState, LoadError, LoadingState } from '@/components/shared';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { TableScroll } from '@/components/ui/scroll-box';

type Side = 'output' | 'input';
type Kind = 'INVOICE' | 'DELIVERY_ACCRUAL' | 'DELIVERY_ACCRUAL_BACK' | 'FREE_GOODS' | 'REST_NOT_CHARGED' | 'REST_REOPENED' | 'SALES_RETURN'
  | 'PURCHASE_INVOICE' | 'PURCHASE_REVISION' | 'PURCHASE_RETURN' | 'ASSET';

/** A document of GET /tax/report/rows. */
interface TaxRow {
  side: Side;
  kind: Kind;
  day: string;
  documentType: string;
  documentId: string;
  number: string;
  party: string | null;
  sourceNumber: string | null;
  buyerNoteNumber: string | null;
  base: number | null;
  vat: number;
  inCost: number;
  exempt: number;
  notTaxable: number;
}

interface ManualRow {
  side: Side;
  id: string;
  day: string;
  number: string;
  narration: string | null;
  amount: number;
}

interface TaxRows {
  rows: TaxRow[];
  manualJournals: ManualRow[];
}

export interface TaxMonthRange {
  label: string;
  startDate: string;
  endDate: string;
}

const money = (n: number) => formatRupiah(n, { symbol: false, negative: 'parens' });
const TH = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
const NUM = 'whitespace-nowrap px-3 py-2.5 text-right tabular-nums';

function Table({ title, head, children }: { title: string; head: ReadonlyArray<{ label: string; right?: boolean }>; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      <TableScroll label={title} frameClassName="rounded-lg border border-border">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="bg-muted/50">
              {head.map((h) => <th key={h.label} scope="col" className={cn(TH, h.right ? 'text-right' : 'text-left')}>{h.label}</th>)}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </TableScroll>
    </section>
  );
}

function DocumentNumber({ type, id, number }: { type: string; id: string; number: string }) {
  const to = openableDocumentLink({ type, id, number });
  return to ? <Link to={to} className="font-medium text-primary underline-offset-2 hover:underline">{number}</Link> : <span className="font-medium">{number}</span>;
}

/** The documents behind one month of the tax report, and the manual journals beside them. */
export function TaxMonthDrawer({ month, onClose }: { month: TaxMonthRange | null; onClose: () => void }) {
  const { t } = useTranslation('vat');
  const range = month && { startDate: month.startDate, endDate: month.endDate };
  const { data, isLoading, isError, refetch } = useQuery<TaxRows>({
    queryKey: ['tax-report-rows', range?.startDate, range?.endDate],
    queryFn: async () => (await api.get('/tax/report/rows', { params: range })).data,
    enabled: !!range,
  });

  const documents = (side: Side) => {
    const rows = (data?.rows ?? []).filter((r) => r.side === side);
    if (rows.length === 0) return null;
    const last = side === 'input' ? [{ label: t('report.inCost'), right: true }] : [];
    return (
      <Table
        title={t(`report.side.${side}`)}
        head={[
          { label: t('report.rows.date') }, { label: t('report.rows.document') }, { label: t('report.rows.party') },
          { label: t('report.rows.base'), right: true }, { label: t('report.rows.vat'), right: true }, ...last,
        ]}
      >
        {/* One document can have equal events on one day (two price revisions, two closings); the list is fixed per load. */}
        {rows.map((r, i) => (
          <tr key={`${i}-${r.kind}-${r.documentId}`} className="border-t border-border align-top">
            <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{formatDate(r.day)}</td>
            <td className="px-3 py-2.5">
              <DocumentNumber type={r.documentType} id={r.documentId} number={r.number} />
              <span className="block text-xs text-muted-foreground">{t(`report.kind.${r.kind}`)}</span>
              {r.sourceNumber && <span className="block text-xs text-muted-foreground">{t('report.rows.source', { number: r.sourceNumber })}</span>}
              {r.buyerNoteNumber && <span className="block text-xs text-muted-foreground">{t('report.rows.buyerNote', { number: r.buyerNoteNumber })}</span>}
              {r.exempt !== 0 && <span className="block text-xs text-muted-foreground">{t('report.rows.exempt', { amount: money(r.exempt) })}</span>}
              {r.notTaxable !== 0 && <span className="block text-xs text-muted-foreground">{t('report.rows.notTaxable', { amount: money(r.notTaxable) })}</span>}
            </td>
            <td className="px-3 py-2.5">{r.party ?? EMPTY_VALUE}</td>
            <td className={NUM}>{r.base === null ? EMPTY_VALUE : money(r.base)}</td>
            <td className={NUM}>{money(r.vat)}</td>
            {side === 'input' && <td className={NUM}>{money(r.inCost)}</td>}
          </tr>
        ))}
      </Table>
    );
  };

  const manual = data?.manualJournals ?? [];
  return (
    <Sheet open={!!month} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="lg">
        <SheetHeader>
          <SheetTitle>{t('report.rows.title', { month: month?.label })}</SheetTitle>
          <SheetDescription>{t('report.rows.subtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody role="region" aria-label={t('report.rows.title', { month: month?.label })} tabIndex={0}>
          {isLoading ? <LoadingState label={t('report.rows.loading')} />
            : isError ? <LoadError onRetry={() => refetch()} title={t('report.rows.failed')} />
              : data && data.rows.length + manual.length === 0 ? <EmptyState title={t('report.rows.empty')} />
                : (
                  <div className="space-y-6">
                    {documents('output')}
                    {documents('input')}
                    {manual.length > 0 && (
                      <Table
                        title={t('report.manual')}
                        head={[{ label: t('report.rows.date') }, { label: t('report.rows.journal') }, { label: t('report.rows.account') }, { label: t('report.rows.vat'), right: true }]}
                      >
                        {manual.map((j) => (
                          <tr key={`${j.side}-${j.id}`} className="border-t border-border align-top">
                            <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{formatDate(j.day)}</td>
                            <td className="px-3 py-2.5">
                              <DocumentNumber type="JournalEntry" id={j.id} number={j.number} />
                              {j.narration && <span className="block text-xs text-muted-foreground">{j.narration}</span>}
                            </td>
                            <td className="px-3 py-2.5">{t(`report.side.${j.side}`)}</td>
                            <td className={NUM}>{money(j.amount)}</td>
                          </tr>
                        ))}
                      </Table>
                    )}
                  </div>
                )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
