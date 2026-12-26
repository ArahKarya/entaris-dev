import React from 'react';
import { Document, Page, View, Text, StyleSheet } from '@react-pdf/renderer';
import { C, F, FOOTER_SPACE } from './theme';
import { pdfDateShort, pdfNum, pdfRpAuto, pdfT, type PdfT } from './pdfFormat';
import {
  PdfFooter, PdfHeader, PdfMetaField, PdfMetaRow, PdfPartyBlock, PdfSection, PdfSignatureBlock, PdfTable, PdfTotals, type PdfColumn,
} from './kit';
import { salesReturnFigures, type SalesReturnDetail } from '../salesReturn';

const S = StyleSheet.create({
  page: { fontFamily: F.regular, fontSize: 9, color: C.dark, paddingTop: 30, paddingBottom: FOOTER_SPACE, paddingHorizontal: 32 },
  para: { fontSize: 8.5, lineHeight: 1.4 },
});

const columns = (t: PdfT): PdfColumn[] => [
  { key: 'item', label: t('common.item'), width: 3.4 },
  { key: 'qty', label: t('common.qty'), width: 1.4, align: 'right' },
  { key: 'rate', label: t('common.price'), width: 1.6, align: 'right' },
  { key: 'discount', label: t('common.discount'), width: 1, align: 'right' },
  { key: 'amount', label: t('common.amount'), width: 1.8, align: 'right' },
];

export interface SalesReturnPDFProps {
  doc: SalesReturnDetail;
  company: { name: string; address?: string | null; phone?: string | null; email?: string | null; taxId?: string | null; logoUrl?: string | null };
}

/** Credit note of a posted sales return: what came back, and what it takes off the Invoice or leaves as credit. */
const SalesReturnPDF: React.FC<SalesReturnPDFProps> = ({ doc, company }) => {
  const t = pdfT();
  const f = salesReturnFigures(doc);
  const cancelled = doc.status === 'Cancelled';
  const minus = (n: number) => `-${pdfRpAuto(Math.abs(n))}`;
  const rows = doc.items.map((it) => ({
    item: it.itemName,
    qty: `${pdfNum(Number(it.quantity), 3)} ${it.unit ?? ''}`.trim(),
    rate: pdfRpAuto(Number(it.rate)),
    discount: Number(it.discount ?? 0) > 0 ? `${pdfNum(Number(it.discount), 2)}%` : '-',
    amount: pdfRpAuto(Number(it.amount)),
  }));
  const totalRows = [
    { label: t('common.subtotal'), value: pdfRpAuto(f.gross), show: true },
    { label: t('salesReturn.adjustment'), value: f.adjustment < 0 ? minus(f.adjustment) : pdfRpAuto(f.adjustment), show: f.adjustment !== 0 },
    { label: t('common.vat'), value: pdfRpAuto(f.tax), show: f.tax > 0 },
    { label: t('common.wht'), value: minus(f.pph), show: f.pph > 0 },
  ].filter((r) => r.show);
  const settled = [
    f.arReduced > 0 && t('salesReturn.arReduced', { invoice: doc.salesInvoice?.invoiceNumber ?? '-', amount: pdfRpAuto(f.arReduced) }),
    f.credit > 0 && t('salesReturn.credit', { amount: pdfRpAuto(f.credit) }),
  ].filter((line): line is string => typeof line === 'string');

  return (
    <Document title={t('salesReturn.docTitle', { number: doc.returnNumber })} author={company.name}>
      <Page size="A4" style={S.page}>
        <PdfHeader
          company={company}
          title={t('salesReturn.title')}
          subtitle={t('salesReturn.subtitle')}
          number={doc.returnNumber}
          dateLine={t('common.dateLine', { date: pdfDateShort(doc.date) })}
          status={cancelled ? t('status.Cancelled') : null}
          statusColor={C.redDk}
        />
        <PdfMetaRow>
          <PdfPartyBlock label={t('common.to')} name={doc.customer?.name} lines={[doc.customer?.address, doc.customer?.phone]} />
          <View style={{ flex: 1 }}>
            <PdfMetaField label={t('salesReturn.invoice')} value={doc.salesInvoice?.invoiceNumber} bold />
            <PdfMetaField label={t('salesReturn.invoiceDate')} value={doc.salesInvoice?.date ? pdfDateShort(doc.salesInvoice.date) : null} />
          </View>
        </PdfMetaRow>
        <PdfTable columns={columns(t)} rows={rows} />
        <PdfTotals rows={totalRows} grand={{ label: t('salesReturn.total'), value: pdfRpAuto(f.total) }} />
        {settled.length > 0 && !cancelled ? (
          <PdfSection title={t('salesReturn.settlement')}>
            {settled.map((line) => <Text key={line} style={S.para}>{line}</Text>)}
          </PdfSection>
        ) : null}
        {doc.reason || doc.notes ? (
          <PdfSection title={t('salesReturn.reason')}>
            {[doc.reason, doc.notes].filter(Boolean).map((line) => <Text key={line} style={S.para}>{line}</Text>)}
          </PdfSection>
        ) : null}
        <PdfSignatureBlock signatures={[{ label: t('common.approvedBy'), name: company.name }, { label: t('common.receivedBy'), name: doc.customer?.name }]} />
        <PdfFooter company={company.name} docRef={doc.returnNumber} />
      </Page>
    </Document>
  );
};

export default SalesReturnPDF;
