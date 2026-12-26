import { useRef, useState } from 'react';
import { AlertCircle, Upload } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../../lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/shared/field';
import { DateInput } from '@/components/shared/date-input';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { pdfProblem } from '@/components/ga/pdf-file';

// Modal buat dokumen baru untuk sebuah aset lalu unggah file versi pertama.
// Alur 2 langkah: (a) POST /ga/documents {..., assetId} -> dapat doc.id,
// (b) POST /ga/documents/<id>/versions FormData 'file' -> upload file.
// Backend (server/src/routes/ga/documents.ts) hanya menerima PDF (fileFilter
// application/pdf) dengan batas 20 MB, jadi FE membatasi ke PDF <= 20 MB.

interface DocType {
  id: string;
  code: string;
  name: string;
}

interface Props {
  assetId: string;
  assetLabel: string;
  onClose: () => void;
}

export const UploadAssetDocumentModal = ({ assetId, assetLabel, onClose }: Props) => {
  const { t } = useTranslation('eam');
  const { key: idempotencyKey } = useIdempotencyKey();
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ title?: string; typeId?: string; file?: string }>({});

  const [title, setTitle] = useState('');
  const [typeId, setTypeId] = useState('');
  const [issuedNumber, setIssuedNumber] = useState('');
  const [issuedBy, setIssuedBy] = useState('');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [file, setFile] = useState<File | null>(null);

  // The document of an earlier try whose file did not arrive: the next try continues with it (14.67).
  const createdId = useRef<string | null>(null);

  /** The list shows a created document even when its file did not arrive: it can be uploaded there too. */
  const close = () => {
    if (createdId.current) queryClient.invalidateQueries({ queryKey: ['ga-asset-documents', assetId] });
    onClose();
  };

  const { data: docTypes = [] } = useQuery<DocType[]>({
    queryKey: ['ga-document-types'],
    queryFn: async () => (await api.get('/ga/master/document-types')).data,
  });

  const mutation = useMutation({
    mutationFn: async () => {
      // Langkah (a): buat dokumen tertaut aset, atau perbarui yang sudah dibuat.
      const fields = {
        title: title.trim(),
        typeId,
        assetId,
        issuedNumber: issuedNumber.trim() || null,
        issuedBy: issuedBy.trim() || null,
        effectiveDate: effectiveDate || null,
        expiryDate: expiryDate || null,
      };
      if (createdId.current) await api.put(`/ga/documents/${createdId.current}`, fields);
      else createdId.current = (await api.post('/ga/documents', fields, { idempotencyKey })).data?.id ?? null;
      const docId = createdId.current;
      if (!docId) throw new Error(t('assetDocuments.upload.noId'));

      // Langkah (b): unggah file versi pertama. FormData 'file' — jangan set
      // Content-Type manual agar boundary multipart benar.
      try {
        const fd = new FormData();
        fd.append('file', file as File);
        await api.post(`/ga/documents/${docId}/versions`, fd);
      } catch (uploadErr) {
        const reason = (uploadErr as { response?: { data?: { error?: string } } }).response?.data?.error;
        throw new Error([reason, t('assetDocuments.upload.uploadFailed')].filter(Boolean).join(' '));
      }
    },
    onSuccess: () => {
      toast.success(t('assetDocuments.upload.saved'));
      close();
    },
    onError: (err: unknown) => {
      const e = err as { response?: { data?: { error?: string } }; message?: string };
      setError(e.response?.data?.error || e.message || t('assetDocuments.upload.saveFailed'));
    },
  });

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const f = input.files?.[0] ?? null;
    setFile(null);
    setError('');
    const problem = f && (await pdfProblem(f));
    if (problem) input.value = '';
    else setFile(f);
    setFieldErrors((prev) => ({ ...prev, file: problem ? t(`gaDocuments.upload.${problem === 'notPdf' ? 'pdfOnly' : 'tooLarge'}`) : undefined }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const next = {
      title: title.trim() ? undefined : t('assetDocuments.upload.titleRequired'),
      typeId: typeId ? undefined : t('assetDocuments.upload.typeRequired'),
      file: file ? undefined : t('assetDocuments.upload.fileRequired'),
    };
    setFieldErrors(next);
    if (next.title || next.typeId || next.file) return;
    mutation.mutate();
  };

  const busy = mutation.isPending;

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && close()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg" hideClose={busy}>
        <DialogHeader className="border-b border-border px-6 py-4">
          <DialogTitle>{t('assetDocuments.upload.title')}</DialogTitle>
          <DialogDescription>{assetLabel}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {error && (
              <div role="alert" className="flex items-center gap-2 rounded-lg border border-danger/40 bg-danger-subtle px-3 py-2 text-sm text-danger-text">
                <AlertCircle size={15} aria-hidden /> {error}
              </div>
            )}

            <Field label={t('assetDocuments.upload.docTitle')} required error={fieldErrors.title}>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('assetDocuments.upload.docTitlePlaceholder')}
              />
            </Field>

            <Field label={t('assetDocuments.upload.type')} required error={fieldErrors.typeId}>
              {(control) => (
                <Select value={typeId} onValueChange={setTypeId}>
                  <SelectTrigger {...control}>
                    <SelectValue placeholder={t('assetDocuments.upload.typePlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {docTypes.map((dt) => (
                      <SelectItem key={dt.id} value={dt.id}>{dt.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={t('assetDocuments.upload.number')}>
                <Input value={issuedNumber} onChange={(e) => setIssuedNumber(e.target.value)} />
              </Field>
              <Field label={t('assetDocuments.upload.issuedBy')}>
                <Input value={issuedBy} onChange={(e) => setIssuedBy(e.target.value)} />
              </Field>
              <Field label={t('assetDocuments.upload.effective')}>
                {(c) => <DateInput id={c.id} value={effectiveDate} onChange={setEffectiveDate} />}
              </Field>
              <Field label={t('assetDocuments.upload.expiry')}>
                {(c) => <DateInput id={c.id} value={expiryDate} onChange={setExpiryDate} />}
              </Field>
            </div>

            <Field label={t('assetDocuments.upload.file')} required hint={t('assetDocuments.upload.fileHint')} error={fieldErrors.file}>
              <Input type="file" accept="application/pdf" onChange={handleFile} />
            </Field>
          </div>

          <DialogFooter className="border-t border-border px-6 py-3">
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={busy}>
                {t('shared.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={busy}>
              {!busy && <Upload aria-hidden />}
              {busy ? t('assetDocuments.upload.uploading') : t('assetDocuments.upload.upload')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default UploadAssetDocumentModal;
