/**
 * Import fixed assets from CSV (E8-R4). One acquisition source holds for the whole file; the opening figures
 * and the decision about closed months are columns of each row. Two steps: the server checks the file without
 * storing anything, and only a file whose totals equal the balance sheet can be imported. Any change asks for a
 * new check. The server registers all rows or none, naming the row it refuses.
 */
import { useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Download, FileText, SearchCheck, Upload } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, formatRupiah, parseDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  answerPayload, EMPTY_SOURCE, OPENING_MAY_DUPLICATE, REGISTRATION_SOURCES, sourceErrors, sourcePayload, type SourceErrors, type SourceValue,
} from './acquisition';
import { AcquisitionSourceFields } from './AcquisitionSourceFields';
import { invalidateAssetPostings } from './disposal';
import {
  checkImportSource,
  downloadCsv,
  importTemplateCsv,
  parseFixedAssetImport,
  toImportPayload,
  type ParsedImportRow,
} from './fixed-asset-utils';
import { controlAccounts, controlPayload, type ControlTotals, type ImportCheck } from './import-check';
import { ImportCheckResult } from './ImportCheckResult';
import { ImportControlTotals } from './ImportControlTotals';
import { ErrorNote, ServerQuestionBox } from './ServerQuestionBox';
import { useRoleAccounts } from './useRoleAccounts';
import { useServerQuestion } from './useServerQuestion';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface FixedAssetImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** MAX_IMPORT_ROWS of the server. */
const MAX_ROWS = 2000;
const NO_TOTALS: ControlTotals = {};

