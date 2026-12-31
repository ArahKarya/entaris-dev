/** What the check of an asset import found: the totals per account, balances outside the file, and rows to look at. */
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ImportCheck, ImportTotalRow } from './import-check';

const amount = (value: number) => formatRupiah(value, { symbol: false });
const cell = 'num px-2 py-1.5 text-right';

function TotalsRow({ row, isTyped }: { row: ImportTotalRow; isTyped: boolean }) {
  const isEqual = row.difference === 0;
  return (
    <tr className="border-t border-border">
      <th scope="row" className="px-2 py-1.5 text-left font-normal">{row.accountNumber} {row.name}</th>
      {isTyped ? (
        <td className={cell}>{row.controlTotal === null ? '-' : amount(row.controlTotal)}</td>
      ) : (
        <>
          <td className={cell}>{amount(row.ledger)}</td>
          <td className={cell}>{amount(row.registered + row.disposedWithoutJournal)}</td>
        </>
      )}
      <td className={cell}>{amount(row.inFile)}</td>
      <td className={cn(cell, 'font-medium', isEqual ? 'text-success-text' : 'text-danger-text')}>{row.difference === null ? '-' : amount(row.difference)}</td>
    </tr>
  );
}

export function ImportCheckResult({ check, isTyped }: { check: ImportCheck; /** Compared with typed control totals instead of the ledger. */ isTyped: boolean }) {
  const { t } = useTranslation('assetTax');
  const heads = isTyped ? (['control'] as const) : (['ledger', 'registered'] as const);
  const Icon = check.ready ? CheckCircle2 : AlertCircle;
  return (
    <section aria-label={t('import.result')} className="space-y-3 text-xs">
      <p role="status" className={cn('flex items-start gap-1.5 text-sm', check.ready ? 'text-success-text' : 'text-danger-text')}>
        <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
        {check.ready ? t(check.accounts.length > 0 ? 'import.equal' : 'import.ready') : t('import.differs')}
      </p>
      {check.accounts.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full">
            <caption className="px-2 py-1.5 text-left text-muted-foreground">
              {t(isTyped ? 'import.captionTyped' : 'import.caption', { day: check.openingDay ? formatDate(check.openingDay) : '' })}
            </caption>
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th scope="col" className="px-2 py-1.5 text-left font-medium">{t('import.columns.account')}</th>
                {[...heads, 'inFile' as const, 'difference' as const].map((key) => (
                  <th key={key} scope="col" className="px-2 py-1.5 text-right font-medium">{t(`import.columns.${key}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {check.accounts.map((row) => <TotalsRow key={row.accountId} row={row} isTyped={isTyped} />)}
            </tbody>
          </table>
        </div>
      )}
      {check.notInFile.length > 0 && (
        <div className="text-muted-foreground">
          <p>{t('import.notInFile')}</p>
          <ul className="list-inside list-disc">
            {check.notInFile.map((r) => (
              <li key={r.accountId}>{r.accountNumber} {r.name}: {formatRupiah(r.ledger - r.registered - r.disposedWithoutJournal)}</li>
            ))}
          </ul>
        </div>
      )}
      {!check.ready && check.openDisposals.length > 0 && (
        <div className="space-y-1 rounded-md bg-warning-subtle px-3 py-2.5 text-warning-text">
          <p>{t('import.openDisposals.title')}</p>
          <ul className="max-h-40 list-inside list-disc overflow-auto">
            {check.openDisposals.map((a) => (
              <li key={a.assetId}>
                {t('import.openDisposals.row', { number: a.assetNumber, name: a.name, day: a.disposedOn ? formatDate(a.disposedOn) : '-', cost: formatRupiah(a.cost), accumulated: formatRupiah(a.accumulated) })}
              </li>
            ))}
          </ul>
          <p>{t('import.openDisposals.hint')}</p>
        </div>
      )}
      {check.warnings.length > 0 && (
        <ul className="space-y-1 rounded-md bg-warning-subtle px-3 py-2.5 text-warning-text">
          {check.warnings.map((w) => <li key={w.row}>{w.message}</li>)}
        </ul>
      )}
      {check.derivedMonths.length > 0 && (
        <details>
          <summary className="cursor-pointer">{t('import.derivedMonths', { count: check.derivedMonths.length })}</summary>
          <ul className="mt-1 max-h-40 list-inside list-disc overflow-auto text-muted-foreground">
            {check.derivedMonths.map((d) => <li key={d.row}>{t('import.derivedMonth', { name: d.name, count: d.remainingMonths })}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}
