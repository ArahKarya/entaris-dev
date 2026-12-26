import { useState } from 'react';
import { FileDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, type ButtonProps } from '@/components/ui/button';
import { toastDownloadError } from '@/lib/downloadError';
import { downloadBlob, renderPdfBlob, type BuildPdf } from '@/lib/pdf/renderPdf';

interface Props {
  build: BuildPdf;
  fileName: string;
  label?: string;
  /** Text while the PDF is being made. */
  busyLabel?: string;
  className?: string;
  variant?: ButtonProps['variant'];
  size?: ButtonProps['size'];
  onDownloaded?: () => void;
}

/** Makes the PDF when pressed (engine and template load then) and downloads it. */
export default function PDFDownloadButton({ build, fileName, label, busyLabel, className, variant = 'outline', size, onDownloaded }: Props) {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setBusy(true);
    try {
      downloadBlob(await renderPdfBlob(build), fileName);
      onDownloaded?.();
    } catch (error) {
      console.error('Making a PDF failed:', error);
      toastDownloadError(error, t('pdfButton.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button variant={variant} size={size} className={className} loading={busy} onClick={() => void download()}>
      {!busy && <FileDown aria-hidden />}
      <span role={busy ? 'status' : undefined}>{busy ? (busyLabel ?? t('pdfButton.generating')) : (label ?? t('pdfButton.download'))}</span>
    </Button>
  );
}
