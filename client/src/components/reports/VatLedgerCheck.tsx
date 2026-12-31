import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { TableScroll } from '@/components/ui/scroll-box';
import { ReportNotice } from '@/components/report-kit';

interface VatSide {
  accounts: Array<{ accountNumber: string; name: string }>;
  report: number;
  manual: number;
  gl: number;
  difference: number;
}

/** glCheck of GET /tax/report. */
export interface VatLedgerCheckData {
  output: VatSide;
  input: VatSide;
}

const money = (n: number) => formatRupiah(n, { symbol: false, negative: 'parens' });

interface VatLedgerCheckProps {
  check: VatLedgerCheckData;
  /** Months where report plus manual journals is not the ledger; differences of two months can cancel out in the total. */
  differentMonths: readonly string[];
}

/** The report's PPN and the manual journals beside the PPN accounts: together they are the ledger. */
export function VatLedgerCheck({ check, differentMonths }: VatLedgerCheckProps) {
  const { t } = useTranslation('vat');
  const agrees = check.output.difference === 0 && check.input.difference === 0 && differentMonths.length === 0;
  const row = (label: string, side: VatSide) => (
    <tr>
      <th scope="row" className="py-0.5 pr-4 text-left font-normal">
        {label}
        <span className="block text-muted-foreground">
          {side.accounts.length > 0
            ? side.accounts.map((a) => `${a.accountNumber} ${a.name}`).join(', ')
            : t('report.check.noAccount')}
        </span>
      </th>
      <td className="py-0.5 pr-4 text-right">{money(side.report)}</td>
      <td className="py-0.5 pr-4 text-right">{money(side.manual)}</td>
      <td className="py-0.5 pr-4 text-right">{money(side.gl)}</td>
      <td className="py-0.5 text-right font-medium">{money(side.difference)}</td>
    </tr>
  );
  return (
    <ReportNotice tone={agrees ? 'info' : 'warning'}>
      <p className="font-medium">{t('report.check.title')}</p>
      <TableScroll label={t('report.check.title')} onlyWhenScrolling>
        <table className="mt-1 text-xs tabular-nums">
          <thead>
            <tr>
              <th scope="col" className="pr-4 text-left font-medium">{t('report.check.kind')}</th>
              <th scope="col" className="pr-4 text-right font-medium">{t('report.check.report')}</th>
              <th scope="col" className="pr-4 text-right font-medium">{t('report.manual')}</th>
              <th scope="col" className="pr-4 text-right font-medium">{t('report.check.ledger')}</th>
              <th scope="col" className="text-right font-medium">{t('report.check.difference')}</th>
            </tr>
          </thead>
          <tbody>
            {row(t('report.side.output'), check.output)}
            {row(t('report.side.input'), check.input)}
          </tbody>
        </table>
      </TableScroll>
      <p className="mt-1 text-xs">
        {agrees ? t('report.check.agrees') : t('report.check.differs')}
        {differentMonths.length > 0 && ` ${t('report.check.months', { months: differentMonths.join(', ') })}`}
      </p>
      <p className="mt-1 text-xs">{t('report.check.manualNote')}</p>
    </ReportNotice>
  );
}
