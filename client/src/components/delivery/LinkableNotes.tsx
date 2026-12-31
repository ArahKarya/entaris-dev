import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { LOCALE } from '@/lib/format';
import type { SjsLinkable } from '@/lib/sjsPrefill';

interface LinkableNotesProps {
  notes: readonly LinkableNote[];
  selected: readonly string[];
  onToggle: (note: LinkableNote, checked: boolean) => void;
}

/** A Surat Jalan Sementara as GET /temporary-delivery-notes/linkable sends it. */
export type LinkableNote = SjsLinkable & { number: string; date: string };

/** Open Surat Jalan Sementara of the Customer, to link to a new Surat Jalan. */
export function LinkableNotes({ notes, selected, onToggle }: LinkableNotesProps) {
  const { t } = useTranslation('sales');
  return (
    <fieldset className="rounded-lg border border-warning/30 bg-warning-subtle px-4 py-3">
      <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-warning-text">{t('deliveryOrderModal.linkNotes.legend')}</legend>
      <p className="mb-2 text-xs text-warning-text">
        {t('deliveryOrderModal.linkNotes.help')}
      </p>
      <div className="space-y-1.5">
        {notes.map((n) => (
          <label key={n.id} htmlFor={`tnote-${n.id}`} className="flex cursor-pointer items-start gap-2 text-sm max-sm:min-h-11">
            <Checkbox
              id={`tnote-${n.id}`}
              className="mt-1"
              checked={selected.includes(n.id)}
              onCheckedChange={(checked) => onToggle(n, checked === true)}
            />
            <span>
              <span className="font-mono text-xs">{n.number}</span>
              <span className="text-xs text-muted-foreground"> · {String(n.date).slice(0, 10)}{n.nomorMobil ? ` · ${String(n.nomorMobil).toUpperCase()}` : ''}</span>
              <span className="block text-xs text-foreground">
                {(n.items ?? []).map((it) => `${it.itemName} ${Number(it.quantity).toLocaleString(LOCALE)} ${it.unit}`).join(', ')}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
