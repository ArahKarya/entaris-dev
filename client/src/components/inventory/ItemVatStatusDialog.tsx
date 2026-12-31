/** Sets one VAT status on many items of the Master Item list at once (PUT /inventory/items/vat-status). */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { refreshItemLists } from '@/lib/inventoryItemLists';
import { Field } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { PinnedBody, PinnedFooter, PinnedHeader, pinnedDialogClass } from '@/components/overlays/dialog-parts';
import { errorMessage, type InventoryItemRow } from './inventory-rows';
import { VatStatusSelect } from './VatStatusSelect';
import type { VatStatus } from './vat-status';

interface ItemVatStatusDialogProps {
  /** The items to choose from; all are ticked at first. */
  items: readonly InventoryItemRow[];
  onClose: () => void;
}

export function ItemVatStatusDialog({ items, onClose }: ItemVatStatusDialogProps) {
  const { t } = useTranslation('vat');
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<VatStatus | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(items.map((i) => i.id)));
  const all = picked.size === items.length;

  const mutation = useMutation({
    mutationFn: async () => (await api.put<{ updated: number }>('/inventory/items/vat-status', { ids: [...picked], vatStatus: status })).data,
    onSuccess: ({ updated }) => {
      void refreshItemLists(queryClient);
      toast.success(t('item.saved', { count: updated }));
      onClose();
    },
    onError: (err) => toast.error(errorMessage(err, t('item.failed'))),
  });

  const toggle = (id: string, on: boolean) => setPicked((prev) => new Set(on ? [...prev, id] : [...prev].filter((x) => x !== id)));

  return (
    <Dialog open onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="md" className={pinnedDialogClass}>
        <PinnedHeader>
          <DialogTitle>{t('item.setManyTitle')}</DialogTitle>
          <DialogDescription>{t('item.setManyDescription')}</DialogDescription>
        </PinnedHeader>
        <PinnedBody className="grid grid-cols-1 gap-4">
          <Field label={t('item.label')} required>
            {(control) => <VatStatusSelect id={control.id} required value={status} onChange={setStatus} />}
          </Field>
          <ul className="divide-y divide-border rounded-lg border border-border">
            <li className="flex items-center gap-3 bg-muted/50 px-3 py-2">
              <Checkbox id="vat-all" checked={all} onCheckedChange={(on) => setPicked(new Set(on === true ? items.map((i) => i.id) : []))} />
              <Label htmlFor="vat-all">{t('item.selectAll')}</Label>
            </li>
            {items.map((item) => (
              <li key={item.id} className="flex items-center gap-3 px-3 py-2">
                <Checkbox id={`vat-${item.id}`} checked={picked.has(item.id)} onCheckedChange={(on) => toggle(item.id, on === true)} />
                <Label htmlFor={`vat-${item.id}`} className="min-w-0 break-words font-normal">
                  <span className="font-mono text-xs text-muted-foreground">{item.code}</span> {item.name}
                </Label>
              </li>
            ))}
          </ul>
        </PinnedBody>
        <PinnedFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={mutation.isPending}>{t('item.cancel')}</Button>
          </DialogClose>
          <Button onClick={() => mutation.mutate()} loading={mutation.isPending} disabled={!status || picked.size === 0}>
            {t('item.save', { count: picked.size })}
          </Button>
        </PinnedFooter>
      </DialogContent>
    </Dialog>
  );
}
