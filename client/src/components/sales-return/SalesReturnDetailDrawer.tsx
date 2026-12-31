/** Detail of a posted sales return: lines, how the value was settled, its journal, and the credit note PDF. */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Ban } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import { salesReturnFigures, type SalesReturnDetail } from '@/lib/salesReturn';
import { Button } from '@/components/ui/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { DocumentLink, LoadError, LoadingState, StatusBadge } from '@/components/shared';
import { TableRegion } from '@/components/sales-a/overlay-parts';
import PDFDownloadButton from '../PDFDownloadButton';

interface Props {
  returnId: string | null;
  onClose: () => void;
  /** Left out for a role that may not open Invoices. */
  onOpenInvoice?: (invoiceId: string) => void;
  /** Left out for a user who may not cancel a return. */
  onCancel?: (target: { id: string; returnNumber: string }) => void;
}

const heading = 'mb-2 text-sm font-semibold text-foreground';

function Figures({ doc }: { doc: SalesReturnDetail }) {
  const { t } = useTranslation('sales');
  const f = salesReturnFigures(doc);
  const rows = [
    { key: 'grossAmount', value: f.gross, always: true },
    { key: 'adjustment', value: f.adjustment },
    { key: 'subtotal', value: f.subtotal, always: true },
    { key: 'taxAmount', value: f.tax },
    { key: 'pphAmount', value: -f.pph },
    { key: 'totalReturn', value: f.total, always: true, strong: true },
    { key: 'arReduce', value: f.arReduced, always: true },
    { key: 'credit', value: f.credit },
  ] as const;
  return (
    <dl className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
      {rows.filter((row) => ('always' in row && row.always) || row.value !== 0).map((row) => {
        const strong = 'strong' in row && row.strong;
        return (
          <div key={row.key} className={`flex justify-between gap-3 ${strong ? 'border-t border-border pt-1 font-semibold' : ''}`}>
            <dt className={strong ? 'text-foreground' : 'text-muted-foreground'}>{t(`salesReturnModal.preview.rows.${row.key}`)}</dt>
            <dd className="shrink-0 tabular-nums">{row.value < 0 ? '−' : ''}{formatRupiah(Math.abs(row.value))}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** A return before billing moves no receivable, so it has no credit note figures. */
function DeliveryNote({ tax }: { tax: number }) {
  const { t } = useTranslation('deliveryReturn');
  return (
    <div className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
      {tax > 0 && <p className="flex justify-between gap-3"><span className="text-muted-foreground">{t('preview.taxAmount')}</span> <span className="tabular-nums">{formatRupiah(tax)}</span></p>}
      <p className="text-xs text-muted-foreground">{t('detail.noReceivable')}</p>
    </div>
  );
}

function Lines({ doc }: { doc: SalesReturnDetail }) {
  const { t } = useTranslation('sales');
  const priced = !doc.deliveryOrder;
  return (
    <TableRegion label={t('salesReturnDetail.lines')}>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-border text-muted-foreground">
            <th scope="col" className="px-2 py-1.5 text-left">{t('salesDoc.item')}</th>
            <th scope="col" className="px-2 py-1.5 text-right">{t('salesDoc.qty')}</th>
            {priced && <th scope="col" className="px-2 py-1.5 text-right">{t('salesDoc.amount')}</th>}
          </tr>
        </thead>
        <tbody>
          {doc.items.map((it) => (
            <tr key={it.id} className="border-b border-border/50">
              <td className="px-2 py-1.5">
                <p className="break-words font-medium text-foreground">{it.itemName}</p>
                <p className="text-[11px] tabular-nums text-muted-foreground">
                  {priced && `${t('salesDoc.priceEach', { price: formatRupiah(Number(it.rate)) })} · `}
                  {Number(it.discount ?? 0) > 0 && `${t('salesReturnModal.table.discount', { value: Number(it.discount) })} · `}
                  {it.restock ? t('salesReturnDetail.restocked') : t('salesReturnDetail.notRestocked')}
                </p>
              </td>
              <td className="whitespace-nowrap px-2 text-right tabular-nums">{formatNumber(Number(it.quantity), { maxDecimals: 3 })} {it.unit}</td>
              {priced && <td className="px-2 text-right font-semibold tabular-nums">{formatRupiah(Number(it.amount))}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </TableRegion>
  );
}

function Journal({ journal }: { journal: NonNullable<SalesReturnDetail['journal']> }) {
  const { t } = useTranslation('sales');
  return (
    <section aria-label={t('salesReturnDetail.journal')}>
      <h3 className={heading}>{t('salesReturnDetail.journal')} <span className="font-mono text-xs font-normal text-muted-foreground">{journal.entryNumber}</span></h3>
      <ul className="divide-y divide-border rounded-lg border border-border text-xs">
        {journal.items.map((line) => {
          const debit = Number(line.debit) > 0;
          return (
            <li key={line.id} className="flex items-start justify-between gap-3 px-3 py-2">
              <span className="min-w-0 break-words">
                {debit ? t('salesReturnDetail.debit') : t('salesReturnDetail.creditSide')}{' '}
                <span className="text-muted-foreground">{line.account ? `${line.account.accountNumber} ${line.account.name}` : '—'}</span>
              </span>
              <span className="shrink-0 tabular-nums">{formatRupiah(Number(debit ? line.debit : line.credit))}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SalesReturnDetailDrawer({ returnId, onClose, onOpenInvoice, onCancel }: Props) {
  const { t } = useTranslation(['sales', 'common', 'deliveryReturn']);
  const company = useCompanyPDF();
  const { data: doc, isLoading, error, refetch } = useQuery({
    queryKey: ['sales-returns', 'detail', returnId],
    queryFn: async () => (await api.get<SalesReturnDetail>(`/sales-returns/${returnId}`)).data,
    enabled: !!returnId,
  });
  if (!returnId) return null;
  const invoice = doc?.salesInvoice;
  const note = doc?.deliveryOrder;

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="md">
        <SheetHeader>
          <SheetTitle>{t('salesReturnDetail.title')}</SheetTitle>
          <SheetDescription className="font-mono">{doc?.returnNumber ?? (error ? t('common:errors.loadFailed') : t('salesReturnDetail.loading'))}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          {isLoading ? (
            <LoadingState label={t('salesReturnDetail.loading')} />
          ) : !doc ? (
            <LoadError error={error} onRetry={() => void refetch()} notFound={{ title: t('salesReturnDetail.notFound') }} />
          ) : (
            <>
              <dl className="space-y-2 rounded-lg bg-muted/40 p-3 text-xs [&>div]:flex [&>div]:items-center [&>div]:justify-between [&>div]:gap-3 [&_dt]:text-muted-foreground">
                <div><dt>{t('salesReturnsPage.columns.status')}</dt><dd><StatusBadge status={doc.status} docType="sales_return" /></dd></div>
                <div><dt>{t('salesReturnsPage.columns.date')}</dt><dd className="font-medium">{formatDate(doc.date)}</dd></div>
                <div><dt>{t('salesReturnsPage.columns.customer')}</dt><dd className="text-right font-medium">{doc.customer?.name ?? '—'}</dd></div>
                <div>
                  <dt>{note ? t('deliveryReturn:detail.source') : t('salesReturnsPage.columns.sourceInvoice')}</dt>
                  <dd>
                    {invoice && onOpenInvoice
                      ? <DocumentLink focusable onClick={() => onOpenInvoice(invoice.id)}>{invoice.invoiceNumber}</DocumentLink>
                      : <span className="font-mono">{invoice?.invoiceNumber ?? note?.doNumber ?? '—'}</span>}
                  </dd>
                </div>
                {doc.buyerNoteNumber && <div><dt>{t('deliveryReturn:detail.buyerNote')}</dt><dd className="break-all text-right font-mono">{doc.buyerNoteNumber}</dd></div>}
                {doc.reason && <div><dt>{t('salesReturnDetail.reason')}</dt><dd className="text-right">{doc.reason}</dd></div>}
                {doc.notes && <div><dt>{t('salesReturnDetail.notes')}</dt><dd className="text-right">{doc.notes}</dd></div>}
              </dl>
              <section>
                <h3 className={heading}>{t('salesReturnDetail.lines')}</h3>
                <Lines doc={doc} />
              </section>
              {note ? <DeliveryNote tax={Number(doc.taxAmount)} /> : <Figures doc={doc} />}
              {doc.journal && <Journal journal={doc.journal} />}
            </>
          )}
        </SheetBody>
        {doc && (
          <SheetFooter>
            {onCancel && doc.status === 'Submitted' && (
              <Button variant="ghost" className="text-danger-text max-sm:h-11" onClick={() => onCancel({ id: doc.id, returnNumber: doc.returnNumber })}>
                <Ban aria-hidden /> {t('salesReturnsPage.cancelAction')}
              </Button>
            )}
            {!note && <PDFDownloadButton
              build={async () => {
                const { default: SalesReturnPDF } = await import('@/lib/pdf/SalesReturnPDF');
                return <SalesReturnPDF doc={doc} company={company} />;
              }}
              fileName={`${doc.returnNumber}.pdf`}
              className="max-sm:h-11"
              label={t('salesReturnDetail.pdf')}
            />}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
