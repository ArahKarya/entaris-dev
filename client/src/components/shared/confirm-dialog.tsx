import * as React from 'react';
import { AlertTriangle } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Field } from './field';
import { useTranslation } from 'react-i18next';

export interface ReasonOptions {
  label?: string;
  placeholder?: string;
  /** Minimum trimmed length (default 3). */
  minLength?: number;
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** danger = destructive/irreversible (cancel invoice, delete, void journal). */
  tone?: 'default' | 'danger';
  confirmLabel?: string;
  cancelLabel?: string;
  /** Ask for a reason before confirming (stored in the audit trail by the caller). */
  requireReason?: boolean | ReasonOptions;
  /**
   * Called with the trimmed reason when `requireReason` is set. May return a
   * promise: the dialog shows a loading state and closes when it resolves.
   * A rejected promise keeps the dialog open so the caller can show the error.
   */
  onConfirm: (reason?: string) => void | Promise<unknown>;
  /** Externally controlled loading (e.g. a mutation's isPending). */
  loading?: boolean;
  /** Blocks only the confirm button, e.g. while what is asked about still loads. */
  confirmDisabled?: boolean;
  children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  tone = 'default',
  confirmLabel,
  cancelLabel,
  requireReason = false,
  onConfirm,
  loading: externalLoading = false,
  confirmDisabled = false,
  children,
}: ConfirmDialogProps) {
  const { t } = useTranslation('common');
  const reasonOpts: ReasonOptions | null = requireReason
    ? typeof requireReason === 'object'
      ? requireReason
      : {}
    : null;
  const minLength = reasonOpts?.minLength ?? 3;

  const [reason, setReason] = React.useState('');
  const [touched, setTouched] = React.useState(false);
  const [pending, setPending] = React.useState(false);
  const loading = externalLoading || pending;

  React.useEffect(() => {
    if (!open) {
      setReason('');
      setTouched(false);
      setPending(false);
    }
  }, [open]);

  const trimmed = reason.trim();
  const reasonInvalid = reasonOpts !== null && trimmed.length < minLength;
  const reasonError =
    touched && reasonInvalid ? t('confirmDialog.reasonRequired', { min: minLength }) : undefined;

  const running = React.useRef(false);
  const handleConfirm = async () => {
    // A second click before the button is disabled, or while the dialog fades out, must not confirm twice.
    if (running.current || !open) return;
    if (reasonInvalid) {
      setTouched(true);
      return;
    }
    try {
      running.current = true;
      setPending(true);
      await onConfirm(reasonOpts ? trimmed : undefined);
      onOpenChange(false);
    } catch {
      /* caller surfaces the error (toast); keep the dialog open for retry */
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  return (
    <Dialog open={open} guardUnsaved={false} onOpenChange={(next) => !loading && onOpenChange(next)}>
      <DialogContent size="sm" role="alertdialog" hideClose={loading}>
        <DialogHeader className="flex-row items-start gap-3">
          {tone === 'danger' && <AlertTriangle className="mt-0.5 size-5 shrink-0 text-danger-text" aria-hidden />}
          <div className="flex min-w-0 flex-col gap-1.5">
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </div>
        </DialogHeader>

        {children}

        {reasonOpts && (
          <Field label={reasonOpts.label ?? t('confirmDialog.reason')} required error={reasonError}>
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder={reasonOpts.placeholder ?? t('confirmDialog.reasonPlaceholder')}
              disabled={loading}
              rows={3}
            />
          </Field>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
            {cancelLabel ?? t('actions.cancel')}
          </Button>
          <Button variant={tone === 'danger' ? 'danger' : 'primary'} onClick={handleConfirm} loading={loading} disabled={confirmDisabled}>
            {confirmLabel ?? t('actions.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
