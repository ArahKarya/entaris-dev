/**
 * Detail sheet for one fixed asset: master data, GL accounts, value figures
 * and the depreciation schedule. Each unposted period can be posted on its own,
 * and the latest posted period can be un-posted (the page owns the confirmation
 * dialogs and the mutations). Write actions are passed in only when the user has
 * the `fixed_assets` edit permission; un-posting and cancelling a disposal also need
 * `doc.cancel`, catching up months never charged needs `journal.control`. An old asset (LEGACY) is confirmed
 * first (`journal.control`) instead of disposed of; a registration without a posted month can be cancelled
 * (`doc.cancel`).
 */
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BadgeCheck, History, Pencil, Play, Trash2, Undo2 } from 'lucide-react';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { LoadError, StatusBadge } from '@/components/shared';
import { needsConfirmation, sourceLabel } from './acquisition';
import { DisposalSection } from './DisposalSection';
import type { DepreciationMonth } from './disposal';
import { accountText, depreciationEntryState, type DepreciationEntryState } from './fixed-asset-utils';
import { JournalLink } from './JournalLink';
import { useArrearsMonths } from './useArrearsMonths';
import { ACTIVE_STATUS, type DepreciationEntryRow, type DepreciationPostTarget, type FixedAssetRow } from './types';

interface FixedAssetDetailSheetProps {
  /** Asset id from the URL (?asset=…); null closes the sheet. */
  assetId: string | null;
  /** List row for an instant header while the detail loads. */
  fallback?: FixedAssetRow | null;
  onClose: () => void;
  /** Present only with edit permission. */
  onEdit?: (asset: FixedAssetRow) => void;
  onDispose?: (asset: FixedAssetRow) => void;
  onPostEntry?: (target: DepreciationPostTarget) => void;
  postingEntryId?: string | null;
  /** Present only with edit permission and doc.cancel; offered on the latest posted period. */
  onCancelEntry?: (target: DepreciationPostTarget) => void;
  cancellingEntryId?: string | null;
  /** Present only with edit permission and journal.control. */
  onArrears?: (asset: FixedAssetRow, months: DepreciationMonth[]) => void;
  /** Present only with edit permission and doc.cancel; offered when the disposal has a journal. */
  onCancelDisposal?: (asset: FixedAssetRow) => void;
  /** Present only with edit permission and journal.control; offered on an old asset. */
  onConfirmLegacy?: (asset: FixedAssetRow) => void;
  /** Present only with edit permission and doc.cancel; offered while no month is posted. */
  onCancelRegistration?: (asset: FixedAssetRow) => void;
}

const num = (v: unknown) => toNumber(v as string | number | null) ?? 0;
const account = (a?: { accountNumber: string; name: string } | null) => (a ? `${a.accountNumber} · ${a.name}` : '—');

const SCHEDULE_STATE = {
  posted: { label: 'posted', tone: 'success' },
  overdue: { label: 'overdue', tone: 'danger' },
  due: { label: 'pending', tone: 'warning' },
  future: { label: 'future', tone: 'neutral' },
} as const satisfies Record<DepreciationEntryState, { label: string; tone: string }>;

function Detail({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'col-span-2 min-w-0' : 'min-w-0'}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-foreground">{children}</dd>
    </div>
  );
}

function Figure({ label, value, emphasis, className }: { label: string; value: number; emphasis?: boolean; className?: string }) {
  return (
    <div className={cn('min-w-0 rounded-md border border-border px-3 py-2', className)}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={emphasis ? 'num mt-0.5 font-semibold text-foreground' : 'num mt-0.5 text-foreground'}>
        {formatRupiah(value)}
      </dd>
    </div>
  );
}

