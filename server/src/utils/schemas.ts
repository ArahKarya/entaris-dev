import Decimal from 'decimal.js';
import { z } from 'zod';
import { dateOrder } from './dateOrder';
import { LanguageSchema } from './language';
import { headerPotonganMismatch } from '../services/purchaseInvoiceCalc';
import {
  PI_DUPLICATE_RECEIPT_LINE_MESSAGE,
  PI_RECEIPT_QTY_TOO_SMALL_MESSAGE,
  receiptLineQtyRoundsToZero,
  repeatedReceiptLineIds,
} from '../services/purchaseBilling';

// Rupiah only (E2-R7, E8-R12 stage 1): the books, the company settings and payment requests hold
// IDR only. A currency field accepts 'IDR' in any case (trimmed and upper-cased) or nothing; any
// other code is rejected with the field's own message instead of being dropped silently.
export const RUPIAH = 'IDR';
const rupiahOnly = (message: string) =>
  z.string({ message }).trim().toUpperCase().pipe(z.enum([RUPIAH], { message }));

// Chart of Accounts
const AccountTypeEnum = z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'], {
  message: "Tipe akun harus salah satu dari: ASSET, LIABILITY, EQUITY, REVENUE, EXPENSE",
});
// Report attributes (E2-R22): null = inherit from the parent; the fit with the root type is checked
// in services/coa/accountRules.ts. The literal lists keep the AIRA catalog's static extraction
// working; a unit test holds them equal to REPORT_GROUPS / CASH_FLOW_CATEGORIES (services/coa/reportAttributes.ts).
export const ReportGroupEnum = z.enum([
  'CURRENT_ASSET', 'NON_CURRENT_ASSET', 'CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY', 'EQUITY', 'REVENUE',
  'COGS', 'OPERATING_EXPENSE', 'OTHER_INCOME', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX',
], { message: 'Kelompok laporan tidak dikenal.' });
export const CashFlowCategoryEnum = z.enum(['CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'], {
  message: 'Kategori arus kas tidak dikenal.',
});

export const CreateAccountSchema = z.object({
  accountNumber: z.string().trim().min(1, 'Nomor akun wajib diisi.'),
  name: z.string().min(1, 'Nama akun wajib diisi.'),
  accountType: AccountTypeEnum.optional(),
  rootType: AccountTypeEnum.optional(),
  parentId: z.string().nullable().optional(),
  isGroup: z.boolean().optional(),
  currency: rupiahOnly('Pembukuan hanya rupiah: mata uang akun harus IDR.').optional(),
  // Admin only: map the new account to the CASH role in the same transaction (E2-R19).
  mapAsCash: z.boolean().optional(),
  reportGroup: ReportGroupEnum.nullable().optional(),
  cashFlowCategory: CashFlowCategoryEnum.nullable().optional(),
});

// Root type, account type and parent are fixed by the number and the parent at creation and never
// edited afterwards (E2-R6); a body that carries them is stripped.
export const UpdateAccountSchema = z.object({
  accountNumber: z.string().trim().min(1, 'Nomor akun wajib diisi.').optional(),
  name: z.string().min(1, 'Nama akun wajib diisi.').optional(),
  isGroup: z.boolean().optional(),
  currency: rupiahOnly('Pembukuan hanya rupiah: mata uang akun harus IDR.').optional(),
  isActive: z.boolean().optional(),
  reportGroup: ReportGroupEnum.nullable().optional(),
  cashFlowCategory: CashFlowCategoryEnum.nullable().optional(),
});

// Cancel reason: optional on every cancel that keeps a trail (cancel_reason on the document or
// on the journals it voids); the client does not ask for one yet.
export const CancelReasonSchema = z.object({
  reason: z.string().trim().max(500, 'Alasan pembatalan maksimal 500 karakter.').nullable().optional(),
});

// Close the small remainder of a sales invoice (E4-R15, services/arAdjustment.ts). The amount is the
// outstanding read under lock; `amount`, when sent, only has to match it.
export const CloseInvoiceRemainderSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal penyesuaian harus berformat YYYY-MM-DD.').optional(),
  amount: z.coerce.number().positive('Jumlah sisa harus lebih dari 0.').optional(),
  reason: z.string().trim().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
});

// Journal Entry. Shape only: amounts stay as sent (number or plain numeric string) and are checked
// by the one line validator (utils/journalLineRules.ts: Decimal, no negatives, at most 2 decimals,
// one side per line, balanced), so the schema never rounds or re-checks them.
const JournalAmountSchema = z
  .union([z.number(), z.string()], { error: 'Jumlah harus berupa angka.' })
  .nullable()
  .optional();

const JournalItemSchema = z.object({
  accountId: z.string().min(1, 'Akun wajib dipilih.'),
  debit: JournalAmountSchema,
  credit: JournalAmountSchema,
  partyId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});

export const CreateJournalSchema = z.object({
  date: z
    .string()
    .min(1, 'Tanggal wajib diisi.')
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
    .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Format tanggal harus YYYY-MM-DD.'),
  narration: z.string().min(1, 'Keterangan wajib diisi.'),
  items: z.array(JournalItemSchema).min(2, 'Jurnal minimal memiliki 2 baris bernilai.'),
  // Why a person posts to a control account or to 3.2, and the closed year a 3.2 line corrects.
  controlReason: z.string().trim().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
  originFiscalYearId: z.string().uuid('Tahun koreksi tidak valid.').nullable().optional(),
});
export type CreateJournalInput = z.infer<typeof CreateJournalSchema>;

// VAT: status of an item or service, and what happens to the input VAT of a purchase line (services/vat/).
const VatStatusField = z.enum(['TAXABLE', 'EXEMPT', 'NOT_TAXABLE'], { message: 'Status PPN harus TAXABLE, EXEMPT, atau NOT_TAXABLE.' }).nullable().optional();
export const VatTreatmentField = z.enum(['CREDITABLE', 'NON_CREDITABLE', 'SHARED'], { message: 'Perlakuan PPN harus CREDITABLE, NON_CREDITABLE, atau SHARED.' }).nullable().optional();

// Sales Invoice
const InvoiceItemSchema = z.object({
  itemName: z.string().min(1, 'Nama item wajib diisi.'),
  itemType: z.enum(['product', 'service']).optional().default('product'),
  inventoryItemId: z.string().uuid().nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),  // multi-warehouse: source for SI, destination for PI
  serviceItemId: z.string().uuid().nullable().optional(),
  accountId: z.string().uuid().nullable().optional(),
  quantity: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  unit: z.string().nullable().optional(),
  rate: z.coerce.number().min(0, 'Harga tidak boleh negatif.'),
  discount: z.coerce.number().min(0).max(100).optional().default(0), // persen diskon per baris
  // PPN % per baris. No default: left out, the rate follows the item (services/vat/lineRate.ts); 0 stays 0.
  taxPct: z.coerce.number().min(0).max(100).optional(),
  pphPct: z.coerce.number().min(0).max(100).optional().default(0),   // PPh % per baris
  description: z.string().nullable().optional(),
  // From-DO line: skip stock-out (DO already did); COGS is the value of the DO movement.
  deliveryOrderItemId: z.string().uuid().nullable().optional(),
  // Batch picker: the stock-out links to this inbound batch and copies its
  // unit_cost_loaded onto the sales line for loaded-margin reports.
  sourceMovementId: z.string().uuid().nullable().optional(),
});

export const CreateSalesInvoiceSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().min(1, 'Customer wajib dipilih.'),
  items: z.array(InvoiceItemSchema).min(1, 'Minimal satu item.'),
  dueDate: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  customerRefNo: z.string().max(100).nullable().optional(),    // No. PO / Penawaran pelanggan
  taxPct: z.coerce.number().min(0).max(100).optional().default(0),    // PPN %
  potongan: z.coerce.number().min(0).optional().default(0),           // potongan amount
  biayaLain: z.coerce.number().optional().default(0),          // biaya tambahan (boleh negatif = potongan)
  labelPotongan: z.string().nullable().optional(),
  labelBiaya: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
  allowNegativeStock: z.boolean().optional().default(false),
  // The consignment return note (Pengembalian Titipan) this processing fee belongs to; reference only.
  consignmentReturnId: z.string().uuid('Surat Jalan titipan tidak valid.').nullable().optional(),
});

// Retur Penjualan (Sales Return)
// Klien hanya mengirim baris invoice yang diretur + qty + flag restock. Harga,
// cost HPP, dan akun diturunkan server dari baris invoice asal (tidak dipercaya
// dari klien) untuk mencegah manipulasi nilai.
// One source, an Invoice or a Surat Jalan of which the returned quantity is not billed yet, like a purchase return.
export const SalesReturnItemSchema = z.object({
  salesInvoiceItemId: z.string().min(1, 'Baris invoice wajib dipilih.').nullable().optional(),
  deliveryOrderItemId: z.string().min(1).nullable().optional(),
  quantity: z.coerce.number().positive('Qty retur harus > 0.'),
  restock: z.boolean().optional().default(true),
  // Opsional override gudang tujuan masuk-stok; default = gudang baris invoice.
  warehouseId: z.string().nullable().optional(),
}).refine((l) => !l.salesInvoiceItemId !== !l.deliveryOrderItemId, {
  message: 'Setiap baris retur merujuk tepat satu baris: baris Invoice atau baris Surat Jalan.',
});

export const CreateSalesReturnSchema = z.object({
  salesInvoiceId: z.string().min(1, 'Invoice penjualan wajib dipilih.').nullable().optional(),
  deliveryOrderId: z.string().min(1).nullable().optional(),
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  items: z.array(SalesReturnItemSchema).min(1, 'Minimal satu baris retur.'),
  reason: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  // Number of the buyer's own return note (Nota Retur).
  buyerNoteNumber: z.string().trim().max(100, 'Nomor nota retur maksimal 100 karakter.').nullable().optional(),
}).refine((r) => !r.salesInvoiceId !== !r.deliveryOrderId, {
  message: 'Retur merujuk tepat satu dokumen: Invoice Penjualan atau Surat Jalan.',
}).refine((r) => r.items.every((l) => !l.salesInvoiceItemId === !r.salesInvoiceId), {
  message: 'Baris retur harus berasal dari dokumen yang diretur.', path: ['items'],
});

// Retur Pembelian (purchase return, E5-R15): one source, an invoice or an STT (owner decision #18).
// The client sends only the source lines and quantities in the stock unit; values come from the
// source under its locks (services/purchaseReturnSubmit.ts), which also checks one source only.
export const PurchaseReturnItemSchema = z.object({
  purchaseInvoiceItemId: z.string().min(1).nullable().optional(),
  goodsReceiptItemId: z.string().min(1).nullable().optional(),
  quantity: z.coerce.number().positive('Qty retur harus > 0.'),
}).refine((l) => !!l.purchaseInvoiceItemId !== !!l.goodsReceiptItemId, {
  message: 'Setiap baris retur merujuk tepat satu baris: baris Invoice atau baris STT.',
});

export const CreatePurchaseReturnSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.'),
  purchaseInvoiceId: z.string().min(1).nullable().optional(),
  goodsReceiptId: z.string().min(1).nullable().optional(),
  items: z.array(PurchaseReturnItemSchema).min(1, 'Minimal satu baris retur.'),
  reason: z.string().trim().max(500, 'Alasan retur maksimal 500 karakter.').nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

