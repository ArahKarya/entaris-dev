/**
 * Type and cost account of a Surat Jalan that gives goods away (server: services/approvalNoteCost.ts). It has no
 * price, so without this the approver could not tell a sample from a sale (screen check M4).
 */
import { useTranslation } from 'react-i18next';

export interface NoteCost {
  noteType: 'SAMPLE' | 'DONATION' | 'REPLACEMENT';
  account: { accountNumber: string; name: string } | null;
}

interface NoteCostLineProps {
  noteCost: NoteCost;
  className?: string;
}

export function NoteCostLine({ noteCost, className }: NoteCostLineProps) {
  const { t } = useTranslation(['approvals', 'delivery']);
  const type = t(`delivery:types.${noteCost.noteType}`);
  const { account } = noteCost;
  const text = account
    ? t('approvals:noteCost.line', { type, account: `${account.accountNumber} ${account.name}` })
    : t('approvals:noteCost.noAccount', { type });
  return <p className={className}>{text}</p>;
}