export function FixedAssetDetailSheet({
  assetId,
  fallback,
  onClose,
  onEdit,
  onDispose,
  onPostEntry,
  postingEntryId,
  onCancelEntry,
  cancellingEntryId,
  onArrears,
  onCancelDisposal,
  onConfirmLegacy,
  onCancelRegistration,
}: FixedAssetDetailSheetProps) {
  const { t } = useTranslation('finance');
  const { t: tTax } = useTranslation('assetTax');
  const { t: tVat } = useTranslation('vat');
  const detailQuery = useQuery({
    queryKey: ['fixed-asset', assetId],
    queryFn: async () => (await api.get<FixedAssetRow>(`/fixed-assets/${assetId}`)).data,
    enabled: !!assetId,
  });

  const asset = detailQuery.data ?? (fallback && fallback.id === assetId ? fallback : null);
  const entries = detailQuery.data?.depreciationEntries ?? [];
  const postedCount = entries.filter((e) => e.isPosted).length;
  const isActive = asset?.status === ACTIVE_STATUS;
  const today = todayLocal();
  // Entries come in period order; the server un-posts only the latest posted period.
  const lastPostedId = entries.findLast((e) => e.isPosted)?.id ?? null;
  const busy = !!postingEntryId || !!cancellingEntryId;
  const arrears = useArrearsMonths(detailQuery.data?.depreciationEntries, isActive && !!onArrears);
  const canCancelDisposal = !!onCancelDisposal && !!asset?.disposalJournalEntry && asset.disposalJournalEntry.status !== 'Cancelled';

  const isUnconfirmed = !!asset && needsConfirmation(asset);
  const canCancelRegistration = !!onCancelRegistration && isActive && !!detailQuery.data && postedCount === 0;

  const methodText = (method: string) => {
    if (method === 'none') return t('fixedAssetDetailSheet.noDepreciation');
    return method === 'straight_line' ? t('fixedAssetDetailSheet.straightLine') : method;
  };

  const toTarget = (a: FixedAssetRow, e: DepreciationEntryRow): DepreciationPostTarget => ({
    assetId: a.id,
    assetName: a.name,
    assetNumber: a.assetNumber,
    entryId: e.id,
    periodDate: e.periodDate,
    amount: num(e.amount),
    depAccount: accountText(a.depreciationAccount),
    accumAccount: accountText(a.accumulatedDepAccount),
  });

  return (
    <Sheet open={assetId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="md">
        {!asset ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('fixedAssetDetailSheet.title')}</SheetTitle>
              <SheetDescription>{detailQuery.isError ? t('fixedAssetDetailSheet.loadError') : t('fixedAssetDetailSheet.loading')}</SheetDescription>
            </SheetHeader>
            <SheetBody>
              {detailQuery.isError ? (
                <LoadError error={detailQuery.error} onRetry={() => detailQuery.refetch()} compact />
              ) : (
                <div className="space-y-3">
                  <Skeleton className="h-5 w-1/2" />
                  <Skeleton className="h-24 w-full" />
                </div>
              )}
            </SheetBody>
          </>
        ) : (
          <>
            <SheetHeader>
              <div className="flex flex-wrap items-center gap-2">
                <SheetTitle className="num font-mono">{asset.assetNumber}</SheetTitle>
                <StatusBadge status={asset.status} docType="fixed_asset" />
              </div>
              <SheetDescription>{asset.name}</SheetDescription>
            </SheetHeader>

            <SheetBody className="space-y-6">
              {isUnconfirmed && (
                <div className="space-y-2 rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
                  <p>{t('fixedAssetDetailSheet.legacy.summary')}</p>
                  {onConfirmLegacy ? (
                    <Button variant="outline" size="sm" onClick={() => onConfirmLegacy(asset)}>
                      <BadgeCheck aria-hidden />
                      {t('fixedAssetDetailSheet.legacy.action')}
                    </Button>
                  ) : (
                    <p>{t('fixedAssetDetailSheet.legacy.needsRight')}</p>
                  )}
                </div>
              )}
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                <Detail label={t('fixedAssetDetailSheet.fields.category')}>{asset.category}</Detail>
                <Detail label={t('fixedAssetDetailSheet.fields.acquisitionDate')}>{formatDate(asset.acquisitionDate)}</Detail>
                <Detail label={t('fixedAssetDetailSheet.fields.usefulLife')}>{asset.depreciationMethod === 'none' ? '—' : t('fixedAssetDetailSheet.months', { count: asset.usefulLifeMonths })}</Detail>
                <Detail label={t('fixedAssetDetailSheet.fields.salvageValue')}>{formatRupiah(asset.salvageValue)}</Detail>
                <Detail label={t('fixedAssetDetailSheet.fields.method')}>
                  {methodText(asset.depreciationMethod)}
                </Detail>
                {asset.depreciationMethod !== 'none' && (
                  <Detail label={tTax('start.label')}>{tTax(asset.depreciationStart === 'PURCHASE_MONTH' ? 'start.PURCHASE_MONTH' : 'start.NEXT_MONTH')}</Detail>
                )}
                {asset.isLandOrBuilding != null && (
                  <Detail label={tTax('landOrBuilding.label')}>{tTax(asset.isLandOrBuilding ? 'landOrBuilding.answers.YES' : 'landOrBuilding.answers.NO')}</Detail>
                )}
                <Detail label={t('fixedAssetDetailSheet.fields.createdBy')}>{asset.user?.fullName ?? '—'}</Detail>
                <Detail label={t('assetAcquisition.source')}>{sourceLabel(t, asset.acquisitionSource)}</Detail>
                {asset.acquisitionPurchaseInvoice && (
                  <Detail label={t('assetAcquisition.purchaseInvoice')}><span className="font-mono">{asset.acquisitionPurchaseInvoice.invoiceNumber}</span></Detail>
                )}
                {asset.acquisitionJournalEntry && (
                  <Detail label={t('fixedAssetDetailSheet.fields.acquisitionJournal')}><JournalLink journal={asset.acquisitionJournalEntry} /></Detail>
                )}
                {asset.openingAsOf && (
                  <Detail label={t('assetAcquisition.openingAccumulated')}>
                    {t('fixedAssetDetailSheet.openingFrom', { amount: formatRupiah(asset.openingAccumulated), date: formatDate(asset.openingAsOf) })}
                  </Detail>
                )}
                {num(asset.vatAmount ?? 0) > 0 && (
                  <>
                    <Detail label={tTax('vat.detail.price')}>{formatRupiah(asset.purchasePrice ?? 0)}</Detail>
                    <Detail label={tTax('vat.detail.vat')}>{formatRupiah(asset.vatAmount ?? 0)}</Detail>
                    <Detail label={tTax('vat.detail.credited')}>{formatRupiah(asset.vatCredited ?? 0)}</Detail>
                    {asset.vatTreatment && (
                      <Detail label={tTax('vat.detail.treatment')}>
                        {tVat(`purchase.${asset.vatTreatment}`, { pct: formatNumber(num(asset.vatSharePct ?? 0), { maxDecimals: 2 }) })}
                      </Detail>
                    )}
                  </>
                )}
                {asset.gaAsset && (
                  <Detail label={t('fixedAssetDetailSheet.fields.eamAsset')}>
                    <span className="font-mono">{asset.gaAsset.code}</span> · {asset.gaAsset.name}
                  </Detail>
                )}
                <Detail wide label={t('fixedAssetDetailSheet.fields.assetAccount')}>{account(asset.assetAccount)}</Detail>
                <Detail wide label={t('fixedAssetDetailSheet.fields.depreciationAccount')}>{account(asset.depreciationAccount)}</Detail>
                <Detail wide label={t('fixedAssetDetailSheet.fields.accumulatedAccount')}>{account(asset.accumulatedDepAccount)}</Detail>
                {asset.description && (
                  <Detail wide label={t('fixedAssetDetailSheet.fields.description')}>
                    {asset.description}
                  </Detail>
                )}
              </dl>

              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <Figure label={t('fixedAssetDetailSheet.figures.cost')} value={num(asset.acquisitionCost)} />
                <Figure label={t('fixedAssetDetailSheet.figures.accumulated')} value={num(asset.accumulatedDepreciation)} />
                <Figure label={t('fixedAssetDetailSheet.figures.bookValue')} value={num(asset.bookValue)} emphasis className="col-span-2 sm:col-span-1" />
              </dl>

              {detailQuery.data?.disposalDate && <DisposalSection asset={detailQuery.data} />}

              <section aria-labelledby="fa-schedule">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 id="fa-schedule" className="text-sm font-semibold text-foreground">
                    {t('fixedAssetDetailSheet.schedule.title')}
                  </h3>
                  {detailQuery.data && (
                    <p className="text-xs text-muted-foreground">
                      {t('fixedAssetDetailSheet.schedule.progress', { posted: formatNumber(postedCount), total: formatNumber(entries.length) })}
                    </p>
                  )}
                </div>
                {onArrears && arrears.months.length > 0 && (
                  <div className="mt-2 space-y-2 rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
                    <p>{t('fixedAssetDetailSheet.arrears.summary', { count: arrears.months.length })}</p>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => onArrears(asset, arrears.months)}>
                      <History aria-hidden />
                      {t('fixedAssetDetailSheet.arrears.action')}
                    </Button>
                  </div>
                )}
                {arrears.failed && <p className="mt-2 text-sm text-muted-foreground">{t('fixedAssetDetailSheet.arrears.failed')}</p>}
                {!detailQuery.data && detailQuery.isError ? (
                  <LoadError error={detailQuery.error} onRetry={() => detailQuery.refetch()} compact />
                ) : !detailQuery.data ? (
                  <Skeleton className="mt-2 h-32 w-full" />
                ) : entries.length === 0 ? (
                  <p className="mt-2 text-sm text-muted-foreground">{t('fixedAssetDetailSheet.schedule.empty')}</p>
                ) : (
                  <div
                    role="region"
                    aria-label={t('fixedAssetDetailSheet.schedule.region')}
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                    tabIndex={0}
                    className="mt-2 max-h-96 overflow-y-auto rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <table className="w-full text-sm">
                      <caption className="sr-only">{t('fixedAssetDetailSheet.schedule.caption', { number: asset.assetNumber })}</caption>
                      <thead className="sticky top-0 bg-muted text-xs uppercase tracking-wide text-muted-foreground">
                        <tr>
                          <th scope="col" className="px-2 sm:px-3 py-2 text-left font-medium">{t('fixedAssetDetailSheet.schedule.period')}</th>
                          <th scope="col" className="whitespace-nowrap px-2 sm:px-3 py-2 text-right font-medium">
                            {t('fixedAssetDetailSheet.schedule.amount')} <span className="normal-case">(Rp)</span>
                          </th>
                          <th scope="col" className="px-2 sm:px-3 py-2 text-left font-medium">{t('fixedAssetDetailSheet.schedule.status')}</th>
                          <th scope="col" className="px-2 sm:px-3 py-2 text-right font-medium sm:w-24">
                            <span className="sr-only">{t('fixedAssetDetailSheet.schedule.actions')}</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map((e) => {
                          // Nothing is overdue on an asset that is no longer depreciated.
                          const state = isActive || e.isPosted ? depreciationEntryState(e, today) : 'due';
                          return (
                          <tr key={e.id} className="border-t border-border">
                            <td className="num whitespace-nowrap px-2 sm:px-3 py-1.5 text-muted-foreground">
                              {formatDate(e.periodDate)}
                            </td>
                            <td className="num px-2 sm:px-3 py-1.5 text-right text-foreground">
                              {formatRupiah(e.amount, { symbol: false })}
                            </td>
                            <td className="px-2 sm:px-3 py-1.5">
                              <StatusBadge
                                status={e.isPosted ? 'Posted' : 'Pending'}
                                label={t(`fixedAssetDetailSheet.schedule.${SCHEDULE_STATE[state].label}`)}
                                tone={SCHEDULE_STATE[state].tone}
                              />
                            </td>
                            <td className="px-2 sm:px-3 py-1 text-right">
                              {(state === 'due' || state === 'overdue') && isActive && onPostEntry && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  loading={postingEntryId === e.id}
                                  disabled={busy}
                                  onClick={() => onPostEntry(toTarget(asset, e))}
                                  aria-label={t('fixedAssetDetailSheet.schedule.postLabel', { date: formatDate(e.periodDate) })}
                                >
                                  <Play aria-hidden />
                                  <span className="hidden sm:inline">{t('fixedAssetDetailSheet.schedule.post')}</span>
                                </Button>
                              )}
                              {e.id === lastPostedId && isActive && onCancelEntry && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-danger-text"
                                  loading={cancellingEntryId === e.id}
                                  disabled={busy}
                                  onClick={() => onCancelEntry(toTarget(asset, e))}
                                  aria-label={t('fixedAssetDetailSheet.schedule.cancelPostingLabel', { date: formatDate(e.periodDate) })}
                                >
                                  <Undo2 aria-hidden />
                                  <span className="hidden sm:inline">{t('fixedAssetDetailSheet.schedule.cancelPosting')}</span>
                                </Button>
                              )}
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </SheetBody>

            {isActive && (onEdit || onDispose || canCancelRegistration) && (
              <SheetFooter>
                {canCancelRegistration && (
                  <Button variant="outline" className="text-danger-text" onClick={() => onCancelRegistration(asset)}>
                    <Undo2 aria-hidden />
                    {t('fixedAssetDetailSheet.cancelRegistration')}
                  </Button>
                )}
                {onDispose && !isUnconfirmed && (
                  <Button variant="outline" className="text-danger-text" onClick={() => onDispose(asset)}>
                    <Trash2 aria-hidden />
                    {t('fixedAssetDetailSheet.dispose')}
                  </Button>
                )}
                {onEdit && (
                  <Button variant="outline" onClick={() => onEdit(asset)}>
                    <Pencil aria-hidden />
                    {t('fixedAssetDetailSheet.edit')}
                  </Button>
                )}
              </SheetFooter>
            )}
            {canCancelDisposal && (
              <SheetFooter>
                <Button variant="outline" className="text-danger-text" onClick={() => onCancelDisposal(asset)}>
                  <Undo2 aria-hidden />
                  {t('fixedAssetDetailSheet.cancelDisposal')}
                </Button>
              </SheetFooter>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