// Quotation
// Non-binding offer document. No GL impact until converted to a Sales Invoice.
// Items mirror InvoiceItemSchema (product/service, qty, rate, discount, tax/pph).
const QuotationFields = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  validUntil: z.string().min(1, 'Tanggal berlaku-sampai wajib diisi.'),
  partyId: z.string().min(1, 'Customer wajib dipilih.'),
  items: z.array(InvoiceItemSchema).min(1, 'Minimal satu item.'),
  notes: z.string().nullable().optional(),
  potongan: z.coerce.number().min(0).optional().default(0),
  biayaLain: z.coerce.number().optional().default(0),
  labelPotongan: z.string().nullable().optional(),
  labelBiaya: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
});
const QUOTATION_VALID_UNTIL = { message: 'Tanggal berlaku-sampai harus sama dengan atau setelah tanggal penawaran.', path: ['validUntil'] };
const validUntilAfterDate = (data: { validUntil: string; date: string }) => new Date(data.validUntil) >= new Date(data.date);

/** `inquiryId`: made from an inquiry; the Customer may then be left out (services/quotationInquiry.ts). */
export const CreateQuotationSchema = QuotationFields.extend({
  partyId: z.string().nullable().optional(),
  inquiryId: z.string().min(1).nullable().optional(),
})
  .refine((data) => !!data.partyId || !!data.inquiryId, { message: 'Customer wajib dipilih.', path: ['partyId'] })
  .refine(validUntilAfterDate, QUOTATION_VALID_UNTIL);

export const UpdateQuotationSchema = QuotationFields.refine(validUntilAfterDate, QUOTATION_VALID_UNTIL);

// Proforma Invoice — tagihan awal (mis. DP) dari Quotation / Sales Order. Tanpa efek stok/GL/piutang.
export const CreateProformaSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  validUntil: z.string().min(1, 'Tanggal berlaku-sampai wajib diisi.'),
  partyId: z.string().min(1, 'Customer wajib dipilih.'),
  customerRefNo: z.string().max(100).nullable().optional(),
  quotationId: z.string().nullable().optional(),
  salesOrderId: z.string().nullable().optional(),
  items: z.array(InvoiceItemSchema).min(1, 'Minimal satu item.'),
  notes: z.string().nullable().optional(),
  potongan: z.coerce.number().min(0).optional().default(0),
  biayaLain: z.coerce.number().optional().default(0),
  labelPotongan: z.string().nullable().optional(),
  labelBiaya: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
  // Jumlah DP yang diminta; kosong = tagih penuh grandTotal.
  requestedAmount: z.coerce.number().positive('Jumlah tagihan harus lebih dari 0.').nullable().optional(),
}).refine(
  (data) => new Date(data.validUntil) >= new Date(data.date),
  { message: 'Tanggal berlaku-sampai harus sama dengan atau setelah tanggal proforma.', path: ['validUntil'] },
);

export const UpdateProformaSchema = CreateProformaSchema;

// Sales Order — komitmen jual sebelum DO+Invoice. Schema mirror Quotation
// tapi tanpa validUntil/terms (yang specific ke penawaran). Inventory/service
// line dibedakan via inventoryItemId (null = non-inventory misc charge).
const SOItemSchema = z.object({
  inventoryItemId: z.string().nullable().optional(),
  itemName: z.string().min(1),
  quantity: z.coerce.number().positive(),
  unit: z.string().min(1),
  rate: z.coerce.number().min(0),
  discount: z.coerce.number().min(0).max(100).default(0),
  // No default: a line without it keeps the PPh it has (services/salesOrderPph.ts).
  pphPct: z.coerce.number().min(0).max(100).nullable().optional(),
  // PPN % of the line; left out, the line follows the order's taxPct.
  taxPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').nullable().optional(),
  // Ignored: the server computes the line amount (routes/salesOrders.ts, E4-R12). Still accepted so
  // older clients and AIRA calls that send it are not refused.
  amount: z.coerce.number().min(0).optional(),
  description: z.string().nullable().optional(),
});

export const CreateSalesOrderSchema = z.object({
  date: z.string().min(1),
  expectedDelivery: z.string().nullable().optional(),
  partyId: z.string().min(1),
  customerRefNo: z.string().nullable().optional(),
  quotationId: z.string().nullable().optional(),
  items: z.array(SOItemSchema).min(1),
  notes: z.string().nullable().optional(),
  potongan: z.coerce.number().min(0).optional().default(0),
  biayaLain: z.coerce.number().optional().default(0),
  // No default: left out, the lines follow their items.
  taxPct: z.coerce.number().min(0).max(100).optional(),
}).superRefine(dateOrder('salesOrderDelivery', 'date', 'expectedDelivery'));

export const UpdateSalesOrderSchema = CreateSalesOrderSchema;

export const GenerateDOFromSOSchema = z.object({
  date: z.string().min(1),
  nomorMobil: z.string().nullable().optional(),
  driverName: z.string().nullable().optional(),
  recipientName: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  allowNegativeStock: z.boolean().optional().default(false),
  negativeStockReason: z.string().max(500).nullable().optional(),
  temporaryNoteIds: z.array(z.string()).optional(),
  items: z.array(z.object({
    salesOrderItemId: z.string().min(1),
    quantity: z.coerce.number().positive(),
    warehouseId: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
  })).min(1),
});

export const RejectQuotationSchema = z.object({
  reason: z.string().min(5, 'Alasan minimal 5 karakter.').max(500),
});

export const ConvertQuotationSchema = z.object({
  dueDate: z.string().nullable().optional(),
  allowNegativeStock: z.boolean().optional().default(false),
}).optional();

// Inquiry
// Customer/prospect lead. Captured before a Quotation is issued.
const InquiryItemInputSchema = z.object({
  itemName: z.string().min(1, 'Nama item wajib diisi.'),
  quantity: z.coerce.number().nonnegative().nullable().optional(),
  unit: z.string().nullable().optional(),
  estimatedPrice: z.coerce.number().nonnegative().nullable().optional(),
  description: z.string().nullable().optional(),
});

const InquiryChannelEnum = z.enum(['WhatsApp', 'Telepon', 'Email', 'WalkIn', 'Referral', 'Lainnya']);
const InquiryStatusEnum = z.enum(['Baru', 'Diproses', 'Dikonversi', 'Hilang', 'Ditutup']);

export const CreateInquirySchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  channel: InquiryChannelEnum.optional().default('Lainnya'),
  partyId: z.string().min(1).nullable().optional(),
  prospectName: z.string().min(1, 'Nama prospek/customer wajib diisi.').max(200),
  prospectPhone: z.string().max(50).nullable().optional(),
  prospectEmail: z.string().email('Format email tidak valid.').or(z.literal('')).nullable().optional(),
  itemsMode: z.enum(['freetext', 'structured']).optional().default('freetext'),
  itemsText: z.string().nullable().optional(),
  items: z.array(InquiryItemInputSchema).optional().default([]),
  notes: z.string().nullable().optional(),
  followUpDate: z.string().nullable().optional(),
  // CRM: PIC sales. Absent on create = the creator; absent on update = unchanged.
  salesOwnerId: z.string().uuid('PIC sales tidak valid.').nullable().optional(),
}).refine(
  (data) =>
    data.itemsMode !== 'structured' || (data.items && data.items.length > 0) || !!data.itemsText,
  { message: 'Pertanyaan Customer harus berisi barang atau teks permintaan.', path: ['items'] },
);

export const UpdateInquirySchema = CreateInquirySchema;

export const InquiryStatusUpdateSchema = z.object({
  status: InquiryStatusEnum,
  lossReason: z.string().max(500).nullable().optional(),
});

// Purchase Invoice
// Extends generic InvoiceItemSchema with raw-material weigh & quality fields.
// `quantity` remains the source of truth for stock movement, but the service
// layer will set quantity := timbanganDiterima when the latter is provided.
const PurchaseInvoiceItemSchema = InvoiceItemSchema.extend({
  // Override base: rate boleh negatif untuk baris jasa/biaya yang mengurangi tagihan
  // (mis. potongan jasa angkutan vendor pakai armada perusahaan).
  rate: z.coerce.number(),
  kualitas: z.string().nullable().optional(),
  refaksi: z.coerce.number().min(0).nullable().optional(),
  timbanganTruk: z.coerce.number().min(0).nullable().optional(),
  timbanganDiterima: z.coerce.number().positive().nullable().optional(),
  nomorMobil: z.string().nullable().optional(),
  potonganItem: z.coerce.number().min(0).optional().default(0),
  // Link ke baris STT/BPB. Kalau di-set: stok TIDAK dibuat ulang oleh PI
  // (STT yang sudah create). PI hanya post AP + variance harga.
  goodsReceiptItemId: z.string().uuid().nullable().optional(),
  // E5-R12: partial or final billing of the linked STT line; empty = final (owner decision #13).
  // Ignored on a line without goodsReceiptItemId.
  billingMode: z.enum(['partial', 'final']).nullable().optional(),
  // E5-R10: a line without item and STT that is landed cost (spread over the STT lines) rather
  // than posted to its own accountId. Accepted, not yet used by the submit (7.7a2).
  isLandedCost: z.boolean().optional(),
  // E5-R14: STT lines of any Supplier a landed-cost line is spread over instead of the invoice's own
  // STT lines (services/purchaseLandedTargets.ts), weighed by landedBasis (DPP when left out).
  landedTargets: z.array(z.object({ goodsReceiptItemId: z.string().uuid() })).max(200, 'Maksimal 200 STT tujuan.').nullable().optional(),
  landedBasis: z.enum(['DPP', 'QTY']).nullable().optional(),
  // Needed at a PKP company when the line carries PPN (services/vat/inputVat.ts).
  vatTreatment: VatTreatmentField,
});

// Without the header-potongan rule: the repair script reads old queued payloads with it.
export const CreatePurchaseInvoiceBaseSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().min(1, 'Supplier wajib dipilih.'),
  items: z.array(PurchaseInvoiceItemSchema).min(1, 'Minimal satu item.'),
  dueDate: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
  taxPct: z.coerce.number().min(0).max(100).optional().default(0),
  biayaLain: z.coerce.number().optional().default(0),  // boleh negatif (potongan tagihan)
  // E5-R10: the account of biayaLain when it is not landed cost. Accepted, not yet used by the submit (7.7a2).
  biayaLainAccountId: z.string().uuid().nullable().optional(),
  // `potongan` at header level is a derived cache (SUM items.potonganItem).
  // Accept it for backward compat but the service layer recomputes from items.
  potongan: z.coerce.number().min(0).optional().default(0),
  // E5-R11: why the invoice may be above the PO price tolerance or bill a PO line past its quantity
  // (>= 10 characters when it matters; services/purchaseInvoiceMatch.ts). Ignored when a queued
  // invoice is approved: the approval note is the reason then.
  matchOverrideReason: z.string().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
});

