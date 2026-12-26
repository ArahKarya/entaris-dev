/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads are untyped (same as the legacy drawer) */
/**
 * Builds the InvoicePDF element for InvoiceDetailDrawer. Kept as a plain
 * function (not a component) so `pdf()` / PDFDownloadLink still receive the
 * <Document> root element directly.
 */
import InvoicePDF from '../../lib/pdf/InvoicePDF';
import type { CompanyPDF } from '../../lib/pdf/useCompanyPDF';

export interface InvoicePdfArgs {
  type: 'sales' | 'purchase';
  invoice: any;
  party: any;
  items: any[];
  company: CompanyPDF;
  outstanding: number;
  /** Net of the active payment allocations. */
  paidFromCash: number;
  paidFromDeposit: number;
  /** Part settled by active returns: no money came in or went out for it. */
  paidFromReturns: number;
  /** Numbers of the returns counted in `paidFromReturns`. */
  returnNumbers: string[];
  /** Sales only: active receivable adjustments (Tutup sisa), written off, not received. */
  paidFromAdjustment: number;
  partyDepositBalance: number;
  paymentBreakdown: any[];
}

export interface InvoiceReturn {
  id: string;
  number: string;
  date: string;
  /** What the return took off the invoice's outstanding; the rest became a credit. */
  amount: number;
  isCancelled: boolean;
}

/** Returns of the detail payload that lowered the outstanding, cancelled ones included. */
export function invoiceReturns(type: 'sales' | 'purchase', invoice: any): InvoiceReturn[] {
  const rows: any[] = (type === 'sales' ? invoice?.salesReturns : invoice?.purchaseReturns) ?? [];
  return rows
    .map((r) => ({
      id: r.id,
      number: r.returnNumber,
      date: r.date,
      amount: Number((type === 'sales' ? r.arReducedAmount : r.apReducedAmount) ?? 0),
      isCancelled: r.status === 'Cancelled',
    }))
    .filter((r) => r.amount > 0);
}

/**
 * Turunan angka PDF dari payload GET detail invoice (satu sumber untuk drawer UI DAN render server).
 * Sebelumnya tersebar di InvoiceDetailDrawer; dipindah agar PDF agen identik dengan tombol PDF.
 */
export function deriveInvoicePdfArgs(
  type: 'sales' | 'purchase',
  invoice: any,
): Omit<InvoicePdfArgs, 'company'> {
  const isSales = type === 'sales';
  const party = isSales ? invoice?.customer : invoice?.supplier;
  const items: any[] = invoice?.items ?? [];
  const outstanding = Number(invoice?.outstanding ?? 0);
  const allocations: any[] = invoice?.paymentAllocations ?? [];
  const depositApplications: any[] = invoice?.depositApplications ?? [];
  // Hanya alokasi yang pembayarannya tidak dibatalkan.
  const paymentBreakdown = allocations
    .filter((a: any) => a.payment && a.payment.status !== 'Cancelled')
    .map((a: any) => ({
      paymentNumber: a.payment.paymentNumber,
      date: a.payment.date,
      amount: a.payment.amount,
      allocatedAmount: a.allocatedAmount,
      isRevisionCredit: Boolean(a.isRevisionCredit),
      referenceNo: a.payment.referenceNo ?? null,
      notes: a.payment.notes ?? null,
      primaryAccount: a.payment.account
        ? {
            accountNumber: a.payment.account.accountNumber,
            name: a.payment.account.name,
            rootType: a.payment.account.rootType,
            isCash: a.payment.account.isCash,
          }
        : null,
      splits: (a.payment.splits ?? []).map((sp: any) => ({
        accountNumber: sp.account.accountNumber,
        accountName: sp.account.name,
        rootType: sp.account.rootType,
        isCash: sp.account.isCash,
        amount: sp.amount,
        notes: sp.notes ?? null,
      })),
    }));
  const paidFromDeposit = depositApplications
    .filter((a: any) => !a.isCancelled)
    .reduce((sum: number, a: any) => sum + Number(a.appliedAmount ?? 0), 0);
  const paidFromAdjustment = ((invoice?.arAdjustments ?? []) as any[])
    .filter((a: any) => a.status !== 'Cancelled')
    .reduce((sum: number, a: any) => sum + Number(a.amount ?? 0), 0);
  // Taken from the payments, not from what is left of the total: returns and a cancelled Invoice also
  // lower the outstanding without any money moving.
  const paidFromCash = Math.max(0, paymentBreakdown.reduce((sum: number, p: any) => sum + Number(p.allocatedAmount ?? 0), 0));
  const settlingReturns = invoiceReturns(type, invoice).filter((r) => !r.isCancelled);
  const paidFromReturns = settlingReturns.reduce((sum, r) => sum + r.amount, 0);
  const returnNumbers = settlingReturns.map((r) => r.number);
  const partyDepositBalance = Number((isSales ? party?.customerDepositBalance : party?.depositBalance) ?? 0);
  return { type, invoice, party, items, outstanding, paidFromCash, paidFromDeposit, paidFromReturns, returnNumbers, paidFromAdjustment, partyDepositBalance, paymentBreakdown };
}

export function buildInvoicePdf({
  type,
  invoice,
  party,
  items,
  company,
  outstanding,
  paidFromCash,
  paidFromDeposit,
  paidFromReturns,
  returnNumbers,
  paidFromAdjustment,
  partyDepositBalance,
  paymentBreakdown,
}: InvoicePdfArgs) {
  return (
    <InvoicePDF
      type={type}
      invoiceNumber={invoice.invoiceNumber}
      date={invoice.date}
      dueDate={invoice.dueDate}
      terms={invoice.terms}
      customerRefNo={invoice.customerRefNo}
      status={invoice.status}
      notes={invoice.notes}
      taxPct={invoice.taxPct ?? 0}
      taxSummary={invoice.taxSummary}
      potongan={invoice.potongan ?? 0}
      biayaLain={invoice.biayaLain ?? 0}
      labelPotongan={invoice.labelPotongan}
      labelBiaya={invoice.labelBiaya}
      grandTotal={invoice.grandTotal}
      outstanding={outstanding}
      paidFromCash={paidFromCash}
      paidFromDeposit={paidFromDeposit}
      paidFromReturns={paidFromReturns}
      returnNumbers={returnNumbers}
      paidFromAdjustment={paidFromAdjustment}
      partyDepositBalance={partyDepositBalance}
      party={{
        name: party?.name ?? '—',
        address: party?.address,
        phone: party?.phone,
        email: party?.email,
        taxId: party?.taxId,
      }}
      items={items.map((it: any) => ({
        itemName: it.itemName,
        quantity: it.quantity,
        unit: it.unit,
        rate: it.rate,
        discount: it.discount ?? 0,
        taxPct: it.taxPct ?? 0,
        pphPct: it.pphPct ?? 0,
        amount: it.amount,
        description: it.description,
        kualitas: it.kualitas,
        nomorMobil: it.nomorMobil,
        timbanganTruk: it.timbanganTruk,
        refaksi: it.refaksi,
        timbanganDiterima: it.timbanganDiterima,
        potonganItem: it.potonganItem,
      }))}
      company={company}
      invoiceSettings={company.invoiceSettings}
      payments={paymentBreakdown}
    />
  );
}
