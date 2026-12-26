/**
 * Employee of an advance row that is already posted (E8-R11): rows from before the employee was required,
 * or one posted for the wrong person. The journal does not change. Needs doc.cancel.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { apiError } from '@/components/fixed-assets/errors';
import { formatMoney } from '@/components/payment-requests/payment-request';
import { CB_ENDPOINT } from './cash-book';
import { employeeOptions, useCashBookEmployees } from './cash-book-advance';

/** The posted cash book row, as the draft or the advance balances list it. */
export interface AssignableRow {
  id: string;
  /** What the user knows the row by, e.g. "DKB-202612-0001 #3". */
  number: string;
  description: string;
  amount: number;
  day: string;
  employeeId: string | null;
}

export function AssignEmployeeDialog({ row, onClose }: { row: AssignableRow | null; onClose: () => void }) {
  return (
    <Dialog open={row !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="sm">{row && <AssignForm key={row.id} row={row} onClose={onClose} />}</DialogContent>
    </Dialog>
  );
}

function AssignForm({ row, onClose }: { row: AssignableRow; onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [employeeId, setEmployeeId] = useState(row.employeeId ?? '');
  const employees = useCashBookEmployees(row.day);
  const options = useMemo(() => employeeOptions(employees.data ?? []), [employees.data]);

  const assign = useMutation({
    mutationFn: async () => (await api.patch<{ employeeName: string }>(`${CB_ENDPOINT}/rows/${row.id}/employee`, { employeeId })).data,
    onSuccess: async (res) => {
      toast.success(t('advanceEmployee.assigned', { number: row.number, name: res.employeeName }));
      onClose();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['cash-book-drafts'] }),
        qc.invalidateQueries({ queryKey: ['payment-requests'] }),
      ]);
    },
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('advanceEmployee.dialog.title')}</DialogTitle>
        <DialogDescription>{t('advanceEmployee.dialog.description')}</DialogDescription>
      </DialogHeader>
      <p className="text-sm text-foreground">
        <span className="num font-medium">{row.number}</span> · {row.description} · <span className="num">{formatMoney(Math.abs(row.amount))}</span>
      </p>
      <ComboField
        label={t('advanceEmployee.dialog.employee')}
        required
        value={employeeId}
        onChange={setEmployeeId}
        options={options}
        placeholder={t('advanceEmployee.placeholder')}
        searchPlaceholder={t('advanceEmployee.search')}
        loading={employees.isLoading}
        error={employees.isError ? t('advanceEmployee.loadFailed') : undefined}
      />
      {assign.isError && <p role="alert" className="text-sm text-danger-text">{apiError(assign.error, t('advanceEmployee.assignFailed'))}</p>}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" disabled={assign.isPending}>{t('advanceEmployee.dialog.cancel')}</Button>
        </DialogClose>
        <Button onClick={() => assign.mutate()} loading={assign.isPending} disabled={!employeeId || employeeId === row.employeeId}>
          {t('advanceEmployee.dialog.save')}
        </Button>
      </DialogFooter>
    </>
  );
}