// A header potongan that disagrees with the lines is refused rather than silently dropped, so
// the approval queue, the dialog and the posted invoice show the same total.
export const CreatePurchaseInvoiceSchema = CreatePurchaseInvoiceBaseSchema.superRefine((data, ctx) => {
  if (headerPotonganMismatch(data)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Potongan header harus sama dengan jumlah potongan per baris. Isi potongan di baris item.',
      path: ['potongan'],
    });
  }
  const repeated = new Set(repeatedReceiptLineIds(data.items));
  data.items.forEach((item, i) => {
    if (item.goodsReceiptItemId && repeated.has(item.goodsReceiptItemId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: PI_DUPLICATE_RECEIPT_LINE_MESSAGE, path: ['items', i, 'goodsReceiptItemId'] });
    }
    if ((item.landedTargets?.length ?? 0) > 0 && !item.isLandedCost) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'STT tujuan hanya untuk baris biaya perolehan.', path: ['items', i, 'landedTargets'] });
    }
    if (item.landedBasis && (item.landedTargets?.length ?? 0) === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Dasar pembagian hanya untuk baris biaya perolehan yang memilih STT tujuan.', path: ['items', i, 'landedBasis'] });
    }
    if (receiptLineQtyRoundsToZero(item)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: PI_RECEIPT_QTY_TOO_SMALL_MESSAGE, path: ['items', i, 'quantity'] });
    }
  });
});

// Payment
const AllocationSchema = z.object({
  invoiceType: z.enum(['SalesInvoice', 'PurchaseInvoice']),
  invoiceId: z.string().min(1),
  amount: z.coerce.number().positive(),
});

export const PaymentSplitSchema = z.object({
  accountId: z.string().min(1, 'Akun split wajib dipilih.'),
  amount: z.coerce.number().positive('Jumlah split harus lebih dari 0.'),
  notes: z.string().nullable().optional(),
});

export const CreatePaymentSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().min(1, 'Pihak wajib dipilih.'),
  amount: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  paymentType: z.enum(['Receive', 'Pay', 'VendorDeposit', 'CustomerDeposit', 'VendorRefund', 'CustomerRefund']),
  accountId: z.string().min(1, 'Akun kas/bank wajib dipilih.'),
  // Receive/Pay: absent = FIFO to the oldest open invoices; sent (even empty) = exactly these.
  allocations: z.array(AllocationSchema).optional(),
  // Receive/Pay: what happens to a remainder no invoice or opening takes (PR-8.P3b / PR-8.P4).
  overpayment: z.enum(['reject', 'deposit']).optional(),
  splits: z.array(PaymentSplitSchema).optional(),
  referenceNo: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  isOpeningBalance: z.boolean().optional(),
  // Refund-only: reference to the original Pay/Receive payment being partially reversed.
  // When provided, server restores invoice outstanding proportionally.
  refundSourcePaymentId: z.string().min(1).nullable().optional(),
  // CustomerDeposit-only: tag uang muka ini ke Sales Order tertentu, supaya
  // dari layar SO kelihatan DP yang sudah diterima untuk pesanan itu.
  salesOrderId: z.string().uuid().nullable().optional(),
  // CustomerDeposit-only: tag uang muka ini ke Proforma Invoice yang menagihnya.
  proformaInvoiceId: z.string().uuid().nullable().optional(),
});

/** Accounting date (YYYY-MM-DD, a real calendar day) of a deposit application, deposit settlement or project guarantee. */
const DepositApplyDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Format tanggal harus YYYY-MM-DD.');

// Vendor Deposit Application
export const ApplyVendorDepositSchema = z.object({
  depositPaymentId: z.string().uuid('ID uang muka harus UUID yang valid.'),
  purchaseInvoiceId: z.string().uuid('ID invoice harus UUID yang valid.'),
  amount: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  date: DepositApplyDateSchema.optional(),
});

// Customer Deposit Application
export const ApplyCustomerDepositSchema = z.object({
  depositPaymentId: z.string().uuid('ID uang muka harus UUID yang valid.'),
  salesInvoiceId: z.string().uuid('ID invoice harus UUID yang valid.'),
  amount: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  date: DepositApplyDateSchema.optional(),
});

// Invoices a deposit offset settles, each with its amount (they must add up to offsetAmount);
// absent = FIFO over the party's open invoices dated on or before the offset (services/depositSettlement.ts).
const DepositOffsetAllocationsSchema = z
  .array(z.object({
    invoiceId: z.string().uuid('ID invoice harus UUID yang valid.'),
    amount: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  }))
  .optional();

// Customer Deposit Refund / Offset
// Settles the remaining deposit by offsetting receivables (dated; the chosen invoices, or FIFO by due
// date) and/or a cash refund; at least one of offsetAmount / cashAmount > 0.
export const RefundCustomerDepositSchema = z
  .object({
    date: DepositApplyDateSchema,
    offsetAmount: z.coerce.number().min(0).default(0),
    allocations: DepositOffsetAllocationsSchema,
    cashAmount: z.coerce.number().min(0).default(0),
    cashAccountId: z.string().uuid().optional().nullable(),
    notes: z.string().optional().nullable(),
  })
  .refine((d) => d.offsetAmount + d.cashAmount > 0, {
    message: 'Masukkan jumlah offset piutang atau refund kas minimal salah satu.',
  })
  .refine((d) => d.cashAmount === 0 || !!d.cashAccountId, {
    message: 'Pilih akun kas/bank untuk refund kas.',
    path: ['cashAccountId'],
  });

// Vendor Deposit Refund / Offset
// Settles the remaining deposit by offsetting payables (dated; the chosen purchase invoices, or FIFO
// by due date) and/or a cash refund.
export const RefundVendorDepositSchema = z
  .object({
    date: DepositApplyDateSchema,
    offsetAmount: z.coerce.number().min(0).default(0),
    allocations: DepositOffsetAllocationsSchema,
    cashAmount: z.coerce.number().min(0).default(0),
    cashAccountId: z.string().uuid().optional().nullable(),
    notes: z.string().optional().nullable(),
  })
  .refine((d) => d.offsetAmount + d.cashAmount > 0, {
    message: 'Masukkan jumlah offset hutang atau refund kas minimal salah satu.',
  })
  .refine((d) => d.cashAmount === 0 || !!d.cashAccountId, {
    message: 'Pilih akun kas/bank untuk refund kas.',
    path: ['cashAccountId'],
  });

// Uang Jaminan Proyek
export const GUARANTEE_TYPES = ['Penawaran', 'Pelaksanaan', 'Pemeliharaan', 'Lainnya'] as const;

/** Shortest decimal form of the number has at most 2 decimals (the columns are Decimal(15,2)). */
const atMostTwoDecimals = (n: number) => new Decimal(n).decimalPlaces() <= 2;
const GUARANTEE_DECIMALS_MESSAGE = 'Jumlah uang jaminan paling banyak 2 angka desimal.';

// registerOnly: jaminan dari sebelum cut-over yang sudah ada di buku besar; tanpa jurnal dan tanpa akun
// kas/bank (services/guarantees/guaranteeOpening.ts).
export const CreateProjectGuaranteeSchema = z.object({
  date: DepositApplyDateSchema,
  partyId: z.string().uuid('Pihak pemberi proyek wajib dipilih.'),
  guaranteeType: z.enum(GUARANTEE_TYPES),
  projectName: z.string().min(1, 'Nama proyek wajib diisi.'),
  referenceNo: z.string().optional().nullable(),
  amount: z.coerce.number().positive('Jumlah jaminan harus lebih dari 0.').refine(atMostTwoDecimals, GUARANTEE_DECIMALS_MESSAGE),
  // An empty form field counts as not filled in.
  accountId: z.preprocess((v) => (v === '' ? null : v), z.string().uuid('Akun sumber dana wajib dipilih.').nullish()).optional(),
  expectedReturnDate: z.preprocess((v) => (v === '' ? null : v), DepositApplyDateSchema.nullish()).optional(),
  notes: z.string().optional().nullable(),
  registerOnly: z.boolean().optional(),
})
  .refine((d) => d.registerOnly === true || !!d.accountId, { message: 'Akun sumber dana wajib dipilih.', path: ['accountId'] })
  .refine((d) => d.registerOnly !== true || !d.accountId, {
    message: 'Jaminan yang sudah ada di buku besar dicatat tanpa akun kas/bank.',
    path: ['accountId'],
  });

// Settlement: pengembalian (kas masuk) dan/atau hangus (beban), bisa parsial
// dan berulang sampai sisa jaminan habis. roundRemainder: sisa kecil sesudahnya ke akun Pembulatan
// (GUARANTEE_ROUNDING_LIMIT, services/guarantees/guaranteePosting.ts).
export const SettleProjectGuaranteeSchema = z
  .object({
    date: DepositApplyDateSchema,
    returnAmount: z.coerce.number().min(0).refine(atMostTwoDecimals, GUARANTEE_DECIMALS_MESSAGE).default(0),
    forfeitAmount: z.coerce.number().min(0).refine(atMostTwoDecimals, GUARANTEE_DECIMALS_MESSAGE).default(0),
    returnAccountId: z.string().uuid().optional().nullable(),
    expenseAccountId: z.string().uuid().optional().nullable(),
    roundRemainder: z.boolean().optional(),
    notes: z.string().optional().nullable(),
  })
  .refine((d) => d.returnAmount + d.forfeitAmount > 0 || d.roundRemainder === true, {
    message: 'Masukkan jumlah dikembalikan atau hangus minimal salah satu.',
  })
  .refine((d) => d.returnAmount === 0 || !!d.returnAccountId, {
    message: 'Pilih akun kas/bank tujuan pengembalian.',
    path: ['returnAccountId'],
  });

// Party
export const CreatePartySchema = z.object({
  name: z.string().min(1, 'Nama wajib diisi.'),
  partyType: z.enum(['Customer', 'Supplier', 'Both']),
  phone: z.string().nullable().optional(),
  email: z.string().email('Format email tidak valid.').nullable().optional().or(z.literal('')),
  address: z.string().nullable().optional(),
  taxId: z.string().nullable().optional(),
  isWapu: z.boolean().optional().default(false),
});