export function FixedAssetImportDialog({ open, onOpenChange }: FixedAssetImportDialogProps) {
  const { t } = useTranslation('finance');
  const { t: tTax } = useTranslation('assetTax');
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [parsed, setParsed] = useState<ParsedImportRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<SourceValue>(EMPTY_SOURCE);
  const [sourceIssues, setSourceIssues] = useState<SourceErrors>({});
  const [totals, setTotals] = useState<ControlTotals>(NO_TOTALS);
  const [checked, setChecked] = useState<{ about: string; result: ImportCheck } | null>(null);
  const roles = useRoleAccounts(open);

  const rows = useMemo(() => parsed && checkImportSource(parsed, source.source), [parsed, source.source]);
  // Opening balances the ledger does not hold yet have only the accountant's balance sheet to be compared with.
  const isTyped = source.source === 'OPENING' && source.openingJournal === 'POST';
  const accounts = useMemo(() => controlAccounts(rows ?? [], roles.accounts), [rows, roles.accounts]);
  const body = { ...sourcePayload(source), ...(isTyped ? controlPayload(accounts, totals) : {}), ...toImportPayload(rows ?? []) };
  // Closed months are decided per row, in the file.
  const question = useServerQuestion(JSON.stringify(body), [OPENING_MAY_DUPLICATE]);
  const request = { ...body, ...answerPayload(question.codes, question.answer) };
  const about = JSON.stringify(request);
  const check = checked?.about === about ? checked.result : null;

  // Reset on every open (adjust state during render, no effect needed).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setParsed(null);
      setError(null);
      setSource(EMPTY_SOURCE);
      setSourceIssues({});
      setTotals(NO_TOTALS);
      setChecked(null);
      question.reset();
    }
  }

  const { key: idempotencyKey } = useIdempotencyKey(open);
  const importMut = useMutation({
    mutationFn: async () =>
      (await api.post<{ count: number; scheduleEntries: number }>(
        '/fixed-assets/import', request, { idempotencyKey },
      )).data,
    onSuccess: (d) => {
      toast.success(t('fixedAssetImportDialog.imported', { count: d.count, schedules: d.scheduleEntries }));
      invalidateAssetPostings(qc);
      onOpenChange(false);
    },
    onError: (err) => question.onError(err, t('fixedAssetImportDialog.importFailed')),
  });

  const checkMut = useMutation({
    mutationFn: async () => ({ about, result: (await api.post<ImportCheck>('/fixed-assets/import/check', request)).data }),
    onSuccess: setChecked,
    onError: (err) => question.onError(err, tTax('import.checkFailed')),
  });
  const isBusy = importMut.isPending || checkMut.isPending;

  const onFile = async (file: File) => {
    setError(null);
    setParsed(null);
    try {
      const result = parseFixedAssetImport(await file.text(), roles.accounts);
      if (result.ok) setParsed(result.rows);
      else setError(result.error);
    } catch (err) {
      setError(t('fixedAssetImportDialog.readFailed', { reason: err instanceof Error ? err.message : String(err) }));
    }
  };

  const runCheck = () => {
    const issues = sourceErrors(t, source);
    setSourceIssues(issues);
    question.clearError();
    if (Object.keys(issues).length === 0) checkMut.mutate();
  };

  const submit = () => {
    question.clearError();
    importMut.mutate();
  };

  const assetAccounts = new Set(rows?.map((r) => r.assetAccountId));
  const errorRows = rows?.filter((r) => r.error) ?? [];
  const canCheck = !!rows && rows.length > 0 && rows.length <= MAX_ROWS && errorRows.length === 0;

  return (
    <Dialog open={open} onOpenChange={(next) => !isBusy && onOpenChange(next)}>
      <DialogContent size="lg" hideClose={isBusy}>
        <DialogHeader>
          <DialogTitle>{t('fixedAssetImportDialog.title')}</DialogTitle>
          <DialogDescription>{t('fixedAssetImportDialog.description')}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <fieldset disabled={isBusy} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
            <AcquisitionSourceFields
              sources={REGISTRATION_SOURCES}
              value={source}
              onChange={(next) => {
                setSource(next);
                setSourceIssues({});
              }}
              errors={sourceIssues}
              assetAccountId={assetAccounts.size === 1 ? [...assetAccounts][0] : undefined}
            />
          </fieldset>
          {!rows && (
            <>
              <div className="rounded-md border border-border bg-muted/50 p-3 text-xs text-muted-foreground">
                <p className="flex items-center gap-1.5 font-medium text-foreground">
                  <FileText className="size-4" aria-hidden /> {t('fixedAssetImportDialog.format.title')}
                </p>
                <p className="mt-1.5">{t('fixedAssetImportDialog.format.required')}</p>
                <ul className="mt-1 list-inside list-disc space-y-0.5">
                  <li>
                    <code className="font-mono">name</code>, <code className="font-mono">category</code>,{' '}
                    <code className="font-mono">acquisition_date</code> (YYYY-MM-DD)
                  </li>
                  <li>
                    <code className="font-mono">acquisition_cost</code>, <code className="font-mono">useful_life_months</code>
                  </li>
                  <li>
                    <code className="font-mono">asset_account_id</code>, <code className="font-mono">depreciation_account_id</code>,{' '}
                    <code className="font-mono">accumulated_dep_account_id</code> {t('fixedAssetImportDialog.format.accountUuid')}
                  </li>
                </ul>
                <p className="mt-1">
                  <Trans
                    t={t}
                    i18nKey="fixedAssetImportDialog.format.optional"
                    components={{ code: <code className="font-mono" /> }}
                  />
                </p>
                <p className="mt-1">
                  <Trans t={t} i18nKey="fixedAssetImportDialog.format.opening" components={{ code: <code className="font-mono" /> }} />
                </p>
                <Button
                  variant="link"
                  size="sm"
                  className="mt-2 text-xs"
                  onClick={() => downloadCsv(importTemplateCsv(roles.accounts), 'fixed-assets-import-template.csv')}
                >
                  <Download aria-hidden /> {t('fixedAssetImportDialog.format.download')}
                </Button>
              </div>

              <label
                className={cn(
                  'flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed border-border p-8 text-center',
                  'transition-colors hover:bg-accent focus-within:ring-2 focus-within:ring-ring',
                )}
              >
                <Upload className="size-6 text-muted-foreground" aria-hidden />
                <span className="text-sm font-medium text-foreground">{t('fixedAssetImportDialog.choose')}</span>
                <span className="text-xs text-muted-foreground">{t('fixedAssetImportDialog.maxRows', { count: MAX_ROWS })}</span>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".csv,text/csv"
                  className="sr-only"
                  disabled={roles.isLoading || roles.isError}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void onFile(f);
                    if (fileRef.current) fileRef.current.value = '';
                  }}
                />
              </label>
            </>
          )}

          {(error || roles.isError) && <ErrorNote>{error ?? t('assetAcquisition.errors.accountsFailed')}</ErrorNote>}

          {rows && rows.length > 0 && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                <p className="text-sm text-foreground">
                  <span className="font-medium">{t('fixedAssetImportDialog.rowsRead', { count: rows.length })}</span>
                  {errorRows.length > 0 && (
                    <span className="ml-2 text-danger-text">{t('fixedAssetImportDialog.errorCount', { count: errorRows.length })}</span>
                  )}
                  {rows.length > MAX_ROWS && (
                    <span className="ml-2 text-danger-text">{t('fixedAssetImportDialog.overLimit', { count: MAX_ROWS })}</span>
                  )}
                </p>
                <Button variant="link" size="sm" disabled={isBusy} onClick={() => { setParsed(null); setError(null); }}>
                  {t('fixedAssetImportDialog.chooseAnother')}
                </Button>
              </div>

              <div
                role="region"
                aria-label={t('fixedAssetImportDialog.preview')}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                tabIndex={0}
                className="max-h-72 overflow-auto rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring"
              >
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-muted text-left uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.no')}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.name')}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.category')}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.date')}</th>
                      <th scope="col" className="px-2 py-1.5 text-right font-medium">{t('fixedAssetImportDialog.columns.cost')}</th>
                      <th scope="col" className="px-2 py-1.5 text-right font-medium">{t('fixedAssetImportDialog.columns.life')}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.assetAccount')}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">{t('fixedAssetImportDialog.columns.status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={i} className={cn('border-t border-border', r.error && 'bg-danger-subtle/40')}>
                        <td className="num px-2 py-1.5 text-muted-foreground">{i + 1}</td>
                        <td className="px-2 py-1.5">{r.name}</td>
                        <td className="px-2 py-1.5">{r.category}</td>
                        <td className="num px-2 py-1.5">{parseDate(r.acquisitionDate) ? formatDate(r.acquisitionDate) : r.acquisitionDate}</td>
                        <td className="num px-2 py-1.5 text-right">{formatRupiah(r.acquisitionCost, { symbol: false })}</td>
                        <td className="num px-2 py-1.5 text-right">{r.depreciationMethod === 'none' ? '—' : t('fixedAssetImportDialog.monthsShort', { count: r.usefulLifeMonths })}</td>
                        <td className="max-w-32 truncate px-2 py-1.5" title={r.assetAccountLabel}>
                          {r.assetAccountLabel}
                        </td>
                        <td className="px-2 py-1.5">
                          {r.error ? (
                            <span className="inline-flex items-start gap-1 text-danger-text">
                              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {r.error}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-success-text">
                              <CheckCircle2 className="size-3.5" aria-hidden /> {t('fixedAssetImportDialog.ok')}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {errorRows.length > 0 && (
                <div className="space-y-0.5 rounded-md bg-warning-subtle px-3 py-2.5 text-xs text-warning-text">
                  <p className="flex items-center gap-1 font-medium">
                    <AlertCircle className="size-3.5" aria-hidden /> {t('fixedAssetImportDialog.errorRows')}
                  </p>
                  {errorRows.slice(0, 5).map((r, i) => (
                    <p key={i} className="font-mono">{r.error}</p>
                  ))}
                </div>
              )}
            </>
          )}
          {canCheck && isTyped && (
            <fieldset disabled={isBusy} className="min-w-0">
              <ImportControlTotals accounts={accounts} totals={totals} onChange={setTotals} />
            </fieldset>
          )}
          <ServerQuestionBox question={question} />
          {check && <ImportCheckResult check={check} isTyped={isTyped} />}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={isBusy}>
              {t('fixedAssetImportDialog.cancel')}
            </Button>
          </DialogClose>
          {canCheck && (
            <Button variant={check?.ready ? 'outline' : 'default'} onClick={runCheck} loading={checkMut.isPending} disabled={importMut.isPending || !question.answered}>
              <SearchCheck aria-hidden />
              {tTax('import.check')}
            </Button>
          )}
          {canCheck && (
            <Button onClick={submit} loading={importMut.isPending} disabled={!check?.ready || checkMut.isPending}>
              <Upload aria-hidden />
              {t('fixedAssetImportDialog.submit', { count: rows.length })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
