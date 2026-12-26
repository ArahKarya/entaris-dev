import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { TableScroll } from '@/components/ui/scroll-box';
import { ReportNotice } from '@/components/report-kit';

interface VatSide {
  accounts: Array<{ accountNumber: string; name: string }>;
  report: number;
  gl: number;
  difference: number;
}

/** glCheck of GET /tax/report; null when the server could not compare the range. */
export interface VatLedgerCheckData {
  output: VatSide;
  input: VatSide;
}

const money = (n: number) => formatRupiah(n, { symbol: false, negative: 'parens' });

/** The report's PPN beside the PPN accounts, and why purchase PPN is not on its account. */
export function VatLedgerCheck({ check }: { check: VatLedgerCheckData | null | undefined }) {
  const { t } = useTranslation('reports');
  if (!check) return null;
  const row = (label: string, side: VatSide) => (
    <tr>
      <th scope="row" className="py-0.5 pr-4 text-left font-normal">
        {label}
        <span className="block text-muted-foreground">
          {side.accounts.length > 0
            ? side.accounts.map((a) => `${a.accountNumber} ${a.name}`).join(', ')
            : t('taxReport.check.noAccount')}
        </span>
      </th>
      <td className="py-0.5 pr-4 text-right">{money(side.report)}</td>
      <td className="py-0.5 pr-4 text-right">{money(side.gl)}</td>
      <td className="py-0.5 text-right font-medium">{money(side.difference)}</td>
    </tr>
  );
  return (
    <ReportNotice tone="info">
      <p className="font-medium">{t('taxReport.check.title')}</p>
      <TableScroll label={t('taxReport.check.title')} onlyWhenScrolling>
        <table className="mt-1 text-xs tabular-nums">
          <thead>
            <tr>
              <th scope="col" className="pr-4 text-left font-medium">{t('taxReport.check.kind')}</th>
              <th scope="col" className="pr-4 text-right font-medium">{t('taxReport.check.report')}</th>
              <th scope="col" className="pr-4 text-right font-medium">{t('taxReport.check.ledger')}</th>
              <th scope="col" className="text-right font-medium">{t('taxReport.check.difference')}</th>
            </tr>
          </thead>
          <tbody>
            {row(t('taxReport.outputVat'), check.output)}
            {row(t('taxReport.inputVat'), check.input)}
          </tbody>
        </table>
      </TableScroll>
      <p className="mt-1 text-xs">{t('taxReport.check.inputNote')}</p>
      {check.output.difference !== 0 && <p className="mt-1 text-xs">{t('taxReport.check.outputNote')}</p>}
    </ReportNotice>
  );
}