export const UpdatePartySchema = CreatePartySchema.partial().extend({
  // partial() keeps the default, which would reset an omitted flag.
  isWapu: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

// opening balance (E2-R11): PATCH /coa/:id/balance -> services/ledger/openingBalance.ts
/** Plain amount with at most 2 decimals, optional minus (a contra balance), below 10^13 (Decimal(15,2)). */
const OPENING_AMOUNT = /^-?\d{1,13}(\.\d{1,2})?$/;
export const SetBalanceSchema = z.object({
  balance: z
    .union([z.number(), z.string()], { error: 'Saldo harus berupa angka.' })
    .transform((v) => (typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : v.trim()))
    .refine(
      (v) => OPENING_AMOUNT.test(v),
      'Saldo harus angka tanpa pemisah ribuan, dengan titik sebagai tanda desimal dan paling banyak 2 angka desimal.',
    ),
  asOfDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal saldo awal harus berformat YYYY-MM-DD.')
    .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Tanggal saldo awal harus berformat YYYY-MM-DD.')
    .optional(),
  throughLock: z
    .object({ reason: z.string().trim().min(10, 'Alasan menembus kunci periode minimal 10 karakter.') })
    .optional(),
});

// Company Settings
export const UpdateMyLanguageSchema = z.object({
  language: LanguageSchema.nullable(),
});

const SettingDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Tanggal tidak valid.');
// No coercion of a blank: it would store 0.
const SettingPct = z.union([z.number(), z.string().trim().min(1)], { message: 'Persentase harus berupa angka.' })
  .pipe(z.coerce.number<string | number>({ message: 'Persentase harus berupa angka.' }).min(0, 'Persentase tidak boleh negatif.').max(100, 'Persentase maksimal 100%.'));

export const UpdateCompanySettingsSchema = z.object({
  companyName: z.string().min(1, 'Nama perusahaan wajib diisi.').optional(),
  address: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.string().email('Format email tidak valid.').nullable().optional().or(z.literal('')),
  taxId: z.string().nullable().optional(),
  logoUrl: z.string().nullable().optional(),
  logoUrlDark: z.string().nullable().optional(),
  currency: rupiahOnly('Mata uang perusahaan hanya IDR (pembukuan hanya rupiah).').optional(),
  dateFormat: z.string().optional(),
  fiscalYearStartMonth: z.coerce.number().int().min(1, 'Bulan harus antara 1-12.').max(12, 'Bulan harus antara 1-12.').optional(),
  defaultLanguage: LanguageSchema.optional(),
  smallBalanceLimit: z.coerce.number().min(0, 'Batas tutup sisa tidak boleh negatif.').max(1_000_000_000, 'Batas tutup sisa terlalu besar.').optional(),
  invoiceSettings: z.object({
    sales: z.object({
      bankAccounts: z.string().optional(),
      footerNote: z.string().optional(),
      showSignature: z.boolean().optional(),
      signatureLabels: z.array(z.string()).optional(),
    }).optional(),
    purchase: z.object({
      footerNote: z.string().optional(),
      showSignature: z.boolean().optional(),
      signatureLabels: z.array(z.string()).optional(),
    }).optional(),
  }).nullable().optional(),
  // Tax status and its dates. A field left out keeps its value: routes/settings.ts must not clear it.
  taxStatus: z.enum(['PKP', 'NON_PKP'], { message: 'Status pajak harus PKP atau NON_PKP.' }).optional(),
  pkpSince: SettingDay.nullable().optional(),
  pkpUntil: SettingDay.nullable().optional(),
  defaultVatPct: SettingPct.nullable().optional(),
  sharedVatCreditPct: SettingPct.nullable().optional(),
  // Super Admin only.
  deliveryAccrualFrom: SettingDay.refine((d) => d.endsWith('-01'), 'Akrual pendapatan mulai pada tanggal 1.').nullable().optional(),
  purchaseMonthDepreciationFrom: SettingDay.nullable().optional(),
});

// Fiscal Year
export const CreateFiscalYearSchema = z.object({
  name: z.string().min(1, 'Nama tahun fiskal wajib diisi.'),
  // Date-only, so the year is stored at UTC midnight of its first/last day (see getOpenFiscalYear).
  startDate: z.string().min(1, 'Tanggal mulai wajib diisi.').regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal mulai harus berformat YYYY-MM-DD.'),
  endDate: z.string().min(1, 'Tanggal selesai wajib diisi.').regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal selesai harus berformat YYYY-MM-DD.'),
});

// Reopen of a closed fiscal year: the reason is stored on the cancelled CLOSE journal and the event.
export const ReopenFiscalYearSchema = z.object({
  reason: z
    .string({ error: 'Alasan membuka kembali tahun buku wajib diisi (minimal 5 karakter).' })
    .trim()
    .min(5, 'Alasan membuka kembali tahun buku wajib diisi (minimal 5 karakter).')
    .max(500, 'Alasan maksimal 500 karakter.'),
  // The days of that year that may be posted while it is open for corrections; left out, the whole year.
  fromDay: SettingDay.optional(),
  untilDay: SettingDay.optional(),
});

// Monthly period lock (PUT /period-lock). lockDate null, or clear: true (AIRA tool calls cannot
// send null), clears the lock. The reason is checked in services/periodLock.ts: required (5..500)
// only when the date moves back or is cleared.
export const SetPeriodLockSchema = z
  .object({
    lockDate: z
      .string({ error: 'Tanggal kunci wajib diisi (YYYY-MM-DD), atau null untuk membuka kunci.' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal kunci harus berformat YYYY-MM-DD.')
      .refine((d) => !isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Tanggal kunci tidak valid.')
      .nullable()
      .optional(),
    clear: z.boolean({ error: 'clear harus true atau false.' }).optional(),
    reason: z.string().trim().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
  })
  .refine((b) => b.lockDate !== undefined || b.clear === true, {
    message: 'Tanggal kunci wajib diisi (YYYY-MM-DD), atau null untuk membuka kunci.',
    path: ['lockDate'],
  })
  .refine((b) => !(b.clear === true && typeof b.lockDate === 'string'), {
    message: 'Isi tanggal kunci atau clear: true, tidak keduanya.',
    path: ['clear'],
  })
  .transform(({ lockDate, clear, reason }) => ({ lockDate: clear ? null : (lockDate ?? null), reason }));

// Inventory Item
export const CreateInventoryItemSchema = z.object({
  code: z.string().min(1, 'Kode item wajib diisi.'),
  name: z.string().min(1, 'Nama item wajib diisi.'),
  unit: z.string().min(1, 'Satuan wajib diisi.'),
  category: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  minimumStock: z.coerce.number().min(0).optional(),
  accountId: z.string().nullable().optional(),
  vatStatus: VatStatusField,
});

export const UpdateInventoryItemSchema = CreateInventoryItemSchema.partial().extend({
  isActive: z.boolean().optional(),
});

// Stock Movement
export const CreateStockMovementSchema = z.object({
  itemId: z.string().min(1, 'Item wajib dipilih.'),
  warehouseId: z.string().uuid().nullable().optional(),
  movementType: z.enum(['In', 'Out', 'AdjustmentIn', 'AdjustmentOut']),
  quantity: z.coerce.number().positive('Kuantitas harus lebih dari 0.'),
  unitCost: z.coerce.number().min(0).optional(),
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  offsetAccountId: z.string().nullable().optional(),
  referenceType: z.string().nullable().optional(),
  referenceId: z.string().nullable().optional(),
  referenceNumber: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  // Batch picker for adjustment Out
  sourceMovementId: z.string().uuid().nullable().optional(),
});

export const UpdateStockMovementSchema = z.object({
  movementType: z.enum(['In', 'Out', 'AdjustmentIn', 'AdjustmentOut']),
  quantity: z.coerce.number().positive('Kuantitas harus lebih dari 0.'),
  unitCost: z.coerce.number().min(0).optional(),
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  offsetAccountId: z.string().nullable().optional(),
  referenceType: z.string().nullable().optional(),
  referenceNumber: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

// Production Cost Standards (master rate for cost components)
// basis: InputQty = rate × input kg, OutputQty = rate × main output kg (lines in kg/ton/kuintal
// only, E6-R5), Fixed = flat per run (rate is the total). costSide picks input vs main output.
// A run line that names a standard is costed at its rate, side and basis (E6-R6).
export const ProductionCostSideEnum = z.enum(['InputSide', 'OutputSide']);
export const ProductionCostBasisEnum = z.enum(['InputQty', 'OutputQty', 'Fixed']);

export const CreateProductionCostStandardSchema = z.object({
  name: z.string().min(1, 'Nama standar biaya wajib diisi.'),
  description: z.string().nullable().optional(),
  costSide: ProductionCostSideEnum,
  basis: ProductionCostBasisEnum,
  defaultRate: z.coerce.number().min(0, 'Rate tidak boleh negatif.'),
  costAccountId: z.string().uuid().nullable().optional(),
  itemId: z.string().uuid().nullable().optional(),
  // Optional warehouse scope — staff hanya lihat standar yang match dengan
  // gudang produksi yg dipilih, atau yang berlaku semua gudang (null).
  warehouseId: z.string().uuid().nullable().optional(),
});

export const UpdateProductionCostStandardSchema = CreateProductionCostStandardSchema
  .partial()
  .extend({ isActive: z.boolean().optional() });

// Production Processes (master traceability list)
export const CreateProductionProcessSchema = z.object({
  name: z.string().min(1, 'Nama proses wajib diisi.').max(100),
  description: z.string().nullable().optional(),
  sortOrder: z.coerce.number().int().optional().default(0),
});

// partial() keeps the default, which would reset an omitted order.
export const UpdateProductionProcessSchema = CreateProductionProcessSchema
  .partial()
  .extend({ isActive: z.boolean().optional(), sortOrder: z.coerce.number().int().optional() });

// Machine (master mesin untuk OEE tracking)
// idealRatePerHour = kapasitas ideal (kg/jam) untuk komponen Performance OEE.
export const CreateMachineSchema = z.object({
  code: z.string().min(1, 'Kode mesin wajib diisi.').max(50),
  name: z.string().min(1, 'Nama mesin wajib diisi.').max(150),
  idealRatePerHour: z.coerce.number().min(0, 'Kapasitas ideal tidak boleh negatif.').nullable().optional(),
  unit: z.string().max(20).optional().default('kg'),
  isActive: z.boolean().optional(),
  notes: z.string().nullable().optional(),
});

// partial() keeps the default, which would reset an omitted unit.
export const UpdateMachineSchema = CreateMachineSchema.partial().extend({ unit: z.string().max(20).optional() });

// User Management
// role is a Role key (string); the users route checks it against the roles table.
const UserRoleEnum = z.string().min(1, 'Peran wajib diisi.');

/** Registrasi AIRA (MCP) per user: akses, level (read/standard/direct), jabatan untuk persona agen. */
const AiraUserFields = {
  airaEnabled: z.boolean().optional(),
  airaTier: z.enum(['read', 'standard', 'direct']).optional(),
  airaJabatan: z.string().trim().max(100).nullable().optional(),
};

export const CreateUserSchema = z.object({
  username: z.string().min(3, 'Username minimal 3 karakter.'),
  email: z.string().email('Format email tidak valid.'),
  fullName: z.string().min(2, 'Nama lengkap minimal 2 karakter.'),
  password: z.string()
    .min(8, 'Password minimal 8 karakter.')
    .regex(/[A-Z]/, 'Password harus mengandung huruf besar.')
    .regex(/[0-9]/, 'Password harus mengandung angka.')
    .regex(/[^A-Za-z0-9]/, 'Password harus mengandung karakter spesial.'),
  role: UserRoleEnum,
  /** Atasan langsung (approver tahap 1 Pengajuan Pembayaran). */
  supervisorId: z.string().min(1).nullable().optional(),
  ...AiraUserFields,
});

export const UpdateUserSchema = z.object({
  username: z.string().min(3, 'Username minimal 3 karakter.').optional(),
  email: z.string().email('Format email tidak valid.').optional(),
  fullName: z.string().min(2, 'Nama lengkap minimal 2 karakter.').optional(),
  password: z.string()
    .min(8, 'Password minimal 8 karakter.')
    .regex(/[A-Z]/, 'Password harus mengandung huruf besar.')
    .regex(/[0-9]/, 'Password harus mengandung angka.')
    .regex(/[^A-Za-z0-9]/, 'Password harus mengandung karakter spesial.')
    .optional(),
  role: UserRoleEnum.optional(),
  isActive: z.boolean().optional(),
  supervisorId: z.string().min(1).nullable().optional(),
  ...AiraUserFields,
}).refine(data => Object.values(data).some(v => v !== undefined), {
  message: 'Minimal satu field harus diisi.',
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Password saat ini wajib diisi.'),
  newPassword: z.string()
    .min(8, 'Password baru minimal 8 karakter.')
    .regex(/[A-Z]/, 'Password harus mengandung huruf besar.')
    .regex(/[0-9]/, 'Password harus mengandung angka.')
    .regex(/[^A-Za-z0-9]/, 'Password harus mengandung karakter spesial.'),
});

// Recurring Template
// Shape only; the business rules (balance, accounts, no party, dates) run in routes/recurring.ts
// through utils/recurringRules.ts. Amounts are a number or a plain numeric string: no coercion, so
// "1.000" or "1e3" is refused by the line validator instead of being reinterpreted.
const TemplateAmountSchema = z.union([z.number(), z.string()]);

const JournalTemplateItemSchema = z.object({
  accountId: z.string().uuid('Account ID harus UUID yang valid.'),
  partyId: z.string().nullable().optional(),
  debit: TemplateAmountSchema,
  credit: TemplateAmountSchema,
  description: z.string().optional(),
});

export const JournalTemplateDataSchema = z.object({
  narration: z.string().min(1, 'Narasi wajib diisi.'),
  items: z.array(JournalTemplateItemSchema).min(2, 'Minimal 2 item jurnal.'),
});

const InvoiceTemplateItemSchema = z.object({
  itemName: z.string().min(1),
  description: z.string().optional(),
  quantity: z.coerce.number().positive(),
  unit: z.string().optional(),
  rate: z.coerce.number().min(0),
  discount: z.coerce.number().min(0).max(100).optional(),
  taxPct: z.coerce.number().min(0).max(100).optional(),
  accountId: z.string().uuid().optional(),
});

export const InvoiceTemplateDataSchema = z.object({
  partyId: z.string().uuid().optional(),
  taxPct: z.coerce.number().min(0).max(100).optional(),
  potongan: z.coerce.number().min(0).optional(),
  biayaLain: z.coerce.number().optional(),
  notes: z.string().optional(),
  items: z.array(InvoiceTemplateItemSchema).min(1, 'Minimal 1 item.'),
});

export const RecurringTemplateTypeSchema = z.enum(['journal', 'sales_invoice', 'purchase_invoice']);
export type RecurringTemplateType = z.infer<typeof RecurringTemplateTypeSchema>;

/** The template data must have the shape of its type: a journal body for 'journal', an invoice body otherwise. */
export function parseTemplateData(templateType: RecurringTemplateType, data: unknown) {
  return (templateType === 'journal' ? JournalTemplateDataSchema : InvoiceTemplateDataSchema).safeParse(data);
}

const NextRunDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal berikutnya harus berformat YYYY-MM-DD.');
const RecurringDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat YYYY-MM-DD.');

export const CreateRecurringSchema = z.object({
  name: z.string().min(1, 'Nama template wajib diisi.'),
  templateType: RecurringTemplateTypeSchema,
  frequency: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly']),
  dayOfMonth: z.coerce.number().min(1).max(31).nullable().optional(),
  nextRunDate: NextRunDateSchema,
  /** Last day a due day may fall on; null or left out = no end. */
  endDate: RecurringDaySchema.nullable().optional(),
  templateData: z.record(z.string(), z.unknown()),
}).superRefine((data, ctx) => {
  const parsed = parseTemplateData(data.templateType, data.templateData);
  if (!parsed.success) {
    ctx.addIssue({ code: 'custom', path: ['templateData'], message: parsed.error.issues[0].message });
  }
});

export const UpdateRecurringSchema = z.object({
  name: z.string().min(1, 'Nama template wajib diisi.').optional(),
  templateType: RecurringTemplateTypeSchema.optional(),
  frequency: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly']).optional(),
  dayOfMonth: z.coerce.number().min(1).max(31).nullable().optional(),
  nextRunDate: NextRunDateSchema.optional(),
  endDate: RecurringDaySchema.nullable().optional(),
  templateData: z.record(z.string(), z.unknown()).optional(),
  isActive: z.boolean().optional(),
});

/** Query of GET /recurring/schedule-preview: the schedule fields of the template form as they stand. */
export const SchedulePreviewSchema = z.object({
  /** The template being edited; left out for a new one. */
  templateId: z.string().optional(),
  frequency: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly']),
  /** Left out = empty on the form (follows nextRunDate). */
  dayOfMonth: z.coerce.number().int().min(1).max(31).optional(),
  nextRunDate: NextRunDateSchema,
  endDate: RecurringDaySchema.optional(),
});

export const ExecuteRecurringSchema = z.object({
  /** A past due day without a journal, instead of the current one (services/recurringExecute.ts runOccurrence). */
  occurrenceDate: RecurringDaySchema.optional(),
  /** With occurrenceDate: post although a nearby journal may have covered it (RECURRING_OCCURRENCE_DOUBTFUL). */
  confirmDoubtful: z.boolean().optional(),
});

export const CatchUpRecurringSchema = z.object({
  /** Last due day to post; required unless dryRun, so a run posts what its preview listed. */
  until: RecurringDaySchema.optional(),
  dryRun: z.boolean().optional().default(false),
}).refine((v) => v.dryRun || v.until !== undefined, { message: 'Tanggal batas susulan (until) wajib diisi.', path: ['until'] });

// Production Run
// Cost component line used at production submit time. With standardId the server takes rate,
// costSide and basis from that active ProductionCostStandard (the values sent are ignored); a line
// without one is ad hoc and needs production.cost_adhoc (E6-R6). The server computes qtyBasis +
// totalAmount based on `basis`.
const ProductionRunCostInputSchema = z.object({
  standardId: z.string().uuid().nullable().optional(),
  description: z.string().min(1, 'Keterangan biaya wajib diisi.'),
  costSide: z.enum(['InputSide', 'OutputSide']),
  basis: z.enum(['InputQty', 'OutputQty', 'Fixed']),
  rate: z.coerce.number().min(0, 'Rate tidak boleh negatif.'),
  costAccountId: z.string().uuid().nullable().optional(),
});

const ProductionInputLineSchema = z.object({
  itemId: z.string().min(1, 'Item wajib dipilih.'),
  quantity: z.coerce.number().positive('Kuantitas harus lebih dari 0.'),
  // Batch picker: the inbound batch the input is taken from, for traceability; its remaining
  // quantity is checked. The input is valued from the inventory value ledger. batchUnitCost is
  // still accepted so old drafts and queued approvals stay valid, and ignored (E6-R3).
  sourceMovementId: z.string().uuid().nullable().optional(),
  batchUnitCost: z.coerce.number().min(0).nullable().optional(),
});

const ProductionOutputLineSchema = z.object({
  itemId: z.string().min(1, 'Item wajib dipilih.'),
  quantity: z.coerce.number().positive('Kuantitas harus lebih dari 0.'),
  unitPrice: z.coerce.number().nonnegative('Harga tidak boleh negatif.').optional().nullable(),
  isByProduct: z.boolean().optional().default(false),
});

// OEE: downtime row captured per run. category bebas (UI batasi ke
// Breakdown/Setup/Material/Lain), durasi dalam menit. machineId opsional —
// bila diisi, downtime diatribusikan ke mesin tsb (utk kalkulasi per-mesin).
const ProductionDowntimeLineSchema = z.object({
  machineId: z.string().uuid('Mesin downtime tidak valid.').nullable().optional(),
  category: z.string().min(1, 'Kategori downtime wajib diisi.').max(50),
  reason: z.string().max(500).nullable().optional(),
  durationMin: z.coerce.number().min(0, 'Durasi tidak boleh negatif.'),
});

// One machine used in the run (parallel, own start/stop). OEE is computed per
// machine; output is allocated in proportion to run time.
const ProductionRunMachineLineSchema = z.object({
  machineId: z.string().uuid('Mesin tidak valid.'),
  startAt: z.coerce.date().nullable().optional(),
  endAt: z.coerce.date().nullable().optional(),
});

export const CreateProductionRunSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  // Warehouse where inputs are consumed AND outputs deposited. Preferred over
  // the legacy default-warehouse fallback so user is explicit per run.
  warehouseId: z.string().uuid('Gudang wajib dipilih.').nullable().optional(),
  notes: z.string().nullable().optional(),
  referenceType: z.string().nullable().optional(),
  referenceId: z.string().nullable().optional(),
  referenceNumber: z.string().nullable().optional(),
  inputs: z.array(ProductionInputLineSchema).min(1, 'Minimal satu item input.'),
  outputs: z.array(ProductionOutputLineSchema).min(1, 'Minimal satu item output.'),
  // Cost components for loaded HPP, snapshotted at submit (later master edits do
  // not change history). No GL is posted from these; real expenses go via JV/invoice.
  costs: z.array(ProductionRunCostInputSchema).optional().default([]),
  // User override for computedHpp; otherwise it is material + costs - byproduct value. An override or a
  // typed main output price may not exceed the computed cost and needs production.hpp_override and a
  // reason of at least 10 characters (E6-R7; checked by the service, so queued payloads still parse).
  hppOverride: z.coerce.number().min(0).nullable().optional(),
  hppOverrideReason: z.string().trim().max(500, 'Alasan HPP manual maksimal 500 karakter.').nullable().optional(),
  // Traceability: list of process master ids that this run went through.
  // Optional + order-insensitive (multiselect). Empty array = unspecified.
  processIds: z.array(z.string().uuid()).optional().default([]),
  // OEE tracking (all optional): standard shift window (planned production time) and breaks.
  plannedStart: z.coerce.date().nullable().optional(),
  plannedEnd: z.coerce.date().nullable().optional(),
  breakStart: z.coerce.date().nullable().optional(),
  breakEnd: z.coerce.date().nullable().optional(),
  // Mesin paralel dalam run; OEE dihitung per mesin + agregat line.
  runMachines: z.array(ProductionRunMachineLineSchema).optional().default([]),
  shift: z.string().max(20).nullable().optional(),               // "1" | "2" | "3"
  shiftLead: z.string().max(150).nullable().optional(),          // kepala shift (teks bebas)
  manpowerCount: z.coerce.number().int().min(0).nullable().optional(),
  // OEE quality is derived from the run's input/output lines. goodQty/rejectQty
  // are ignored and stay optional so old payloads are still accepted.
  goodQty: z.coerce.number().min(0).nullable().optional(),       // LEGACY — diabaikan
  rejectQty: z.coerce.number().min(0).nullable().optional(),     // LEGACY — diabaikan
  downtimes: z.array(ProductionDowntimeLineSchema).optional().default([]),
  // Legacy single-machine fields: not used for OEE, optional so old payloads still pass.
  machineId: z.string().uuid('Mesin tidak valid.').nullable().optional(),
  startAt: z.coerce.date().nullable().optional(),
  endAt: z.coerce.date().nullable().optional(),
  // When true, production can consume more than current stock (stock goes negative).
  // Requires the inventory.negative_stock capability (checked in the route) and `negativeStockReason`.
  // Use case: backdated production input where sales already reduced stock.
  allowNegativeStock: z.boolean().optional().default(false),
  // Alasan bypass — wajib min 10 karakter kalau allowNegativeStock=true.
  // Disimpan ke audit log + ditampilkan di Dashboard "Stok Minus Aktif".
  negativeStockReason: z.string().max(500).nullable().optional(),
  // The Customer whose goods this run processes; left out for own goods.
  consignmentOwnerId: z.string().uuid('Customer pemilik titipan tidak valid.').nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.allowNegativeStock && (!data.negativeStockReason || data.negativeStockReason.trim().length < 10)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Alasan stok minus wajib diisi (minimal 10 karakter).',
      path: ['negativeStockReason'],
    });
  }
  // Main output unitPrice is optional: when omitted the server fills in the loaded
  // HPP ((material + costs - byproduct NRV) / main qty). By-products must send NRV,
  // except those of a Customer's goods, which are worth Rp 0 (production/consignmentRun.ts).
  data.outputs.forEach((o, idx) => {
    if (o.isByProduct && !data.consignmentOwnerId && (o.unitPrice == null || o.unitPrice < 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'NRV produk sampingan wajib diisi (minimal 0).',
        path: ['outputs', idx, 'unitPrice'],
      });
    }
  });
});

export const UpdateProductionRunSchema = CreateProductionRunSchema;

// Bank Reconciliation
export const CreateReconciliationSchema = z.object({
  accountId: z.string().min(1, 'Akun bank wajib dipilih.'),
  statementDate: z.string().min(1, 'Tanggal rekening koran wajib diisi.'),
  statementBalance: z.coerce.number({ message: 'Saldo rekening koran harus berupa angka.' }),
  notes: z.string().nullable().optional(),
});

const StatementItemSchema = z.object({
  statementAmount: z.coerce.number({ message: 'Jumlah harus berupa angka.' }),
  statementDesc: z.string().nullable().optional(),
  statementDate: z.string().nullable().optional(),
});

export const AddStatementItemsSchema = z.object({
  items: z.array(StatementItemSchema).min(1, 'Minimal satu baris rekening koran.'),
});

// A blank amount is refused: coercing it would store 0.
export const UpdateStatementItemSchema = StatementItemSchema.partial().extend({
  statementAmount: z.union([z.number(), z.string().trim().min(1)], { message: 'Jumlah harus berupa angka.' })
    .pipe(z.coerce.number({ message: 'Jumlah harus berupa angka.' })).optional(),
}).refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Isi minimal satu kolom yang diubah.' });

export const MatchItemSchema = z.object({
  itemId: z.string().min(1, 'ID item wajib diisi.'),
  ledgerEntryId: z.string().min(1, 'ID ledger entry wajib diisi.'),
});

export const UnmatchItemSchema = z.object({
  itemId: z.string().min(1, 'ID item wajib diisi.'),
});

// Tax Config
export const CreateTaxConfigSchema = z.object({
  name: z.string().min(1, 'Nama pajak wajib diisi.'),
  rate: z.coerce.number().min(0, 'Tarif tidak boleh negatif.').max(100, 'Tarif maksimal 100%.'),
  type: z.enum(['sales', 'purchase', 'withholding'], { message: 'Tipe harus: sales, purchase, atau withholding.' }),
  accountId: z.string().nullable().optional(),
});

export const UpdateTaxConfigSchema = CreateTaxConfigSchema.partial().extend({
  isActive: z.boolean().optional(),
});

// Service Item
export const CreateServiceItemSchema = z.object({
  code: z.string().min(1, 'Kode layanan wajib diisi.'),
  name: z.string().min(1, 'Nama layanan wajib diisi.'),
  unit: z.string().optional().default('Jasa'),
  defaultRate: z.coerce.number().min(0).optional(),
  accountId: z.string().uuid('Akun pendapatan wajib dipilih.'),
  description: z.string().nullable().optional(),
  vatStatus: VatStatusField,
});

export const UpdateServiceItemSchema = CreateServiceItemSchema.partial().extend({
  // partial() keeps the default, which would reset an omitted unit.
  unit: z.string().optional(),
  isActive: z.boolean().optional(),
});

// Stok Opname (E3-R11): one warehouse per count, only the lines the user changed, each with the
// system stock the form showed (as of the count date) so the server can refuse a stale count.
const StockOpnameItemSchema = z.object({
  itemId: z.string().uuid('Item ID harus UUID yang valid.'),
  actualStock: z.coerce.number().min(0, 'Stok aktual tidak boleh negatif.'),
  // The form's "stok sistem per tanggal" (GET /stock-opname/system-stock); the server answers 409
  // OPNAME_STOCK_CHANGED when the stock as of the count date differs from it.
  expectedSystemStock: z.coerce.number({ error: 'Stok sistem yang ditampilkan form wajib dikirim.' }),
  // Revaluing through a count was removed (owner decision #8); a value adjustment gets its own
  // document later (E3-PR9).
  unitCost: z.never({ error: 'Nilai satuan tidak dapat diubah lewat stok opname. Penyesuaian nilai persediaan akan tersedia sebagai dokumen tersendiri.' }).optional(),
  notes: z.string().nullable().optional(),
  // Why this much is missing or too much, for the part above normal shrinkage.
  reason: z.string().trim().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
});

/** An item once per count (or per change of a count draft). */
const oncePerItem = (items: readonly { itemId: string }[]) => new Set(items.map((i) => i.itemId)).size === items.length;
const ONCE_PER_ITEM = 'Satu item hanya boleh muncul sekali dalam satu stok opname.';

export const CreateStockOpnameSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal wajib diisi (YYYY-MM-DD).'),
  warehouseId: z.string({ error: 'Gudang opname wajib dipilih.' }).uuid('Gudang opname wajib dipilih.'),
  // The Customer whose consigned goods are counted; left out for own goods.
  ownerPartyId: z.string().uuid('Customer pemilik titipan tidak valid.').nullable().optional(),
  notes: z.string().nullable().optional(),
  items: z.array(StockOpnameItemSchema).min(1, 'Minimal satu item stok opname.')
    .refine(oncePerItem, ONCE_PER_ITEM),
});

