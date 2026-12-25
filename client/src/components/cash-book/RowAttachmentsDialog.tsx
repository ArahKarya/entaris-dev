/**
 * Files behind one cash book row (the receipt photo): seen while reviewing, added while the row can still
 * be edited. Posting moves them to the journal of the row, so a posted row shows the files of its journal.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import AttachmentPreview from '@/components/AttachmentPreview';
import AttachmentUpload from '@/components/AttachmentUpload';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { DraftRow } from './cash-book';

export interface RowAttachmentsDialogProps {
  row: DraftRow | null;
  /** Files of the row, as the draft lists them. */
  count: number;
  editable: boolean;
  onClose: () => void;
}

export function RowAttachmentsDialog({ row, count, editable, onClose }: RowAttachmentsDialogProps) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  // The counts on the table come with the draft.
  const close = () => {
    void qc.invalidateQueries({ queryKey: ['cash-book-drafts', 'detail'] });
    onClose();
  };
  const canEdit = editable && !row?.journalEntryId;
  return (
    <Dialog open={row !== null} onOpenChange={(open) => !open && close()}>
      {row && (
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('reviewTable.attachments.title', { n: row.idx })}</DialogTitle>
            <DialogDescription>
              {row.journalEntryId ? t('reviewTable.attachments.posted', { number: row.journalNumber ?? '—' }) : t('reviewTable.attachments.draft')}
            </DialogDescription>
          </DialogHeader>
          <p className="break-words text-sm text-foreground">{row.description}</p>
          {count === 0 && !canEdit && <p className="text-sm text-muted-foreground">{t('reviewTable.attachments.none')}</p>}
          <AttachmentPreview
            referenceType={row.journalEntryId ? 'journal' : 'cash_book_draft_row'}
            referenceId={row.journalEntryId ?? row.id}
            canDelete={canEdit}
          />
          {canEdit && <AttachmentUpload referenceType="cash_book_draft_row" referenceId={row.id} />}
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('reviewTable.attachments.close')}</Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
