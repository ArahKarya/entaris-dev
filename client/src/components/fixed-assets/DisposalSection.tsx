/** The disposal of an asset on its detail sheet: how it was disposed of, the proceeds and the journal. */
import { useTranslation } from 'react-i18next';
import { formatDate, formatRupiah } from '@/lib/format';
import { isDisposalKind } from './disposal';
import { JournalLink } from './JournalLink';
import type { FixedAssetRow } from './types';

export function DisposalSection({ asset }: { asset: FixedAssetRow }) {
  const { t } = useTranslation('finance');
  const { t: tTax } = useTranslation('assetTax');
  const journal = asset.disposalJournalEntry;
  const rows = [
    { label: t('fixedAssetDetailSheet.fields.disposalDate'), value: formatDate(asset.disposalDate) },
    { label: t('disposeAssetDialog.kind'), value: isDisposalKind(asset.disposalKind) && t(`disposeAssetDialog.kinds.${asset.disposalKind}`) },
    { label: t('disposeAssetDialog.amount'), value: asset.disposalAmount != null && formatRupiah(asset.disposalAmount) },
    { label: t('disposeAssetDialog.account'), value: asset.proceedsAccount && `${asset.proceedsAccount.accountNumber} · ${asset.proceedsAccount.name}` },
    { label: t('disposeAssetDialog.buyer'), value: asset.buyerParty?.name },
    { label: t('disposeAssetDialog.notes'), value: asset.disposalNotes },
    { label: tTax('disposal.proof'), value: asset.disposalProof },
    {
      label: t('fixedAssetDetailSheet.disposal.journal'),
      value: journal && <JournalLink journal={journal} />,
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
