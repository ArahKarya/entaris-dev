import { formatRupiah } from '@/lib/format';

/** Root types whose normal balance is a debit; the others are credit-normal. */
const DEBIT_NORMAL: ReadonlySet<string> = new Set(['ASSET', 'EXPENSE']);

/**
 * A ledger balance as text. The value is signed on the account's normal side, so a negative one lies
 * on the other side: "(CR)" on an asset or expense account, "(DR)" on the rest.
 */
export function ledgerBalanceText(value: number, rootType: string | undefined, options: { symbol?: boolean } = {}): string {
  const amount = formatRupiah(Math.abs(value), options);
  if (value >= 0) return amount;
  return `${amount} ${DEBIT_NORMAL.has(rootType ?? 'ASSET') ? '(CR)' : '(DR)'}`;
}