// Count draft (PR-13.B3a). A blank quantity is refused: coercing it would store a count of 0.
const draftQuantity = (required: string) => z.union([z.number(), z.string().trim().min(1)], { message: required })
  .pipe(z.coerce.number<string | number>({ message: required }).min(-999_999_999_999, 'Jumlah stok terlalu besar.').max(999_999_999_999, 'Jumlah stok terlalu besar.'));

// Caps per request: a draft keeps the lines of earlier changes, so the body limit alone does not bound it.
// With line notes this short, a page of 100 lines fits the size limit of an /mcp answer.
const OPNAME_DRAFT_NOTES = z.string().max(1000, 'Catatan draft opname maksimal 1000 karakter.').nullable().optional();
const OPNAME_DRAFT_MAX_LINES = 1000;
const OPNAME_DRAFT_TOO_MANY = 'Maksimal 1000 baris draft opname per permintaan.';
const draftVersion = (message: string) => z.coerce.number({ message }).int(message).positive(message).max(2_147_483_647, message);
const OpnameDraftVersion = draftVersion('Versi draft opname wajib dikirim.');

const OpnameDraftItemSchema = StockOpnameItemSchema.extend({
  actualStock: draftQuantity('Stok aktual tiap baris wajib diisi angka.').refine((n) => n >= 0, 'Stok aktual tidak boleh negatif.'),
  expectedSystemStock: draftQuantity('Stok sistem yang ditampilkan form wajib dikirim.'),
  notes: z.string().max(200, 'Catatan baris draft opname maksimal 200 karakter.').nullable().optional(),
});
// 2026-02-31 fits the pattern, but Date reads it as 3 March.
const isCalendarDay = (day: string) => !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const OpnameDraftDate = CreateStockOpnameSchema.shape.date.refine(isCalendarDay, 'Tanggal wajib diisi (YYYY-MM-DD).');

