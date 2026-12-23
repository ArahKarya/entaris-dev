/**
 * The open advances of one employee, or the cash book rows without one, on a day. From here a posted
 * cash book row gets its employee (doc.cancel) and an opening balance is cancelled (journal.control).
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';
import { can, cap } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog, StatusBadge } from '@/components/shared';
import { AssignEmployeeDialog } from '@/components/cash-book/AssignEmployeeDialog';
import { apiError } from '@/components/fixed-assets/errors';
import { PR_ENDPOINT, formatMoney } from '../payment-request';
import { assignableRow, documentLink, type AdvanceDocument, type EmployeeBalance } from './advance-balances';

const money = (v: number) => formatMoney(v, { symbol: false });

interface Props {
  employee: EmployeeBalance | null;
  asOf: string;
  onClose: () => void;
}

export function AdvanceDocumentsDialog({ employee, asOf, onClose }: Props) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [assigning, setAssigning] = useState<AdvanceDocument | null>(null);
  const [cancelling, setCancelling] = useState<AdvanceDocument | null>(null);
  const canAssign = cap('doc.cancel') && can('journal', 'edit');
  const canCancel = cap('journal.control');
  // The tab is open to everyone, the journal page is not.
  const canOpenJournal = can('journal');

  const cancel = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) => api.post(`${PR_ENDPOINT}/advances/openings/${id}/cancel`, { reason }),
    onSuccess: async () => {
      toast.success(t('advanceBalances.opening.cancelled'));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['payment-requests'] }),
        qc.invalidateQueries({ queryKey: ['cash-book-drafts'] }),
      ]);
    },
    onError: (e) => toast.error(apiError(e, t('advanceBalances.opening.cancelFailed'))),
  });

  const actionOf = (doc: AdvanceDocument) => {
    if (doc.source === 'CASH_BOOK' && canAssign) {
      return (
        <Button size="sm" variant="outline" aria-label={t('advanceBalances.documents.assignLabel', { number: doc.number })} onClick={() => setAssigning(doc)}>
          {employee?.employeeId ? t('advanceEmployee.change') : t('advanceEmployee.assign')}
        </Button>
      );
    }
    if (doc.source === 'OPENING' && canCancel) {
      return <Button size="sm" variant="outline" onClick={() => setCancelling(doc)}>{t('advanceBalances.opening.cancel')}</Button>;
    }
    return null;
  };

  return (
    <>
      <Dialog open={employee !== null} onOpenChange={(open) => !open && onClose()}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>{employee?.employeeId ? employee.name : t('advanceBalances.noEmployee')}</DialogTitle>
            <DialogDescription>
              {t('advanceBalances.documents.description', { date: formatDate(asOf), balance: formatMoney(employee?.balance ?? 0) })}
            </DialogDescription>
          </DialogHeader>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard reachable */}
          <div role="region" tabIndex={0} aria-label={t('advanceBalances.documents.table')} className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full min-w-[40rem] text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="px-3 py-2 font-medium">{t('advanceBalances.documents.date')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('advanceBalances.documents.document')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('advanceBalances.documents.amount')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('advanceBalances.documents.remaining')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('advanceBalances.documents.age')}</th>
                  <th scope="col" className="px-3 py-2"><span className="sr-only">{t('advanceBalances.documents.actions')}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {employee?.documents.map((doc) => {
                  const link = doc.source === 'CASH_BOOK' && !canOpenJournal ? null : documentLink(doc);
                  return (
                    <tr key={`${doc.source}-${doc.id}`} className="align-top">
                      <td className="num whitespace-nowrap px-3 py-2 text-muted-foreground">{formatDate(doc.day)}</td>
                      <td className="px-3 py-2">
                        <p className="text-xs text-muted-foreground">{t(`advanceBalances.source.${doc.source}`)}</p>
                        {link ? (
                          <Link to={link} className="num font-medium text-primary underline-offset-2 hover:underline">{doc.number}</Link>
                        ) : (
                          doc.number && <p className="num font-medium text-foreground">{doc.number}</p>
                        )}
                        {doc.description && <p className="break-words text-foreground">{doc.description}</p>}
                        {doc.settlementStatus && <StatusBadge status={doc.settlementStatus} docType="payment_request_settlement" />}
                      </td>
                      <td className="num px-3 py-2 text-right">{money(doc.amount)}</td>
                      <td className="num px-3 py-2 text-right font-medium text-foreground">{money(doc.remaining)}</td>
                      <td className="num whitespace-nowrap px-3 py-2 text-right">{t('paymentRequests.days', { count: doc.ageDays })}</td>
                      <td className="px-3 py-2 text-right">{actionOf(doc)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </DialogContent>
      </Dialog>
      <AssignEmployeeDialog row={assigning && assignableRow(assigning, employee?.employeeId ?? null)} onClose={() => setAssigning(null)} />
      <ConfirmDialog
        open={cancelling !== null}
        onOpenChange={(open) => !open && setCancelling(null)}
        tone="danger"
        title={t('advanceBalances.opening.cancelTitle')}
        description={t('advanceBalances.opening.cancelDescription', { name: employee?.name, amount: formatMoney(cancelling?.amount ?? 0) })}
        confirmLabel={t('advanceBalances.opening.cancel')}
        requireReason
        loading={cancel.isPending}
        onConfirm={async (reason) => {
          if (cancelling) await cancel.mutateAsync({ id: cancelling.id, reason });
        }}
      />
    </>
  );
}
