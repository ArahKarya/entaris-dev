/**
 * Add / edit a service item (layanan). Dialog with a scrollable body and a
 * pinned footer; mounted only while open (the parent owns visibility).
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared';
import { PinnedBody, PinnedFooter, PinnedHeader, pinnedDialogClass } from '@/components/overlays/dialog-parts';
import { errorMessage, type ServiceItemRow } from './inventory-rows';
import { VatStatusSelect } from './VatStatusSelect';
import type { VatStatus } from './vat-status';

interface ServiceItemModalProps {
  /** null = create. */
  editService: ServiceItemRow | null;
  onClose: () => void;
}

interface RevenueAccount {
  id: string;
  accountNumber: string;
  name: string;
}

interface ServiceForm {
  code: string;
  name: string;
  unit: string;
  defaultRate: string;
  accountId: string;
  description: string;
  vatStatus: VatStatus | null;
}

const NO_ACCOUNT = '__none';

const initialForm = (svc: ServiceItemRow | null): ServiceForm =>
  svc
    ? {
        code: svc.code,
        name: svc.name,
        unit: svc.unit || 'Jasa',
        defaultRate: svc.defaultRate ? String(Number(svc.defaultRate)) : '',
        accountId: svc.accountId || svc.account?.id || '',
        description: svc.description || '',
        vatStatus: svc.vatStatus ?? null,
      }
    : { code: '', name: '', unit: 'Jasa', defaultRate: '', accountId: '', description: '', vatStatus: null };

export function ServiceItemModal({ editService, onClose }: ServiceItemModalProps) {
  const { t } = useTranslation(['inventory', 'vat']);
  const { key: idempotencyKey } = useIdempotencyKey();
  const queryClient = useQueryClient();
  const [serviceForm, setServiceForm] = useState(() => initialForm(editService));
  const [serviceSaving, setServiceSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);

  // Accounts a service may be sold on: the server's SALES_LINE_RULE (E4-R11), the rule the invoice checks too.
  const { data: revenueAccounts } = useQuery({
    queryKey: ['coa-flat', 'sales_line'],
    queryFn: async () => {
      const res = await api.get('/coa/flat', { params: { rule: 'sales_line' } });
      return (res.data.data ?? res.data) as RevenueAccount[];
    },
  });

  const handleSaveService = async () => {
    if (!serviceForm.code || !serviceForm.name || !serviceForm.accountId) {
      setShowErrors(true);
      toast.error(t('serviceItemModal.toast.missingFields'));
      return;
    }
    setServiceSaving(true);
    try {
      const payload = {
        ...serviceForm,
        defaultRate: serviceForm.defaultRate ? Number(serviceForm.defaultRate) : undefined,
      };
      if (editService) {
        await api.patch(`/service-items/${editService.id}`, payload);
        toast.success(t('serviceItemModal.toast.updated'));
      } else {
        await api.post('/service-items', payload, { idempotencyKey });
        toast.success(t('serviceItemModal.toast.created'));
      }
      queryClient.invalidateQueries({ queryKey: ['service-items'] });
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, t('serviceItemModal.toast.saveFailed')));
    } finally {
      setServiceSaving(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleSaveService();
  };
  const required = (v: string) => (showErrors && !v ? t('serviceItemModal.errors.required') : undefined);
  const set = (patch: Partial<typeof serviceForm>) => setServiceForm((f) => ({ ...f, ...patch }));

  return (
    <Dialog open onOpenChange={(open) => !open && !serviceSaving && onClose()}>
      <DialogContent size="md" className={pinnedDialogClass}>
        <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <PinnedHeader>
            <DialogTitle>{editService ? t('serviceItemModal.titleEdit') : t('serviceItemModal.titleCreate')}</DialogTitle>
            <DialogDescription>{t('serviceItemModal.description')}</DialogDescription>
          </PinnedHeader>
          <PinnedBody className="grid grid-cols-1 gap-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={t('serviceItemModal.fields.code')} required error={required(serviceForm.code)}>
                <Input value={serviceForm.code} onChange={(e) => set({ code: e.target.value })} placeholder="JSG-001" />
              </Field>
              <Field label={t('serviceItemModal.fields.unit')}>
                <Input value={serviceForm.unit} onChange={(e) => set({ unit: e.target.value })} placeholder={t('serviceItemModal.placeholders.unit')} />
              </Field>
            </div>
            <Field label={t('serviceItemModal.fields.name')} required error={required(serviceForm.name)}>
              <Input
                value={serviceForm.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder={t('serviceItemModal.placeholders.name')}
              />
            </Field>
            <Field label={t('serviceItemModal.fields.defaultRate')}>
              <NumberInput
                step="0.01"
                value={serviceForm.defaultRate}
                onChange={(e) => set({ defaultRate: e.target.value })}
                placeholder="500000"
                inputMode="decimal"
                className="h-10 text-right tabular-nums"
              />
            </Field>
            <Field label={t('serviceItemModal.fields.account')} required error={required(serviceForm.accountId)}>
              {(control) => (
                <Select
                  value={serviceForm.accountId || NO_ACCOUNT}
                  onValueChange={(v) => set({ accountId: v === NO_ACCOUNT ? '' : v })}
                >
                  <SelectTrigger {...control}>
                    <SelectValue placeholder={t('serviceItemModal.placeholders.account')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_ACCOUNT}>{t('serviceItemModal.noAccount')}</SelectItem>
                    {revenueAccounts?.map((acc) => (
                      <SelectItem key={acc.id} value={acc.id}>
                        {acc.accountNumber} · {acc.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('vat:item.label')} hint={t('vat:item.hint')}>
              {(control) => <VatStatusSelect {...control} value={serviceForm.vatStatus} onChange={(vatStatus) => set({ vatStatus })} />}
            </Field>
            <Field label={t('serviceItemModal.fields.description')}>
              <Input
                value={serviceForm.description}
                onChange={(e) => set({ description: e.target.value })}
                placeholder={t('serviceItemModal.placeholders.description')}
              />
            </Field>
          </PinnedBody>
          <PinnedFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={serviceSaving}>
                {t('serviceItemModal.actions.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={serviceSaving}>
              {serviceSaving ? t('serviceItemModal.actions.saving') : editService ? t('serviceItemModal.actions.saveChanges') : t('serviceItemModal.actions.create')}
            </Button>
          </PinnedFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
