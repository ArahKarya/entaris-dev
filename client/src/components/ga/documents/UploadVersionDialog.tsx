/**
 * Upload a new PDF version: POST /ga/documents/:id/versions (multipart
 * `file` + optional `notes`). The server numbers it max(versionNo) + 1.
 */
import { useState, type FormEvent } from 'react';
import { FileUp } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/shared';
import { DOCUMENTS_ENDPOINT, errorMessage, formatFileSize, type GaDocumentRow } from './ga-document-model';
import { useTranslation } from 'react-i18next';

const MAX_PDF_BYTES = 20 * 1024 * 1024;

interface UploadVersionDialogProps {
  doc: Pick<GaDocumentRow, 'id' | 'code' | 'title'> | null;
  onClose: () => void;
  onUploaded: () => void;
}

export function UploadVersionDialog({ doc, onClose, onUploaded }: UploadVersionDialogProps) {
  return (
    <Dialog open={doc !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="sm">
        {/* Keyed body = fresh form per document. */}
        {doc && <UploadForm key={doc.id} doc={doc} onClose={onClose} onUploaded={onUploaded} />}
      </DialogContent>
    </Dialog>
  );
}

function UploadForm({
  doc,
  onClose,
  onUploaded,
}: {
  doc: Pick<GaDocumentRow, 'id' | 'code' | 'title'>;
  onClose: () => void;
  onUploaded: () => void;
}) {
  const { t } = useTranslation('eam');
  const [file, setFile] = useState<File | null>(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const pick = (f: File | null) => {
    setError(null);
    if (f && f.type !== 'application/pdf') {
      setFile(null);
      return setError(t('gaDocuments.upload.pdfOnly'));
    }
    if (f && f.size > MAX_PDF_BYTES) {
      setFile(null);
      return setError(t('gaDocuments.upload.tooLarge'));
    }
    setFile(f);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return setError(t('gaDocuments.upload.required'));
    setSaving(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      if (notes) fd.append('notes', notes);
      await api.post(`${DOCUMENTS_ENDPOINT}/${doc.id}/versions`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      toast.success(t('gaDocuments.upload.uploaded'));
      onUploaded();
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, t('gaDocuments.upload.failed')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{t('gaDocuments.upload.title')}</DialogTitle>
        <DialogDescription>
          <span className="num font-mono">{doc.code}</span> · {doc.title}
        </DialogDescription>
      </DialogHeader>
      <Field label={t('gaDocuments.upload.file')} required error={error} hint={file ? `${file.name} · ${formatFileSize(file.size)}` : t('gaDocuments.upload.fileHint')}>
        <Input
          type="file"
          accept="application/pdf"
          onChange={(e) => pick(e.target.files?.[0] ?? null)}
          className="h-auto py-1.5 file:mr-3 file:rounded-sm file:border-0 file:bg-primary-subtle file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-primary-subtle-foreground"
        />
      </Field>
      <Field label={t('gaDocuments.upload.notes')}>
        <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('gaDocuments.upload.notesPlaceholder')} autoComplete="off" />
      </Field>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={saving}>
            {t('shared.cancel')}
          </Button>
        </DialogClose>
        <Button type="submit" loading={saving}>
          <FileUp aria-hidden />
          {t('gaDocuments.upload.upload')}
        </Button>
      </DialogFooter>
    </form>
  );
}
