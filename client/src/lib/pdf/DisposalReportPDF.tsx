import { Document, Page, StyleSheet, Text } from '@react-pdf/renderer';
import i18n from '@/i18n';
import { PdfFooter, PdfHeader, PdfTable, PdfTotals, type PdfColumn, type PdfCompany } from './kit';
import { pdfDateShort, pdfMoneyAuto, pdfRpAuto } from './pdfFormat';
import { C, FOOTER_SPACE } from './theme';
import type { DisposalReport, DisposalReportRow, UnjournaledDisposal } from '@/components/fixed-assets/disposalReport';

const PADDING = 32;
const FONT_SIZE = 7;
const S = StyleSheet.create({
  page: { fontFamily: 'Helvetica', fontSize: 8, color: C.dark, paddingTop: PADDING, paddingBottom: FOOTER_SPACE, paddingHorizontal: PADDING, backgroundColor: C.white },
  heading: { fontSize: 9, fontFamily: 'Helvetica-Bold', marginTop: 14, marginBottom: 4 },
});

const amount = (key: string, label: string): PdfColumn => ({ key, label, width: 1.2, align: 'right' });

/** The disposal report as a landscape PDF; the same rows and totals as the page. */
export function DisposalReportPDF({ company, period, report }: { company: PdfCompany; period: string; report: DisposalReport }) {
  const t = i18n.getFixedT(null, 'assetTax', 'disposalReport');
  const tFinance = i18n.getFixedT(null, 'finance');
  const { totals, reconciliation, account } = report;
  const columns: PdfColumn[] = [
    { key: 'asset', label: t('columns.asset'), width: 2.4 },
    { key: 'date', label: t('columns.date'), width: 1.1 },
    { key: 'kind', label: t('columns.kind'), width: 0.8 },
    { key: 'buyer', label: t('columns.buyer'), width: 1.2 },
    amount('cost', t('columns.cost')),
    amount('accumulated', t('columns.accumulated')),
    amount('bookValue', t('columns.bookValue')),
    amount('proceeds', t('columns.proceeds')),
  ];
  const booked: PdfColumn[] = [
    ...columns, amount('gainLoss', t('columns.gainLoss')),
    { key: 'journal', label: t('columns.journal'), width: 1.2 },
    { key: 'proof', label: t('columns.proof'), width: 1.2 },
  ];
  const base = (r: UnjournaledDisposal) => ({
    asset: `${r.assetNumber} ${r.name}`,
    date: r.disposalDate ? pdfDateShort(r.disposalDate) : '',
    kind: r.kind ? tFinance(`disposeAssetDialog.kinds.${r.kind}`) : '',
    cost: pdfMoneyAuto(r.cost),
    accumulated: pdfMoneyAuto(r.accumulated),
    bookValue: pdfMoneyAuto(r.bookValue),
    proceeds: pdfMoneyAuto(r.proceeds),
  });
  const full = (r: DisposalReportRow) => ({ ...base(r), buyer: r.buyerName, gainLoss: pdfMoneyAuto(r.gainLoss), journal: r.entryNumber, proof: r.disposalProof });
  const others: PdfColumn[] = [
    { key: 'date', label: t('columns.journalDate'), width: 1 },
    { key: 'journal', label: t('columns.journal'), width: 1.4 },
    { key: 'narration', label: t('columns.narration'), width: 4 },
    amount('amount', t('columns.amount')),
  ];
  return (
    <Document title={t('title')}>
      <Page size="A4" orientation="landscape" style={S.page} wrap>
        <PdfHeader company={company} title={t('title')} extraLines={[period]} />
        <PdfTable columns={booked} rows={report.rows.map(full)} fontSize={FONT_SIZE} emptyText={t('empty')} repeatHeader={false} />
        <PdfTotals
          rows={[{ label: t('summary.gain'), value: pdfRpAuto(totals.gain) }, { label: t('summary.loss'), value: pdfRpAuto(totals.loss) }]}
          grand={{ label: t('summary.net'), value: pdfRpAuto(totals.net) }}
        />
        <Text style={S.heading}>{t('ledger.title')}</Text>
        <PdfTotals
          width={360}
          rows={[
            { label: t('ledger.movement', { account: `${account.accountNumber} ${account.name}` }), value: pdfRpAuto(reconciliation.movement) },
            { label: t('ledger.disposals'), value: pdfRpAuto(reconciliation.disposalsNet) },
          ]}
          grand={{ label: t('ledger.difference'), value: pdfRpAuto(reconciliation.difference) }}
        />
        {reconciliation.otherEntries.length > 0 && <Text style={S.heading}>{t('others.title')}</Text>}
        {reconciliation.otherEntries.length > 0 && (
          <PdfTable
            columns={others}
            fontSize={FONT_SIZE}
            repeatHeader={false}
            rows={reconciliation.otherEntries.map((e) => ({
              date: e.date ? pdfDateShort(e.date) : '', journal: e.entryNumber, narration: e.narration, amount: pdfMoneyAuto(e.amount),
            }))}
          />
        )}
        {report.elsewhere.length > 0 && <Text style={S.heading}>{t('elsewhere.title')}</Text>}
        {report.elsewhere.length > 0 && <PdfTable columns={booked} rows={report.elsewhere.map(full)} fontSize={FONT_SIZE} repeatHeader={false} />}
        {report.unjournaled.length > 0 && <Text style={S.heading}>{t('unjournaled.title')}</Text>}
        {report.unjournaled.length > 0 && (
          <PdfTable columns={columns.filter((c) => c.key !== 'buyer')} rows={report.unjournaled.map(base)} fontSize={FONT_SIZE} repeatHeader={false} />
        )}
        <PdfFooter company={company.name} docRef={t('title')} paddingHorizontal={PADDING} />
      </Page>
    </Document>
  );
}
