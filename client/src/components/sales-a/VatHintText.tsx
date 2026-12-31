import { useTranslation } from 'react-i18next';
import type { VatHint } from './sales-vat';

/** Under the VAT rate of a sales line. */
export function VatHintText({ hint }: { hint: VatHint | null }) {
  const { t } = useTranslation('vat');
  if (!hint) return null;
  return <p className="mt-1 text-right text-[11px] text-warning-text">{t(`sales.${hint}`)}</p>;
}