export const CreateOpnameDraftSchema = CreateStockOpnameSchema.extend({
  date: OpnameDraftDate,
  notes: OPNAME_DRAFT_NOTES,
  items: z.array(OpnameDraftItemSchema).min(1, 'Minimal satu item stok opname.').max(OPNAME_DRAFT_MAX_LINES, OPNAME_DRAFT_TOO_MANY)
    .refine(oncePerItem, ONCE_PER_ITEM),
});

// `versi` is the version the change was made on; `items` adds or replaces only the lines it names;
// `kembalikanVersi` puts the lines back as they were at that earlier version.
export const UpdateOpnameDraftSchema = z.object({
  versi: OpnameDraftVersion,
  date: OpnameDraftDate.optional(),
  notes: OPNAME_DRAFT_NOTES,
  items: z.array(OpnameDraftItemSchema).max(OPNAME_DRAFT_MAX_LINES, OPNAME_DRAFT_TOO_MANY).refine(oncePerItem, ONCE_PER_ITEM).optional(),
  hapusItemIds: z.array(z.string().uuid('Item ID harus UUID yang valid.')).max(OPNAME_DRAFT_MAX_LINES, OPNAME_DRAFT_TOO_MANY).optional(),
  bukaLagi: z.boolean().optional(),
  kembalikanVersi: draftVersion('Versi yang dikembalikan harus lebih kecil dari versi draft sekarang.').optional(),
}).refine(
  (b) => b.date !== undefined || b.notes !== undefined || !!b.items?.length || !!b.hapusItemIds?.length || b.bukaLagi === true || b.kembalikanVersi !== undefined,
  { message: 'Isi minimal satu perubahan draft opname.' },
).refine((b) => b.kembalikanVersi === undefined || b.kembalikanVersi < b.versi, {
  message: 'Versi yang dikembalikan harus lebih kecil dari versi draft sekarang.',
}).refine((b) => b.kembalikanVersi === undefined || (!b.items?.length && !b.hapusItemIds?.length), {
  message: 'Kembalikan versi lama dulu, lalu ubah atau hapus baris di permintaan berikutnya.',
});

/** Query of DELETE /stock-opname/drafts/:id: a discard names the version it was made on, like any change. */
export const DiscardOpnameDraftSchema = z.object({ versi: OpnameDraftVersion });

/** POST /stock-opname/drafts/:id/post: only the version that was read is posted. */
export const PostOpnameDraftSchema = z.object({ versi: OpnameDraftVersion });

/** POST /stock-opname/drafts/:id/recheck: the count of these lines still holds against `systemStock`, the new stock the sender was shown. */
export const RecheckOpnameDraftSchema = z.object({
  versi: OpnameDraftVersion,
  items: z.array(z.object({
    itemId: z.string().uuid('Item ID harus UUID yang valid.'),
    systemStock: draftQuantity('Stok sistem baru yang ditampilkan wajib dikirim.'),
  })).min(1, 'Pilih minimal satu baris draft opname.').max(OPNAME_DRAFT_MAX_LINES, OPNAME_DRAFT_TOO_MANY).refine(oncePerItem, ONCE_PER_ITEM),
});

// Delivery Order (Surat Jalan)
// Physical delivery document. Decrements stock without GL impact — multiple
// DOs are aggregated into a single sales invoice for monthly/weekly billing.
const DeliveryOrderItemSchema = z.object({
  inventoryItemId: z.string().uuid().nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  itemName: z.string().min(1, 'Nama item wajib diisi.'),
  quantity: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  unit: z.string().min(1, 'Satuan wajib diisi.'),
  description: z.string().nullable().optional(),
  // Sales Order line the line delivers (edit of a note made from a Sales Order, E4-R14).
  salesOrderItemId: z.string().uuid().nullable().optional(),
  // Price of a line without a Sales Order, for the month-end revenue accrual and the Invoice prefill.
  price: z.coerce.number().min(0, 'Harga tidak boleh negatif.').nullable().optional(),
  priceDiscount: z.coerce.number().min(0, 'Diskon tidak boleh negatif.').max(100, 'Diskon maksimal 100%.').nullable().optional(),
  priceTaxPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').nullable().optional(),
});

