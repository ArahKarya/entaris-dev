/**
 * Employee of an uang_muka / terima_kasbon row (E8-R11), under its account in the review table: the
 * picker with what the employee still owes on the row's date and the requests the cash book does not
 * close: by their settlement, or paid without one. On a posted row only the name, with "Tetapkan karyawan" for doc.cancel holders.
 */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, UserRoundPen, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ComboboxFilter } from '@/components/shared';
import { PR_ENDPOINT, formatMoney } from '@/components/payment-requests/payment-request';
import type { DraftRow, RowEdit } from './cash-book';
import { employeeOptions, useCashBookEmployees, type OpenAdvanceRequest } from './cash-book-advance';

const MAX_REQUESTS_SHOWN = 3;
const LINK = 'num font-medium text-primary underline-offset-2 hover:underline';

export interface AdvanceEmployeeCellProps {
  row: DraftRow;
  canEdit: boolean;
  /** What the other rows of this draft add to the remaining advance (terima_kasbon rows). */
  inDraft: number;
  onEdit: (id: string, change: RowEdit) => void;
  /** null when the user may not change the employee of a posted row. */
  onAssign: ((row: DraftRow) => void) | null;
}

function RequestList({ label, requests, hint }: { label: string; requests: readonly OpenAdvanceRequest[]; hint?: string }) {
  const { t } = useTranslation('finance');
  if (requests.length === 0) return null;
  const more = requests.length - MAX_REQUESTS_SHOWN;
  return (
    <p className="text-muted-foreground">
      {label}{' '}
      {requests.slice(0, MAX_REQUESTS_SHOWN).map((r, i) => (
        <span key={r.id}>
          {i > 0 && ', '}
          <Link to={`${PR_ENDPOINT}/${r.id}`} className={LINK}>{r.number}</Link>
        </span>
      ))}
      {more > 0 && ` ${t('advanceEmployee.moreRequests', { count: more })}`}
      {hint && `. ${hint}`}
    </p>
  );
}

function OpenRequests({ requests }: { requests: readonly OpenAdvanceRequest[] }) {
  const { t } = useTranslation('finance');
  return (
    <>
      <RequestList label={t('advanceEmployee.openRequests')} requests={requests.filter((r) => r.settlementStatus !== null)} />
      <RequestList
        label={t('advanceEmployee.unsettledRequests')}
        requests={requests.filter((r) => r.settlementStatus === null)}
        hint={t('advanceEmployee.unsettledHint')}
      />
    </>
  );
}

function PostedEmployee({ row, onAssign }: Pick<AdvanceEmployeeCellProps, 'row' | 'onAssign'>) {
  const { t } = useTranslation('finance');
  if (row.skip && !row.employeeName) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      {row.employeeName ? (
        <span className="text-foreground">{row.employeeName}</span>
      ) : (
        <span className="font-medium text-warning-text">{t('advanceEmployee.none')}</span>
      )}
      {row.journalEntryId && onAssign && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          aria-label={t('advanceEmployee.assignLabel', { n: row.idx })}
          onClick={() => onAssign(row)}
        >
          <UserRoundPen aria-hidden />
          {row.employeeId ? t('advanceEmployee.change') : t('advanceEmployee.assign')}
        </Button>
      )}
    </div>
  );
}

function EmployeePicker({ row, inDraft, onEdit }: Pick<AdvanceEmployeeCellProps, 'row' | 'inDraft' | 'onEdit'>) {
  const { t } = useTranslation('finance');
  const query = useCashBookEmployees(row.rowDate);
  const options = useMemo(() => employeeOptions(query.data ?? []), [query.data]);
  // Until the list is there, the stored employee still shows by name.
  const known = row.employeeId && row.employeeName && !options.some((o) => o.value === row.employeeId)
    ? [{ value: row.employeeId, label: row.employeeName }, ...options]
    : options;
  const employee = query.data?.find((e) => e.id === row.employeeId);
  const isReturn = row.txnType === 'terima_kasbon';
  const remaining = employee ? Math.max(0, employee.cashBookRemaining + (isReturn ? inDraft : 0)) : 0;
  const suggested = row.employeeId ? null : row.suggestedEmployee;

  return (
    <div className="mt-1 space-y-1 text-xs">
      <ComboboxFilter
        label={t('advanceEmployee.pick', { n: row.idx })}
        value={row.employeeId ?? ''}
        onChange={(v) => onEdit(row.id, { employeeId: v || null })}
        options={known}
        allLabel={t('advanceEmployee.placeholder')}
        searchPlaceholder={t('advanceEmployee.search')}
        loading={query.isLoading}
      />
      {query.isError && <p role="alert" className="text-danger-text">{t('advanceEmployee.loadFailed')}</p>}
      {suggested && (
        <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => onEdit(row.id, { employeeId: suggested.id })}>
          {t('advanceEmployee.useSuggested', { name: suggested.fullName })}
        </Button>
      )}
      {row.paymentRequestId && (
        <p className="flex flex-wrap items-center gap-1 text-muted-foreground">
          {t('advanceEmployee.forRequest')}
          <Link to={`${PR_ENDPOINT}/${row.paymentRequestId}`} className={LINK}>{row.paymentRequestNumber ?? row.paymentRequestId}</Link>
          <button
            type="button"
            aria-label={t('advanceEmployee.dropRequest', { n: row.idx })}
            onClick={() => onEdit(row.id, { paymentRequestId: null })}
            className="inline-flex size-6 items-center justify-center rounded-sm hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3" aria-hidden />
          </button>
        </p>
      )}
      {employee && (
        <p className="text-muted-foreground">
          {t(isReturn && inDraft !== 0 ? 'advanceEmployee.remainingWithDraft' : 'advanceEmployee.remaining', { amount: formatMoney(remaining) })}
        </p>
      )}
      {employee && isReturn && !row.skip && row.amount > remaining && (
        <p className="flex items-start gap-1 font-medium text-danger-text">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          {t('advanceEmployee.exceeded')}
        </p>
      )}
      {employee && <OpenRequests requests={employee.openRequests} />}
    </div>
  );
}

export function AdvanceEmployeeCell({ row, canEdit, inDraft, onEdit, onAssign }: AdvanceEmployeeCellProps) {
  return canEdit ? <EmployeePicker row={row} inDraft={inDraft} onEdit={onEdit} /> : <PostedEmployee row={row} onAssign={onAssign} />;
}
