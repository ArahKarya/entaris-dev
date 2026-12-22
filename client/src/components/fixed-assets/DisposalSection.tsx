/** The disposal of an asset on its detail sheet: how it was disposed of, the proceeds and the journal. */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { BookOpen } from 'lucide-react';
import { formatDate, formatRupiah } from '@/lib/format';
import { can } from '@/lib/permissions';
import { isDisposalKind } from './disposal';
import type { FixedAssetRow } from './types';

export function DisposalSection({ asset }: { asset: FixedAssetRow }) {
  const { t } = useTranslation('finance');
  const journal = asset.disposalJournalEntry;
  const rows = [
    { label: t('fixedAssetDetailSheet.fields.disposalDate'), value: formatDate(asset.disposalDate) },
    { label: t('disposeAssetDialog.kind'), value: isDisposalKind(asset.disposalKind) && t(`disposeAssetDialog.kinds.${asset.disposalKind}`) },
    { label: t('disposeAssetDialog.amount'), value: asset.disposalAmount != null && formatRupiah(asset.disposalAmount) },
    { label: t('disposeAssetDialog.account'), value: asset.proceedsAccount && `${asset.proceedsAccount.accountNumber} · ${asset.proceedsAccount.name}` },
    { label: t('disposeAssetDialog.buyer'), value: asset.buyerParty?.name },
    { label: t('disposeAssetDialog.notes'), value: asset.disposalNotes },
    {
      label: t('fixedAssetDetailSheet.disposal.journal'),
      value: journal && (
        <>
          {can('journal', 'view') ? (
            <Link to={`/gl?q=${encodeURIComponent(journal.entryNumber)}`} className="inline-flex items-center gap-1 text-primary hover:underline">
              <BookOpen className="size-3.5" aria-hidden />
              {journal.entryNumber}
            </Link>
          ) : (
            journal.entryNumber
          )}{' '}
          · {formatDate(journal.date)}
        </>
      ),
    },
  ];
  return (
    <section aria-labelledby="fa-disposal" className="rounded-md border border-border px-3 py-2.5">
      <h3 id="fa-disposal" className="text-sm font-semibold text-foreground">
        {t('fixedAssetDetailSheet.disposal.title')}
      </h3>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-3">
        {rows
          .filter((r) => r.value)
          .map((r) => (
            <div key={r.label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{r.label}</dt>
              <dd className="mt-0.5 break-words text-sm text-foreground">{r.value}</dd>
            </div>
          ))}
      </dl>
      {!journal && <p className="mt-2 text-sm text-muted-foreground">{t('fixedAssetDetailSheet.disposal.noJournal')}</p>}
    </section>
  );
}