export const CreateDeliveryOrderSchema = z.object({
  // Left out = SALES (services/deliveryCost.ts NOTE_TYPES).
  noteType: z.enum(['SALES', 'SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN'], { message: 'Jenis Surat Jalan tidak dikenal.' }).optional(),
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().uuid('Customer wajib dipilih.'),
  nomorMobil: z.string().max(50).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  recipientName: z.string().max(200).nullable().optional(),
  notes: z.string().nullable().optional(),
  items: z.array(DeliveryOrderItemSchema).min(1, 'Minimal satu item.'),
  // Requires the inventory.negative_stock capability (checked in the route) and negativeStockReason.
  allowNegativeStock: z.boolean().optional().default(false),
  negativeStockReason: z.string().max(500).nullable().optional(),
  // Surat Jalan Sementara yang ditautkan ke DO resmi ini (opsional)
  temporaryNoteIds: z.array(z.string()).optional(),
}).superRefine((data, ctx) => {
  if (data.allowNegativeStock && (!data.negativeStockReason || data.negativeStockReason.trim().length < 10)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Alasan stok minus wajib diisi (minimal 10 karakter).',
      path: ['negativeStockReason'],
    });
  }
});

// PATCH /delivery-orders/:id: header fields only; a field left out keeps its value.
export const PatchDeliveryOrderHeaderSchema = z.object({
  nomorMobil: z.string().max(50).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  recipientName: z.string().max(200).nullable().optional(),
  notes: z.string().nullable().optional(),
});

// Body for the retroactive "DO dari Invoice" flow. Items are inherited from
// the invoice, so the request only carries the physical-delivery metadata.
export const CreateDOFromInvoiceSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  nomorMobil: z.string().max(50).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  recipientName: z.string().max(200).nullable().optional(),
  notes: z.string().nullable().optional(),
});

// Goods Receipt (STT / BPB - Bukti Penerimaan Barang)
// Posting stok masuk dari supplier. lockedUnitCost diisi saat STT submit dan
// menjadi truth untuk averageCost. Variance ke PI rate posted ke "Selisih
// Harga Pembelian" saat PI submit nanti.
const GoodsReceiptItemSchema = z.object({
  inventoryItemId: z.string().uuid('Item inventaris wajib dipilih.'),
  warehouseId: z.string().uuid('Gudang wajib dipilih.'),
  itemName: z.string().min(1, 'Nama item wajib diisi.'),
  quantity: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  unit: z.string().min(1, 'Satuan wajib diisi.'),
  // Optional: when 0/undefined the provisional cost for the accrual and WAC is the net
  // price of the linked PO line (after discount, before PPN; same unit and item only),
  // else the current averageCost. PI submit posts the difference to the actual price.
  lockedUnitCost: z.coerce.number().min(0).default(0).optional(),
  description: z.string().nullable().optional(),
  purchaseOrderItemId: z.string().uuid().nullable().optional(),
});

export const CreateGoodsReceiptSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().uuid('Supplier wajib dipilih.'),
  purchaseOrderId: z.string().uuid().nullable().optional(),
  // Barang titipan pelanggan (jasa repros): GL nol, tak bisa di-invoice.
  isCustomerOwned: z.boolean().optional().default(false),
  nomorMobil: z.string().max(50).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  recipientName: z.string().max(200).nullable().optional(),
  notes: z.string().nullable().optional(),
  items: z.array(GoodsReceiptItemSchema).min(1, 'Minimal satu item.'),
  // Receive past the PO's ordered qty (plus RECEIPT_OVER_TOLERANCE_PCT): approval.bypass holders only,
  // >= 10 characters (checked in the route), logged per PO line in audit_trail (E5-R9).
  overReceiptReason: z.string().max(500, 'Alasan maksimal 500 karakter.').nullable().optional(),
});

// "STT dari PO" — header meta saja, items diturunkan dari PO. lockedUnitCost
// di setiap baris dipanggil dari estimatedRate PO item kecuali user override.
export const CreateGRFromPOSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  nomorMobil: z.string().max(50).nullable().optional(),
  driverName: z.string().max(200).nullable().optional(),
  recipientName: z.string().max(200).nullable().optional(),
  notes: z.string().nullable().optional(),
  // Optional per-item qty + cost override (subset of PO items).
  itemOverrides: z
    .array(
      z.object({
        purchaseOrderItemId: z.string().uuid(),
        warehouseId: z.string().uuid(),
        quantity: z.coerce.number().positive(),
        lockedUnitCost: z.coerce.number().min(0),
      }),
    )
    .optional(),
});

// Purchase Order (PO)
// PO bisa Umum (partyId null — boleh dipenuhi supplier mana saja) atau Khusus
// (partyId terikat ke supplier tertentu). Tidak ada GL impact, tidak ada
// stock impact. Hanya planning document.
const PurchaseOrderItemSchema = z.object({
  inventoryItemId: z.string().uuid().nullable().optional(),
  itemName: z.string().min(1, 'Nama item wajib diisi.'),
  quantity: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  unit: z.string().min(1, 'Satuan wajib diisi.'),
  estimatedRate: z.coerce.number().min(0).optional().default(0),
  discount: z.coerce.number().min(0, 'Diskon tidak boleh negatif.').max(100, 'Diskon maksimal 100%.').optional().default(0),
  taxPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').optional(),
  vatTreatment: VatTreatmentField,
  description: z.string().nullable().optional(),
});

export const CreatePurchaseOrderSchema = z.object({
  date: z.string().min(1, 'Tanggal wajib diisi.'),
  partyId: z.string().uuid().nullable().optional(), // null = PO Umum
  expectedDeliveryDate: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
  paymentTermDays: z.coerce.number().int('Termin harus bilangan bulat.').min(0).max(365, 'Termin maksimal 365 hari.').nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  supplierQuoteRef: z.string().max(100, 'No. penawaran maksimal 100 karakter.').nullable().optional(),
  otherCosts: z.coerce.number().min(0, 'Biaya lain tidak boleh negatif.').optional().default(0),
  otherCostsLabel: z.string().max(100).nullable().optional(),
  saveAs: z.enum(['draft', 'submit']).optional().default('submit'),
  items: z.array(PurchaseOrderItemSchema).min(1, 'Minimal satu item.'),
}).superRefine(dateOrder('orderDelivery', 'date', 'expectedDeliveryDate'));

// Short-close PO ("Tutup PO") — alasan wajib.
export const ClosePurchaseOrderSchema = z.object({
  reason: z.string().trim().min(5, 'Alasan penutupan minimal 5 karakter.').max(500),
});

// Revisi Harga Purchase Invoice
// Supplier mengoreksi harga setelah PI submit (barang bisa sudah diproduksi).
// Invoice metadata edit (PUT /sales|purchase/invoices/:id).
// Omitted = keep, null or blank = clear.
export const UpdateInvoiceMetaSchema = z.object({
  notes: z.string().max(5000).nullable().optional(),
  dueDate: z
    .string()
    .nullable()
    .optional()
    .refine((v) => !v || !Number.isNaN(Date.parse(v)), { message: 'Tanggal jatuh tempo tidak valid.' }),
  terms: z.string().max(500).nullable().optional(),
});

// E5-R13 (owner decision #14): rate plus optional discount / PPN / PPh / potongan per line; the
// quantity is not revisable. previewTotalDelta is stored by the approval queue (the total the
// approver saw); sent directly, the revision is refused when it computes another total.
export const RevisePurchaseInvoiceSchema = z.object({
  lines: z.array(z.object({
    itemId: z.string().uuid('ID baris tidak valid.'),
    newRate: z.coerce.number().min(0, 'Harga baru tidak boleh negatif.'),
    discount: z.coerce.number().min(0, 'Diskon tidak boleh negatif.').max(100, 'Diskon maksimal 100%.').optional(),
    taxPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').optional(),
    pphPct: z.coerce.number().min(0, 'PPh tidak boleh negatif.').max(100, 'PPh maksimal 100%.').optional(),
    potonganItem: z.coerce.number().min(0, 'Potongan tidak boleh negatif.').optional(),
    vatTreatment: VatTreatmentField,
  })).min(1, 'Minimal satu baris untuk direvisi.'),
  reason: z.string().min(10, 'Alasan revisi minimal 10 karakter.').max(500),
  previewTotalDelta: z.coerce.number().finite().optional(),
  // The Supplier credit part of that preview (PR-8.P9); refused when the revision makes another.
  previewToCredit: z.coerce.number().finite().min(0, 'Kredit Supplier pratinjau tidak boleh negatif.').optional(),
});

// Preview of a price revision (PR-7.10c): the same lines; the reason may still be empty while the
// user types (it only names the journal, never changes a figure).
export const RevisePurchaseInvoicePreviewSchema = RevisePurchaseInvoiceSchema.omit({ previewTotalDelta: true, previewToCredit: true }).extend({
  reason: z.string().max(500).optional(),
});

// Telegram Notifikasi
// botToken opsional saat update (kosong/undefined = pertahankan yang tersimpan).
export const UpdateTelegramConfigSchema = z.object({
  enabled: z.boolean().optional(),
  botToken: z.string().nullable().optional(),
  chatId: z.string().nullable().optional(),
  notifyApproval: z.boolean().optional(),
  notifyInvoiceOverdue: z.boolean().optional(),
  notifyLowStock: z.boolean().optional(),
  personalEnabled: z.boolean().optional(),
});

export const TestTelegramSchema = z.object({
  botToken: z.string().nullable().optional(),
  chatId: z.string().nullable().optional(),
});

// Pengajuan Pembayaran (Payment Request)
/** A calendar day that exists: 2026-02-31 would otherwise roll over to March and be booked in the wrong month. */
const IsoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Tanggal tidak valid.');
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

const TravelCategorySchema = z.enum(['TRANSPORT', 'LODGING', 'PER_DIEM', 'MEALS', 'OTHER']);

export const PaymentRequestLineSchema = z.object({
  description: z.string().trim().min(1, 'Uraian rincian wajib diisi.').max(500),
  amount: z.number().positive('Nominal harus lebih dari 0.').max(1e13, 'Nominal terlalu besar.'),
  expenseAccountId: z.string().min(1).nullable().optional(),
  costCenterId: z.string().min(1).nullable().optional(),
  expenseDate: IsoDay.nullable().optional(),
  // Perjalanan dinas: kategori + tarif × jumlah (amount = quantity × unitAmount).
  category: TravelCategorySchema.nullable().optional(),
  quantity: z.number().positive().max(1e6).nullable().optional(),
  unitAmount: z.number().positive().max(1e13).nullable().optional(),
});

