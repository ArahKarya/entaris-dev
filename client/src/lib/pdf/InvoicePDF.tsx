import React from 'react';
import {
  Document, Page, View, Text, StyleSheet, Font,
} from '@react-pdf/renderer';
import { C, BADGE, FOOTER_SPACE } from './theme';
import { pdfDate, pdfNum, pdfRp, pdfT, type PdfT } from './pdfFormat';
import { PdfFooter, PdfHeader, PdfSignatureBlock } from './kit';
import { splitShare } from '../invoiceDeductions';
import type { InvoiceTaxSummary } from '../invoiceTax';
import { formatPercentRate } from '@/lib/format';
import { regimeOn, type CompanyVatSettings } from '@/components/purchase/purchase-vat';

// Register fonts (Helvetica is built-in: no download needed)
Font.registerHyphenationCallback((word) => [word]);

// Color palette
const S = StyleSheet.create({
  page: {
    fontFamily: 'Helvetica',
    fontSize: 8.5,
    color: C.dark,
    paddingTop: 36,
    paddingBottom: FOOTER_SPACE,
    paddingHorizontal: 40,
    backgroundColor: C.white,
  },

  // Header
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 20 },
  companyBlock: { flexDirection: 'row', alignItems: 'center', flex: 1, gap: 12 },
  companyLogo: { width: 56, height: 56, objectFit: 'contain' as const },
  companyInfo: { flexDirection: 'column' as const, flex: 1 },
  companyName: { fontSize: 14, fontFamily: 'Helvetica-Bold', color: C.primary, marginBottom: 2 },
  companyMeta: { fontSize: 7.5, color: C.muted, lineHeight: 1.5 },
  invoiceBlock: { alignItems: 'flex-end', flexShrink: 0, marginLeft: 20 },
  invoiceTitle: { fontSize: 16, fontFamily: 'Helvetica-Bold', color: C.primary, letterSpacing: 1, marginBottom: 4 },
  invoiceNumber: { fontSize: 10, fontFamily: 'Helvetica-Bold', color: C.dark },
  statusPill: {
    marginTop: 5, paddingVertical: 3, paddingHorizontal: 10,
    borderRadius: 4, alignSelf: 'flex-end',
  },
  statusText: { fontSize: 7, fontFamily: 'Helvetica-Bold', letterSpacing: 0.8 },

  // Divider
  divider: { height: 1.5, backgroundColor: C.primary, marginBottom: 16 },
  dividerThin: { height: 0.5, backgroundColor: C.border, marginVertical: 8 },

  // Meta grid (date / bill-to)
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 18 },
  metaCol: { width: '48%' },
  metaLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: C.faint, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 4 },
  metaValue: { fontSize: 8.5, color: C.dark, lineHeight: 1.5 },
  metaBold: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: C.dark },
  metaGrid: { flexDirection: 'row', gap: 16 },
  metaItem: { flex: 1 },
  metaItemStacked: { flexShrink: 0 },
  metaItemLabel: { fontSize: 7, color: C.faint, marginBottom: 1 },
  metaItemValue: { fontSize: 8.5, fontFamily: 'Helvetica-Bold', color: C.dark },

  // Items table
  tableContainer: { marginBottom: 16 },
  tableHeader: { flexDirection: 'row', marginBottom: 6, borderTopWidth: 1, borderBottomWidth: 1, borderColor: C.primary, paddingVertical: 7, paddingHorizontal: 6 },
  tableHeaderText: { fontSize: 7.5, fontFamily: 'Helvetica-Bold', color: C.primary, letterSpacing: 0.5 },
  tableRow: { flexDirection: 'row', paddingVertical: 6, paddingHorizontal: 6, borderBottomWidth: 0.5, borderBottomColor: C.border },
  tableRowAlt: { backgroundColor: C.bgLight },
  tableCell: { fontSize: 8 },
  colNo:     { width: 22 },
  colDesc:   { flex: 1 },
  colQty:    { width: 42, textAlign: 'right' },
  colUnit:   { width: 36, textAlign: 'center' },
  colRate:   { width: 68, textAlign: 'right' },
  colDisc:   { width: 30, textAlign: 'right' },
  colTax:    { width: 30, textAlign: 'right' },
  colAmount: { width: 76, textAlign: 'right' },
  tableMono: { fontFamily: 'Helvetica', fontSize: 8 },

  // Summary section
  summaryRow: { flexDirection: 'row', justifyContent: 'flex-end', marginBottom: 2 },
  summaryRight: { width: 260, flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 6, paddingVertical: 2.5 },
  summaryLabel: { fontSize: 8, color: C.mid },
  summaryValue: { fontSize: 8, fontFamily: 'Helvetica', textAlign: 'right', flex: 1 },
  summaryTotalRow: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 4 },
  summaryTotal: { width: 260, flexDirection: 'row', justifyContent: 'space-between', borderTopWidth: 1.5, borderTopColor: C.primary, paddingHorizontal: 6, paddingVertical: 6 },
  summaryTotalLabel: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: C.primary },
  summaryTotalValue: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: C.primary, textAlign: 'right', flex: 1 },

  // Notes / Terms
  notesBox: { marginTop: 16, padding: 10, backgroundColor: C.bgLight, borderRadius: 4, borderWidth: 0.5, borderColor: C.border },
  notesLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: C.faint, letterSpacing: 0.8, marginBottom: 4 },
  notesText: { fontSize: 8, color: C.mid, lineHeight: 1.5 },

  // Signature area
  sigRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 28 },
  sigBox: { width: '30%', alignItems: 'center' },
  sigLine: { height: 0.5, backgroundColor: C.border, marginTop: 28, marginBottom: 4, width: '100%' },
  sigLabel: { fontSize: 7, color: C.muted, textAlign: 'center' },
  sigName: { fontSize: 8, fontFamily: 'Helvetica-Bold', color: C.dark, textAlign: 'center' },

  // Footer
  footer: { position: 'absolute', bottom: 20, left: 40, right: 40, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  footerText: { fontSize: 7, color: C.faint },
  footerLine: { height: 0.5, backgroundColor: C.border, marginBottom: 4 },
});

