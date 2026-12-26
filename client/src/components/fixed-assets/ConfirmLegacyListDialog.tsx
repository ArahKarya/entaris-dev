/**
 * Confirms many old assets from one CSV file (E8-R4): download the list, fill in the source and the opening
 * figures, upload it. All rows are confirmed or none; the server names the asset it refuses. Needs journal.control.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { ScrollBody } from '@/components/ui/scroll-box';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Field, fetchAllPages } from '@/components/shared';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { LEGACY_SOURCE, sourceLabel } from './acquisition';
import { invalidateAssetPostings } from './disposal';
import { apiError } from './errors';
import { downloadCsv } from './fixed-asset-utils';
import {
  findJournalIds, legacyConfirmationBody, legacyWorkListCsv, parseLegacyConfirmation, withUnknownJournals, type LegacyConfirmationRow,
} from './legacy-confirmation';
import { ErrorNote } from './ServerQuestionBox';
import { ACTIVE_STATUS, FIXED_ASSET_ENDPOINT, type FixedAssetRow } from './types';

/** Same limit as the server's ConfirmLegacyListSchema. */
const MAX_ROWS = 500;

export function ConfirmLegacyListDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [file, setFile] = useState<{ rows: LegacyConfirmationRow[]; skipped: number } | null>(null);
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState('');
  const assetsQuery = useQuery({
    queryKey: ['fixed-assets', 'legacy-list'],
    queryFn: () => fetchAllPages<FixedAssetRow>(FIXED_ASSET_ENDPOINT, { status: ACTIVE_STATUS, acquisitionSource: LEGACY_SOURCE, sort: 'assetNumber' }),
    staleTime: 0,
  });
  const assets = assetsQuery.data?.rows ?? [];

  const { key: idempotencyKey, renew } = useIdempotencyKey();
  const confirm = useMutation({
    mutationFn: async (rows: LegacyConfirmationRow[]) => {
      const journalIds = await findJournalIds(rows.filter((r) => r.source === 'LINK_JOURNAL').map((r) => r.journalNumber));
      const checked = withUnknownJournals(rows, journalIds);
      if (checked.some((r) => r.error)) return { checked, count: 0 };
      const { data } = await api.post<{ count: number }>(`${FIXED_ASSET_ENDPOINT}/confirm-legacy`, legacyConfirmationBody(rows, journalIds), { idempotencyKey });
      return { checked: null, count: data.count };
    },
    onSuccess: ({ checked, count }) => {
      if (checked) {
        setFile((f) => f && { ...f, rows: checked });
        return;
      }
      toast.success(t('confirmLegacyListDialog.confirmed', { count }));
      invalidateAssetPostings(qc);
      onClose();
    },
    onError: (err) => setError(apiError(err, t('confirmLegacyDialog.failed'))),
  });

  const onFile = async (chosen: File) => {
    setError('');
    setFile(null);
    setFileName(chosen.name);
    renew();
    try {
      const result = parseLegacyConfirmation(await chosen.text(), assets);
      if (!result.ok) setError(result.error);
      else if (result.rows.length === 0) setError(t('confirmLegacyListDialog.nothingFilled'));
      else if (result.rows.length > MAX_ROWS) setError(t('confirmLegacyListDialog.tooMany', { count: MAX_ROWS }));
      else setFile(result);
    } catch (err) {
      setError(t('fixedAssetImportDialog.readFailed', { reason: err instanceof Error ? err.message : String(err) }));
    }
  };

  const hasErrors = !!file?.rows.some((r) => r.error);

  return (
    <Dialog open onOpenChange={(open) => !open && !confirm.isPending && onClose()}>
      <DialogContent size="lg" hideClose={confirm.isPending}>
        <DialogHeader>
          <DialogTitle>{t('confirmLegacyListDialog.title')}</DialogTitle>
          <DialogDescription>{t('confirmLegacyListDialog.description')}</DialogDescription>
        </DialogHeader>

        {assetsQuery.isPending ? (
          <Skeleton className="h-24 w-full" />
        ) : assetsQuery.isError ? (
          <ErrorNote>{t('confirmLegacyListDialog.loadFailed')}</ErrorNote>
        ) : (
          <>
            <div className="space-y-2 rounded-md border border-border bg-muted/50 p-3 text-sm text-muted-foreground">
              <p>{t('confirmLegacyListDialog.help')}</p>
              <ul className="list-inside list-disc space-y-0.5">
                <li>{t('confirmLegacyListDialog.helpOpening')}</li>
                <li>{t('confirmLegacyListDialog.helpLink')}</li>
              </ul>
              {assetsQuery.data.truncated && <p className="text-warning-text">{t('confirmLegacyListDialog.truncated', { count: assets.length })}</p>}
              <Button variant="outline" size="sm" disabled={assets.length === 0} onClick={() => downloadCsv(legacyWorkListCsv(assets), 'aset-lama.csv')}>
                <Download aria-hidden />
                {t('confirmLegacyListDialog.download', { count: assets.length })}
              </Button>
            </div>
            <Field label={t('confirmLegacyListDialog.file')} hint={fileName || undefined}>
              <Input
                type="file"
                accept=".csv,text/csv"
                disabled={confirm.isPending}
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  if (chosen) void onFile(chosen);
                  // Else the corrected file, chosen again under the same name, would not be a change.
                  e.target.value = '';
                }}
              />
            </Field>
          </>
        )}

        {file && (
          <div className="min-w-0 space-y-2">
            {file.skipped > 0 && <p className="text-sm text-muted-foreground">{t('confirmLegacyListDialog.skipped', { count: file.skipped })}</p>}
            <ScrollBody label={t('confirmLegacyListDialog.preview')} className="max-h-72 flex-none rounded-md border border-border">
              <ul aria-label={t('confirmLegacyListDialog.preview')} className="divide-y divide-border text-sm">
                {file.rows.map((r) => (
                  <li key={r.line} className={cn('px-3 py-2', r.error && 'bg-danger-subtle/40')}>
                    <p className="flex flex-wrap justify-between gap-x-3">
                      <span className="min-w-0 break-words text-foreground"><span className="font-mono">{r.assetNumber}</span> {r.name}</span>
                      <span className="num text-muted-foreground">
                        {sourceLabel(t, r.source)} · {r.source === 'LINK_JOURNAL' ? r.journalNumber : formatRupiah(r.openingAccumulated)}
                      </span>
                    </p>
                    {r.error && <p className="text-xs font-medium text-danger-text">{r.error}</p>}
                  </li>
                ))}
              </ul>
            </ScrollBody>
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={confirm.isPending}>
              {t('confirmLegacyDialog.cancel')}
            </Button>
          </DialogClose>
          <Button
            disabled={!file || hasErrors}
            loading={confirm.isPending}
            onClick={() => {
              setError('');
              if (file) confirm.mutate(file.rows);
            }}
          >
            <Upload aria-hidden />
            {t('confirmLegacyListDialog.submit', { count: file?.rows.length ?? 0 })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