export const PaymentRequestInputSchema = z.object({
  typeId: z.string().min(1, 'Jenis pengajuan wajib dipilih.'),
  costCenterId: z.string().min(1).nullable().optional(),
  department: optText(100),
  payeeKind: z.enum(['EMPLOYEE', 'VENDOR']),
  partyId: z.string().min(1).nullable().optional(),
  payeeName: z.string().trim().min(1, 'Nama penerima wajib diisi.').max(200),
  /** Number on the Supplier's bill; dropped for employee payees, advances and trips. */
  vendorInvoiceNo: optText(100),
  /** VENDOR_PAYMENT only: pays `invoiceAmount` of this purchase invoice; `lines` stays empty. */
  purchaseInvoiceId: z.string().min(1).nullable().optional(),
  invoiceAmount: z.number().positive('Nominal harus lebih dari 0.').max(1e13, 'Nominal terlalu besar.').nullable().optional(),
  bankName: optText(100),
  bankAccountNo: optText(50),
  bankAccountHolder: optText(200),
  purpose: z.string().trim().min(3, 'Keperluan minimal 3 karakter.').max(1000),
  neededBy: IsoDay.nullable().optional(),
  // Hanya dipakai untuk jenis TRAVEL (diabaikan untuk jenis lain).
  travelDestination: optText(200),
  travelStartDate: IsoDay.nullable().optional(),
  travelEndDate: IsoDay.nullable().optional(),
  travelParticipants: optText(500),
  lines: z.array(PaymentRequestLineSchema).max(100, 'Maksimal 100 baris rincian.'),
  // Not stored: payment_requests.currency keeps its IDR default. Declared so a foreign currency is
  // rejected instead of being stripped and booked as rupiah.
  currency: rupiahOnly('Pengajuan hanya rupiah').optional(),
});

// Lampiran via JSON untuk tool MCP: isi berkas base64 ATAU rujukan lampiran panel chat (tanpa keduanya: lampiran chat terbaru).
// Batas body MCP 256 KB; base64 ~33% lebih besar, jadi berkas > ~180 KB wajib lewat jalur chat.
export const PaymentRequestAttachmentJsonSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255).optional(),
    contentBase64: z.string().min(8, 'contentBase64 kosong.').optional(),
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']).optional(),
    chatAttachmentId: z.string().min(1).max(100).optional(),
    scope: z.enum(['request', 'settlement']).optional(),
  })
  .refine((b) => !(b.contentBase64 && b.chatAttachmentId), { message: 'Pilih salah satu: contentBase64 atau chatAttachmentId.' })
  .refine((b) => !b.contentBase64 || !!b.fileName, { message: 'fileName wajib bila contentBase64 diisi.' });

// Lampiran dokumen transaksi apa pun via JSON (tool MCP att_upload): referenceType+referenceId, lalu isi berkas
// base64 ATAU rujukan lampiran panel chat (tanpa keduanya: lampiran chat terbaru). Batas body MCP 256 KB.
export const AttachmentUploadJsonSchema = z
  .object({
    referenceType: z.string().min(1).max(40),
    referenceId: z.string().min(1).max(100),
    fileName: z.string().trim().min(1).max(255).optional(),
    contentBase64: z.string().min(8, 'contentBase64 kosong.').optional(),
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']).optional(),
    chatAttachmentId: z.string().min(1).max(100).optional(),
  })
  .refine((b) => !(b.contentBase64 && b.chatAttachmentId), { message: 'Pilih salah satu: contentBase64 atau chatAttachmentId.' })
  .refine((b) => !b.contentBase64 || !!b.fileName, { message: 'fileName wajib bila contentBase64 diisi.' });

// Tautan unggah satu lampiran (tool MCP att_upload_link). fileSize (byte), bila diisi, menjadi batas tautannya.
export const AttachmentUploadLinkSchema = z.object({
  referenceType: z.string().min(1).max(40),
  referenceId: z.string().min(1).max(100),
  fileName: z.string().trim().min(1, 'fileName wajib diisi.').max(255),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  fileSize: z.coerce.number().int('fileSize harus bilangan bulat (byte).').positive('fileSize harus lebih dari 0.').max(5 * 1024 * 1024, 'Ukuran file maksimal 5 MB.').optional(),
});

// Pertanggungjawaban uang muka / perjalanan dinas (settlement)
export const PaymentRequestSettlementLineSchema = z.object({
  description: z.string().trim().min(1, 'Uraian realisasi wajib diisi.').max(500),
  amount: z.number().positive('Nominal harus lebih dari 0.').max(1e13, 'Nominal terlalu besar.'),
  expenseDate: IsoDay.nullable().optional(),
  category: TravelCategorySchema.nullable().optional(),
  plannedLineId: z.string().min(1).nullable().optional(),
  expenseAccountId: z.string().min(1).nullable().optional(),
});

export const PaymentRequestSettlementDraftSchema = z.object({
  note: optText(1000),
  deadline: IsoDay.nullable().optional(),
  lines: z.array(PaymentRequestSettlementLineSchema).max(100, 'Maksimal 100 baris realisasi.'),
});

const LineAccountsSchema = z.array(z.object({ id: z.string().min(1), expenseAccountId: z.string().min(1).nullable() })).max(100);

/** Finance preview of the settlement journal (nothing is saved). */
export const PaymentRequestSettlementPreviewSchema = z.object({
  /** Default today: decides the month each expense is booked in. */
  settlementDate: IsoDay.nullable().optional(),
  lineAccounts: LineAccountsSchema.optional(),
  cashAccountId: z.string().min(1).nullable().optional(),
});

/** Finance step: verify accounts, record the cash movement (if any) and post. */
export const PaymentRequestSettlementPostSchema = z.object({
  settlementDate: IsoDay,
  lineAccounts: LineAccountsSchema.optional(),
  cashAccountId: z.string().min(1).nullable().optional(),
  reference: optText(100),
  note: optText(1000),
});

/** Finance confirms the request is another bill than the open purchase invoices it looked at (numbers). */
const duplicateBillAckFields = {
  duplicateReason: z.string().trim().min(3, 'Alasan minimal 3 karakter.').max(1000).nullable().optional(),
  duplicateInvoices: z.array(z.string().min(1).max(100)).max(100).optional(),
};

export const PaymentRequestDecisionSchema = z.object({
  note: optText(1000),
  /** Finance step only: expense account per line (by line id). */
  lineAccounts: z.array(z.object({ id: z.string().min(1), expenseAccountId: z.string().min(1).nullable() })).max(100).optional(),
  ...duplicateBillAckFields,
});

export const PaymentRequestReasonSchema = z.object({
  reason: z.string().trim().min(3, 'Alasan minimal 3 karakter.').max(1000),
});

export const PaymentRequestVerifySchema = z.object({
  lineAccounts: z.array(z.object({ id: z.string().min(1), expenseAccountId: z.string().min(1).nullable() })).min(1).max(100),
});

export const PaymentRequestPaySchema = z.object({
  cashAccountId: z.string().min(1, 'Akun kas/bank wajib dipilih.'),
  paymentDate: IsoDay,
  reference: optText(100),
  ...duplicateBillAckFields,
});

export const PaymentRequestTypeSchema = z.object({
  code: z.string().trim().min(2).max(20).regex(/^[A-Z0-9_-]+$/, 'Kode hanya huruf besar, angka, _ atau -.'),
  name: z.string().trim().min(2).max(100),
  kind: z.enum(['REIMBURSEMENT', 'VENDOR_PAYMENT', 'CASH_ADVANCE', 'TRAVEL', 'OTHER']),
  description: optText(500),
  defaultExpenseAccountId: z.string().min(1).nullable().optional(),
  requiresAttachment: z.boolean().default(false),
  // Always on for the advance kinds: the route fills it, and refuses false there.
  requiresSettlement: z.boolean().optional(),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(9999).default(0),
});

/** The defaults are for a new type only: an edit without these fields keeps the stored values. */
export const UpdatePaymentRequestTypeSchema = PaymentRequestTypeSchema.extend({
  requiresAttachment: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

/** Opening balance of an employee advance: names money the ledger already holds, no journal. */
export const EmployeeAdvanceOpeningSchema = z.object({
  employeeId: z.string({ error: 'Karyawan wajib dipilih.' }).min(1, 'Karyawan wajib dipilih.'),
  amount: z.number().min(0.01, 'Nominal harus lebih dari 0.').max(1e13, 'Nominal terlalu besar.'),
  /** Default: the cut-over date. */
  asOf: IsoDay.optional(),
  notes: optText(500),
});

// Tagihan EAM (Pengajuan Pembayaran > Tagihan EAM)
export const EamPaySchema = z.object({
  method: z.enum(['JOURNAL', 'PURCHASE_INVOICE']),
  accountId: z.string().min(1).optional().nullable(),
  creditAccountId: z.string().min(1).optional().nullable(),
  partyId: z.string().min(1).optional().nullable(),
  amount: z.number().positive().optional().nullable(),
  /** An amount other than the bill's is its final one; refused without (GA_BILL_AMOUNT_DIFFERS). */
  confirmFinalAmount: z.boolean().optional(),
  // gaFinance asks for a real payment date, except for a service journal (dated by its log).
  date: z.string().optional().nullable(),
  dueDate: z.string().optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
});

// CRM
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.');

export const CrmContactSchema = z.object({
  name: z.string().trim().min(1, 'Nama kontak wajib diisi.').max(120),
  position: z.string().max(120).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  email: z.string().email('Email tidak valid.').or(z.literal('')).nullable().optional(),
  isPrimary: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const CrmActivityCreateSchema = z.object({
  partyId: z.string().uuid('Customer tidak valid.').nullable().optional(),
  inquiryId: z.string().uuid('Pertanyaan Customer tidak valid.').nullable().optional(),
  contactId: z.string().uuid('Kontak tidak valid.').nullable().optional(),
  type: z.enum(['Telepon', 'WhatsApp', 'Kunjungan', 'Email', 'Catatan']),
  summary: z.string().trim().min(1, 'Ringkasan aktivitas wajib diisi.').max(2000),
  outcome: z.string().max(1000).nullable().optional(),
  occurredAt: IsoDateSchema.nullable().optional(),
  nextFollowUpDate: IsoDateSchema.nullable().optional(),
  source: z.enum(['form', 'aira']).optional(),
});

export const CrmFollowupSettleSchema = z.object({
  kind: z.enum(['inquiry', 'party']),
  id: z.string().uuid('Id tidak valid.'),
  snoozeTo: IsoDateSchema.nullable().optional(),
});

export const CrmPartyProfileSchema = z.object({
  salesOwnerId: z.string().uuid('PIC sales tidak valid.').nullable().optional(),
  reorderCycleDays: z.number().int().min(1, 'Siklus order minimal 1 hari.').max(730).nullable().optional(),
  reorderSnoozedUntil: IsoDateSchema.nullable().optional(),
});

export const CrmBulkOwnerSchema = z.object({
  partyIds: z.array(z.string().uuid()).min(1, 'Pilih minimal satu Customer.').max(500),
  salesOwnerId: z.string().uuid('PIC sales tidak valid.').nullable(),
});

export const CrmSettingsSchema = z.object({
  reminderEnabled: z.boolean(),
  reminderTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Jam pengingat harus HH:MM.'),
  reminderDays: z.array(z.number().int().min(1).max(7)).max(7),
  quotationNoReplyDays: z.number().int().min(1, 'Minimal 1 hari.').max(60),
  reorderToleranceFactor: z.number().min(1, 'Faktor toleransi minimal 1.').max(5),
  reorderMinInvoices: z.number().int().min(2, 'Minimal 2 invoice.').max(20),
});