const idr = (n: number): string => pdfRp(n);
const tgl = (d: string | null | undefined): string => pdfDate(d);

export interface InvoicePDFItem {
  itemName: string;
  quantity: number | string;
  unit: string;
  rate: number | string;
  discount?: number | string;
  taxPct?: number | string;
  pphPct?: number | string;
  amount: number | string;
  description?: string | null;
  // Purchase-specific fields (raw material weighing flow)
  kualitas?: string | null;
  nomorMobil?: string | null;
  timbanganTruk?: number | string | null;
  refaksi?: number | string | null;
  timbanganDiterima?: number | string | null;
  potonganItem?: number | string | null;
}

export interface InvoiceFormatSettings {
  sales?: {
    bankAccounts?: string;
    footerNote?: string;
    showSignature?: boolean;
    signatureLabels?: string[];
  };
  purchase?: {
    footerNote?: string;
    showSignature?: boolean;
    signatureLabels?: string[];
  };
}

export interface PaymentSplitBreakdown {
  accountNumber: string;
  accountName: string;
  rootType: string;
  /** Cash/bank by the CASH role (invoice detail); a split off cash is a deduction. */
  isCash?: boolean;
  amount: number | string;
  notes?: string | null;
}
export interface PaymentBreakdown {
  paymentNumber: string;
  date: string;
  amount: number | string;
  referenceNo?: string | null;
  notes?: string | null;
  primaryAccount?: { accountNumber: string; name: string; rootType: string; isCash?: boolean } | null;
  splits: PaymentSplitBreakdown[];
  allocatedAmount: number | string;
  /** A Supplier credit from a price revision (negative): labelled as such, left out of the cash split. */
  isRevisionCredit?: boolean;
}

export interface InvoicePDFProps {
  type: 'sales' | 'purchase';
  invoiceNumber: string;
  date: string;
  dueDate?: string | null;
  terms?: string | null;
  status: string;
  notes?: string | null;
  customerRefNo?: string | null;
  taxPct?: number | string;
  /** Subtotal, PPN and PPh from the invoice detail response, the same figures as the tax report. */
  taxSummary: InvoiceTaxSummary;
  potongan?: number | string;
  biayaLain?: number | string;
  labelPotongan?: string | null;
  labelBiaya?: string | null;
  grandTotal: number | string;
  outstanding?: number | string;
  paidFromCash?: number | string;
  paidFromDeposit?: number | string;
  /** Settled by returns, with their numbers: no money moved. */
  paidFromReturns?: number | string;
  returnNumbers?: string[];
  /** Receivable adjustments (Tutup sisa): written off, not received. */
  paidFromAdjustment?: number | string;
  partyDepositBalance?: number | string;
  party: {
    name: string;
    address?: string | null;
    phone?: string | null;
    email?: string | null;
    taxId?: string | null;
  };
  items: InvoicePDFItem[];
  company: {
    name: string;
    address?: string | null;
    phone?: string | null;
    email?: string | null;
    taxId?: string | null;
    logoUrl?: string | null;
    vat?: CompanyVatSettings;
  };
  invoiceSettings?: InvoiceFormatSettings | null;
  // Payments allocated to this invoice (for the payment breakdown section).
  // When provided and non-empty, renders the per-payment / per-split breakdown
  // below the totals panel. Does not change grand_total — it is read-only info.
  payments?: PaymentBreakdown[];
}

const STATUS_KEYS = ['Draft', 'Submitted', 'PartiallyPaid', 'Paid', 'Overdue', 'Cancelled'] as const;
const statusLabel = (t: PdfT, status: string): string =>
  (STATUS_KEYS as readonly string[]).includes(status) ? t(`invoice.status.${status as (typeof STATUS_KEYS)[number]}`) : status;

// Status color
function statusStyle(status: string) {
  if (status === 'Paid') return { bg: C.greenLt, text: C.greenDk };
  if (status === 'PartiallyPaid') return { bg: BADGE.yellowLt, text: BADGE.yellowDk };
  if (status === 'Overdue') return { bg: C.redLt, text: C.redDk };
  if (status === 'Cancelled') return { bg: C.bgLight, text: C.muted };
  return { bg: C.bgLight, text: C.mid }; // Submitted / Draft
}

const InvoicePDF: React.FC<InvoicePDFProps> = (props) => {
  const {
    type, invoiceNumber, date, dueDate, terms, status, notes, customerRefNo,
    taxPct = 0, taxSummary, potongan = 0, biayaLain = 0,
    labelPotongan, labelBiaya, grandTotal,
    outstanding, paidFromCash, paidFromDeposit, paidFromReturns, returnNumbers, paidFromAdjustment, partyDepositBalance,
    party, items, company, invoiceSettings,
    payments,
  } = props;

  const t = pdfT();
  const isSales = type === 'sales';
  const title = isSales ? t('invoice.titleSales') : t('invoice.titlePurchase');
  const partyLabel = isSales ? t('invoice.partySales') : t('invoice.partyPurchase');

  const fmt = isSales ? invoiceSettings?.sales : invoiceSettings?.purchase;
  const showSignature = fmt?.showSignature !== false;
  const sigLabels = fmt?.signatureLabels?.length
    ? fmt.signatureLabels
    : [t('invoice.signatures.prepared'), t('invoice.signatures.approved'), t('invoice.signatures.received')];
  const footerNote = fmt?.footerNote || null;
  const bankAccounts = isSales ? (invoiceSettings?.sales?.bankAccounts || null) : null;

  const numTax   = Number(taxPct);
  const numPot   = Number(potongan);
  const numBiaya = Number(biayaLain);
  const numGT    = Number(grandTotal);

  const { subtotal, ppn: taxAmount, pph: pphAmount, perLine: hasPerItemTax } = taxSummary;
  const hasPerItemPph = items.some(i => Number(i.pphPct ?? 0) > 0);
  const showTax = taxAmount > 0;
  // A Non PKP company prints nothing about PPN on its sales Invoices.
  const showVatColumn = showTax || !isSales || regimeOn(company.vat, date.slice(0, 10)) !== 'NON_PKP';
  const showPph = pphAmount > 0;
  const showPot = numPot > 0;
  const showBiaya = numBiaya > 0;

  const pill = statusStyle(status);

  return (
    <Document>
      <Page size="A4" style={S.page}>

        {/* Header */}
        <PdfHeader
          company={company}
          title={title}
          number={invoiceNumber}
          dateLine={t('common.dateLine', { date: tgl(date) })}
          status={statusLabel(t, status)}
          statusColor={pill.text}
        />

        {/* Meta (date / party) */}
        <View style={S.metaRow}>
          {/* Left — party info */}
          <View style={S.metaCol}>
            <Text style={S.metaLabel}>{partyLabel}</Text>
            <Text style={S.metaBold}>{party.name}</Text>
            {party.address && <Text style={S.metaValue}>{party.address}</Text>}
            {party.phone   && <Text style={S.metaValue}>{t('common.phone', { phone: party.phone })}</Text>}
            {party.email   && <Text style={S.metaValue}>{party.email}</Text>}
            {party.taxId   && <Text style={S.metaValue}>{t('common.taxId', { taxId: party.taxId })}</Text>}
          </View>

          {/* Right — invoice details grid */}
          <View style={S.metaCol}>
            <Text style={S.metaLabel}>{t('invoice.infoTitle')}</Text>
            <View style={{ gap: 4 }}>
              <View style={S.metaGrid}>
                <View style={S.metaItem}>
                  <Text style={S.metaItemLabel}>{t('common.date')}</Text>
                  <Text style={S.metaItemValue}>{tgl(date)}</Text>
                </View>
                <View style={S.metaItem}>
                  <Text style={S.metaItemLabel}>{t('invoice.dueDate')}</Text>
                  <Text style={S.metaItemValue}>{tgl(dueDate)}</Text>
                </View>
              </View>
              {terms && (
                <View style={S.metaItemStacked}>
                  <Text style={S.metaItemLabel}>{t('invoice.terms')}</Text>
                  <Text style={S.metaItemValue}>{terms}</Text>
                </View>
              )}
              {customerRefNo && (
                <View style={S.metaItemStacked}>
                  <Text style={S.metaItemLabel}>{t('invoice.customerRef')}</Text>
                  <Text style={S.metaItemValue}>{customerRefNo}</Text>
                </View>
              )}
            </View>
          </View>
        </View>

        {/* Items table */}
        <View style={S.tableContainer}>
          {/* Table header */}
          <View style={S.tableHeader} fixed minPresenceAhead={44}>
            <Text style={[S.tableHeaderText, S.colNo]}>#</Text>
            <Text style={[S.tableHeaderText, S.colDesc]}>{t('invoice.columns.description')}</Text>
            <Text style={[S.tableHeaderText, S.colQty]}>{t('invoice.columns.qty')}</Text>
            <Text style={[S.tableHeaderText, S.colUnit]}>{t('invoice.columns.unit')}</Text>
            <Text style={[S.tableHeaderText, S.colRate]}>{t('invoice.columns.rate')}</Text>
            <Text style={[S.tableHeaderText, S.colDisc]}>{t('invoice.columns.discount')}</Text>
            {showVatColumn && <Text style={[S.tableHeaderText, S.colTax]}>{t('invoice.columns.vat')}</Text>}
            {hasPerItemPph && <Text style={[S.tableHeaderText, S.colTax]}>{t('invoice.columns.wht')}</Text>}
            <Text style={[S.tableHeaderText, S.colAmount]}>{t('invoice.columns.amount')}</Text>
          </View>

          {/* Table rows */}
          {items.map((item, idx) => (
            <View key={idx} style={[S.tableRow, idx % 2 === 1 ? S.tableRowAlt : {}]}>
              <Text style={[S.tableCell, S.colNo, { color: C.faint }]}>{idx + 1}</Text>
              <View style={S.colDesc}>
                <Text style={[S.tableCell, { fontFamily: 'Helvetica-Bold' }]}>{item.itemName}</Text>
                {item.description && (
                  <Text style={[S.tableCell, { color: C.muted, marginTop: 1 }]}>{item.description}</Text>
                )}
                {!isSales && (() => {
                  const parts: string[] = [];
                  if (item.nomorMobil) parts.push(t('invoice.weighing.vehicle', { value: item.nomorMobil }));
                  if (item.kualitas) parts.push(t('invoice.weighing.quality', { value: item.kualitas }));
                  const truk = Number(item.timbanganTruk ?? 0);
                  const refaksi = Number(item.refaksi ?? 0);
                  const diterima = Number(item.timbanganDiterima ?? 0);
                  if (truk > 0 || refaksi > 0) {
                    parts.push(t('invoice.weighing.scale', { gross: pdfNum(truk, 3), deduction: pdfNum(refaksi, 3), net: pdfNum(diterima, 3) }));
                  }
                  const pot = Number(item.potonganItem ?? 0);
                  if (pot > 0) parts.push(t('invoice.weighing.deduction', { value: idr(pot) }));
                  if (parts.length === 0) return null;
                  return (
                    <Text style={[S.tableCell, { color: C.muted, fontSize: 7, marginTop: 1 }]}>
                      {parts.join('  •  ')}
                    </Text>
                  );
                })()}
              </View>
              <Text style={[S.tableCell, S.tableMono, S.colQty]}>
                {pdfNum(Number(item.quantity), 3)}
              </Text>
              <Text style={[S.tableCell, S.colUnit, { color: C.mid }]}>{item.unit}</Text>
              <Text style={[S.tableCell, S.tableMono, S.colRate]}>
                {idr(Number(item.rate))}
              </Text>
              <Text style={[S.tableCell, S.tableMono, S.colDisc, { color: Number(item.discount) > 0 ? C.orange : C.faint }]}>
                {Number(item.discount) > 0 ? formatPercentRate(item.discount) : '—'}
              </Text>
              {showVatColumn && (
                <Text style={[S.tableCell, S.tableMono, S.colTax, { color: Number(item.taxPct) > 0 ? C.accent : C.faint }]}>
                  {Number(item.taxPct) > 0 ? formatPercentRate(item.taxPct) : '—'}
                </Text>
              )}
              {hasPerItemPph && (
                <Text style={[S.tableCell, S.tableMono, S.colTax, { color: Number(item.pphPct) > 0 ? C.orange : C.faint }]}>
                  {Number(item.pphPct) > 0 ? formatPercentRate(item.pphPct) : '—'}
                </Text>
              )}
              <Text style={[S.tableCell, S.tableMono, S.colAmount, { fontFamily: 'Helvetica-Bold' }]}>
                {idr(Number(item.amount))}
              </Text>
            </View>
          ))}
        </View>

        {/* Summary */}
        <View style={S.summaryRow}>
          <View style={{ width: 260 }}>
            <View style={[S.summaryRight, { borderTopWidth: 0.5, borderTopColor: C.border }]}>
              <Text style={S.summaryLabel}>{t('common.subtotal')}</Text>
              <Text style={S.summaryValue}>{idr(subtotal)}</Text>
            </View>
            {showTax && (
              <View style={S.summaryRight}>
                <Text style={S.summaryLabel}>{hasPerItemTax ? t('invoice.vatPerItem') : t('invoice.vatPct', { pct: pdfNum(numTax, 2) })}</Text>
                <Text style={S.summaryValue}>{idr(taxAmount)}</Text>
              </View>
            )}
            {showPph && (
              <View style={S.summaryRight}>
                <Text style={[S.summaryLabel, { color: C.orange }]}>{t('invoice.whtPerItem')}</Text>
                <Text style={[S.summaryValue, { color: C.orange }]}>({idr(pphAmount)})</Text>
              </View>
            )}
            {showPot && (
              <View style={S.summaryRight}>
                <Text style={[S.summaryLabel, { color: C.red }]}>
                  {labelPotongan || t('common.deduction')} (-)
                </Text>
                <Text style={[S.summaryValue, { color: C.red }]}>({idr(numPot)})</Text>
              </View>
            )}
            {showBiaya && (
              <View style={S.summaryRight}>
                <Text style={S.summaryLabel}>{labelBiaya || t('common.otherCosts')} (+)</Text>
                <Text style={S.summaryValue}>{idr(numBiaya)}</Text>
              </View>
            )}
          </View>
        </View>
        <View style={S.summaryTotalRow}>
          <View style={S.summaryTotal}>
            <Text style={S.summaryTotalLabel}>{t('common.totalUpper')}</Text>
            <Text style={S.summaryTotalValue}>{idr(numGT)}</Text>
          </View>
        </View>

        {/* Deductions from payment (commission/discount from non-cash splits) */}
        {(() => {
          if (!payments || payments.length === 0) return null;
          // Aggregate non-cash splits by account, each by the share of its payment on this invoice (E4-R13)
          const grouped = new Map<string, { label: string; accountNumber: string; total: number }>();
          for (const p of payments) {
            for (const s of p.splits ?? []) {
              const acc = s.accountNumber ?? '';
              if (s.isCash) continue; // skip cash/bank (CASH role)
              const amt = splitShare(Number(s.amount), Number(p.allocatedAmount), Number(p.amount));
              if (!(amt > 0)) continue;
              const existing = grouped.get(acc);
              if (existing) existing.total = Math.round((existing.total + amt) * 100) / 100;
              else grouped.set(acc, { label: s.accountName, accountNumber: acc, total: amt });
            }
          }
          if (grouped.size === 0) return null;
          const totalDeduction = Array.from(grouped.values()).reduce((s, g) => s + g.total, 0);
          const netTotal = numGT - totalDeduction;
          return (
            <View style={{ marginTop: 4 }}>
              {Array.from(grouped.values()).map((d) => (
                <View key={d.accountNumber} style={S.summaryRight}>
                  <Text style={[S.summaryLabel, { color: C.orange }]}>
                    {d.accountNumber} {d.label} (-)
                  </Text>
                  <Text style={[S.summaryValue, { color: C.orange }]}>({idr(d.total)})</Text>
                </View>
              ))}
              <View style={[S.summaryTotalRow, { marginTop: 2 }]}>
                <View style={[S.summaryTotal, { backgroundColor: C.amberLt, borderColor: BADGE.amberBorder }]}>
                  <Text style={[S.summaryTotalLabel, { color: BADGE.amberText }]}>{t('invoice.netTotal')}</Text>
                  <Text style={[S.summaryTotalValue, { color: C.amberDk }]}>{idr(netTotal)}</Text>
                </View>
              </View>
            </View>
          );
        })()}

        {/* Payment status */}
        {(() => {
          // A cancelled invoice is neither paid nor owed; its outstanding is 0 all the same.
          if (status === 'Cancelled') return null;
          const numOut = Number(outstanding ?? numGT);
          const numCash = Number(paidFromCash ?? 0);
          const numDep = Number(paidFromDeposit ?? 0);
          const numRet = Number(paidFromReturns ?? 0);
          const numAdj = Number(paidFromAdjustment ?? 0);
          const numBal = Number(partyDepositBalance ?? 0);
          const hasPaymentInfo = numCash > 0 || numDep > 0 || numRet > 0 || numAdj > 0 || numOut !== numGT || numBal > 0;
          if (!hasPaymentInfo) return null;
          return (
            <View style={{ marginTop: 8, paddingTop: 6, borderTopWidth: 0.5, borderTopColor: C.border }}>
              <Text style={{ fontSize: 8, fontWeight: 600, color: C.muted, marginBottom: 3 }}>{t('invoice.paymentStatus')}</Text>
              {numCash > 0 && (
                <View style={S.summaryRight}>
                  <Text style={S.summaryLabel}>{t('invoice.paidCash')}</Text>
                  <Text style={S.summaryValue}>{idr(numCash)}</Text>
                </View>
              )}
              {numDep > 0 && (
                <View style={S.summaryRight}>
                  <Text style={S.summaryLabel}>{t('invoice.paidDeposit')}</Text>
                  <Text style={S.summaryValue}>{idr(numDep)}</Text>
                </View>
              )}
              {numRet > 0 && (
                <View style={S.summaryRight}>
                  <Text style={S.summaryLabel}>{t('invoice.settledByReturn', { numbers: (returnNumbers ?? []).join(', ') }).trim()}</Text>
                  <Text style={S.summaryValue}>{idr(numRet)}</Text>
                </View>
              )}
              {numAdj > 0 && (
                <View style={S.summaryRight}>
                  <Text style={S.summaryLabel}>{t('invoice.arAdjustment')}</Text>
                  <Text style={S.summaryValue}>{idr(numAdj)}</Text>
                </View>
              )}
              <View style={S.summaryRight}>
                <Text style={[S.summaryLabel, { color: numOut > 0 ? C.red : C.greenDk, fontWeight: 600 }]}>
                  {numOut > 0 ? t('invoice.outstanding') : t('invoice.paidInFull')}
                </Text>
                <Text style={[S.summaryValue, { color: numOut > 0 ? C.red : C.greenDk, fontWeight: 600 }]}>
                  {idr(numOut)}
                </Text>
              </View>
              {numBal > 0 && (
                <View style={S.summaryRight}>
                  <Text style={[S.summaryLabel, { fontStyle: 'italic' }]}>{isSales ? t('invoice.depositBalanceCustomer') : t('invoice.depositBalanceSupplier')}</Text>
                  <Text style={[S.summaryValue, { fontStyle: 'italic' }]}>{idr(numBal)}</Text>
                </View>
              )}
            </View>
          );
        })()}

        {/* Payment breakdown (per payment and split) */}
        {payments && payments.length > 0 && (
          <View style={{ marginTop: 10, padding: 6, borderWidth: 0.5, borderColor: C.border, borderRadius: 3 }}>
            <Text style={{ fontSize: 8, fontWeight: 600, color: C.muted, marginBottom: 4, letterSpacing: 0.5 }}>
              {t('invoice.paymentBreakdown')}
            </Text>
            {payments.map((p, idx) => (
              <View key={idx} style={{ marginBottom: idx < payments.length - 1 ? 5 : 0, paddingBottom: idx < payments.length - 1 ? 4 : 0, borderBottomWidth: idx < payments.length - 1 ? 0.3 : 0, borderBottomColor: C.border }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 1 }}>
                  <Text style={{ fontSize: 7.5, fontWeight: 600, color: C.dark }}>
                    {tgl(p.date)} · {p.paymentNumber}
                    {p.referenceNo ? ` ${t('invoice.refShort', { ref: p.referenceNo })}` : ''}
                  </Text>
                  <Text style={{ fontSize: 7.5, fontWeight: 600, color: C.dark }}>{idr(Number(p.allocatedAmount))}</Text>
                </View>
                {p.isRevisionCredit ? (
                  <View style={{ paddingLeft: 8 }}>
                    <Text style={{ fontSize: 7, color: C.muted }}>• {t('invoice.revisionCredit')}</Text>
                  </View>
                ) : p.splits && p.splits.length > 0 ? (
                  p.splits.map((s, sidx) => (
                    <View key={sidx} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingLeft: 8 }}>
                      <Text style={{ fontSize: 7, color: C.muted }}>
                        • {s.accountNumber} {s.accountName}
                        {s.notes ? ` (${s.notes})` : ''}
                      </Text>
                      <Text style={{ fontSize: 7, color: C.muted }}>{idr(Number(s.amount))}</Text>
                    </View>
                  ))
                ) : p.primaryAccount ? (
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingLeft: 8 }}>
                    <Text style={{ fontSize: 7, color: C.muted }}>
                      • {p.primaryAccount.accountNumber} {p.primaryAccount.name}
                    </Text>
                    <Text style={{ fontSize: 7, color: C.muted }}>{idr(Number(p.amount))}</Text>
                  </View>
                ) : null}
              </View>
            ))}
            {/* Aggregate summary: cash vs non-cash */}
            {(() => {
              let cashTotal = 0;
              let nonCashTotal = 0;
              for (const p of payments) {
                if (p.isRevisionCredit) continue;
                if (p.splits && p.splits.length > 0) {
                  // Each split by the share of its payment on this invoice (E4-R13).
                  for (const s of p.splits) {
                    const amt = splitShare(Number(s.amount), Number(p.allocatedAmount), Number(p.amount));
                    if (s.isCash) cashTotal += amt;
                    else nonCashTotal += amt;
                  }
                } else {
                  const isCashLike = p.primaryAccount?.isCash;
                  const amt = Number(p.allocatedAmount);
                  if (isCashLike) cashTotal += amt;
                  else nonCashTotal += amt;
                }
              }
              if (nonCashTotal < 0.01) return null;
              return (
                <View style={{ marginTop: 4, paddingTop: 3, borderTopWidth: 0.3, borderTopColor: C.border }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 7.5, color: C.muted }}>{t('invoice.receivedCash')}</Text>
                    <Text style={{ fontSize: 7.5, color: C.muted }}>{idr(cashTotal)}</Text>
                  </View>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 7.5, color: C.muted }}>{t('invoice.otherAllocation')}</Text>
                    <Text style={{ fontSize: 7.5, color: C.muted }}>{idr(nonCashTotal)}</Text>
                  </View>
                </View>
              );
            })()}
          </View>
        )}

        {/* Bank accounts (sales only) */}
        {bankAccounts && (
          <View style={S.notesBox}>
            <Text style={S.notesLabel}>{t('invoice.paymentInfo')}</Text>
            <Text style={S.notesText}>{bankAccounts}</Text>
          </View>
        )}

        {/* Notes */}
        {notes && (
          <View style={S.notesBox}>
            <Text style={S.notesLabel}>{t('common.notesUpper')}</Text>
            <Text style={S.notesText}>{notes}</Text>
          </View>
        )}

        {/* Footer note */}
        {footerNote && (
          <View style={{ marginTop: 8 }}>
            <Text style={{ fontSize: 7.5, color: C.muted, lineHeight: 1.5 }}>{footerNote}</Text>
          </View>
        )}

        {/* Signature */}
        {showSignature && <PdfSignatureBlock signatures={sigLabels.map((label) => ({ label }))} />}

        <PdfFooter company={company.name} docRef={invoiceNumber} paddingHorizontal={40} />

      </Page>
    </Document>
  );
};

export default InvoicePDF;
