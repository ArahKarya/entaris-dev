// What a successful agent write recorded: document id, number and rupiah value, read from the answer of
// its route (plan step 13 PR-13.O4). What the answer does not say stays empty and is shown as "nilai
// tidak diketahui"; nothing is guessed. Facts only inform the call history and the daily summary: they
// decide nothing, and reading them never fails a call.

import { Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { CLOSED_AS_RECORDED } from './callLog';
import { pickRef } from './queue';

export interface PostedFacts {
  docId?: string;
  docNumber?: string;
  /** Rupiah with 2 decimals. '0.00' without a document = the answer says that nothing was posted. */
  amount?: string;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v);

/** Tables that say what an answer leaves out: a cancel mostly returns only the document id. */
const DOCUMENTS = {
  payment: ['payments', 'payment_number', 'amount', 'payment_type::text'],
  salesInvoice: ['sales_invoices', 'invoice_number', 'grand_total'],
  purchaseInvoice: ['purchase_invoices', 'invoice_number', 'grand_total'],
  journal: ['journal_entries', 'entry_number', '(SELECT SUM(i.debit) FROM journal_entry_accounts i WHERE i.journal_entry_id = d.id)'],
  salesReturn: ['sales_returns', 'return_number', 'total_return'],
  purchaseReturn: ['purchase_returns', 'return_number', '(d.ap_reduced_amount + d.accrual_reduced_amount + d.credit_created_amount)'],
  goodsReceipt: ['goods_receipts', 'stt_number'],
  deliveryOrder: ['delivery_orders', 'do_number'],
  stockMovement: ['stock_movements', 'movement_number', 'total_value'],
  stockOpname: ['stock_opnames', 'opname_number'],
  productionRun: ['production_runs', 'run_number'],
  guarantee: ['project_guarantees', 'guarantee_number', 'amount'],
  arAdjustment: ['ar_adjustments', 'adjustment_number', 'amount'],
  customerApplication: ['customer_deposit_applications', 'NULL::text', 'applied_amount'],
  vendorApplication: ['vendor_deposit_applications', 'NULL::text', 'applied_amount'],
} as const satisfies Record<string, readonly [table: string, number: string, amount?: string, kind?: string]>;
export type DocumentTable = keyof typeof DOCUMENTS;

export interface PostingTool {
  /** Kind of posting, as the daily summary groups it. */
  label: string;
  table?: DocumentTable;
  /** Field of the answer that holds the document (or a list: its first one), when it is not the answer itself. */
  at?: string;
  /** Field with the document id, when it is not `id`. */
  id?: string;
  /** Argument naming the document of an answer without an id; `id` unless said otherwise. */
  arg?: string;
  /** Values that add up to the amount; without this the document total (grandTotal, totalAmount). */
  amount?: (doc: Rec, answer: Rec) => unknown[];
  /** False = the answer says that nothing was posted (dry run, nothing due, a registration without a journal). */
  posts?: (answer: Rec) => boolean;
  /** The same, told by the arguments instead of the answer. */
  postsWith?: (args: Rec) => boolean;
  cancels?: true;
  /** Shown under "Kendali yang diubah agen" instead of among the postings. */
  control?: true;
}

const fields = (...keys: string[]) => (d: Rec): unknown[] => keys.map((k) => d[k]);
const debits = (d: Rec): unknown[] => (Array.isArray(d.items) ? d.items.map((i) => (isRec(i) ? i.debit : null)) : []);
/**
 * A tax or material request keeps what was paid. A service log paid in cash answers with its journal; one
 * paid by purchase invoice may be billed at another amount than its own cost, which is never told instead.
 */
const eamBillAmount = (d: Rec): unknown[] => (Array.isArray(d.items) ? debits(d) : [d.postedAmount ?? d.paidAmount]);
const cancel = (label: string, rest: Partial<PostingTool> = {}): PostingTool => ({ label, cancels: true, ...rest });
const DEPOSIT_REFUND: Omit<PostingTool, 'label'> = { table: 'payment', id: 'refundPaymentId', amount: fields('offsetApplied', 'cashRefunded') };
const BY_JOURNAL = { table: 'journal', id: 'journalEntryId' } as const;

/** Tools that write or void journals, money documents or stock. Drafts and requests are not here. */
export const POSTING_TOOLS: Readonly<Record<string, PostingTool>> = {
  si_create: { label: 'Invoice penjualan', table: 'salesInvoice' },
  si_cancel: cancel('Invoice penjualan', { table: 'salesInvoice' }),
  si_close_remainder: { label: 'Penyesuaian piutang', table: 'arAdjustment', at: 'adjustment', amount: fields('amount') },
  si_close_remainder_cancel: cancel('Penyesuaian piutang', { table: 'arAdjustment' }),
  // A return of goods that were not billed yet has no receivable: its value stays unknown instead of 0.
  sret_create: { label: 'Retur penjualan', table: 'salesReturn', amount: (d) => [d.deliveryOrderId ? null : d.totalReturn] },
  sret_cancel: cancel('Retur penjualan', { table: 'salesReturn' }),
  do_create: { label: 'Surat Jalan', table: 'deliveryOrder' },
  so_generate_do: { label: 'Surat Jalan', table: 'deliveryOrder' },
  do_update: { label: 'Perubahan Surat Jalan', table: 'deliveryOrder' },
  do_cancel: cancel('Surat Jalan', { table: 'deliveryOrder' }),
  pi_create: { label: 'Invoice pembelian', table: 'purchaseInvoice' },
  pi_revise_price: { label: 'Revisi harga Invoice pembelian (selisih)', amount: (d) => [isRec(d.revision) ? d.revision.totalDelta : null] },
  pi_cancel: cancel('Invoice pembelian', { table: 'purchaseInvoice' }),
  pret_create: { label: 'Retur pembelian', table: 'purchaseReturn', amount: fields('apReducedAmount', 'accrualReducedAmount', 'creditCreatedAmount') },
  pret_cancel: cancel('Retur pembelian', { table: 'purchaseReturn' }),
  gr_create: { label: 'Penerimaan barang (STT)', table: 'goodsReceipt' },
  gr_cancel: cancel('Penerimaan barang (STT)', { table: 'goodsReceipt' }),
  pay_record: { label: 'Pembayaran', table: 'payment', amount: fields('amount') },
  pay_cancel: cancel('Pembayaran', { table: 'payment' }),
  pay_rest_decide: { label: 'Keputusan kelebihan bayar', amount: fields('amount'), posts: (a) => a.decision !== 'leave' },
  pay_rest_decision_cancel: cancel('Keputusan kelebihan bayar'),
  cdep_apply: { label: 'Pemakaian uang muka Customer', table: 'customerApplication', amount: fields('appliedAmount') },
  cdep_apply_cancel: cancel('Pemakaian uang muka Customer', { table: 'customerApplication' }),
  cdep_refund: { label: 'Penyelesaian uang muka Customer', ...DEPOSIT_REFUND },
  cdep_refund_cancel: cancel('Refund uang muka Customer', { ...BY_JOURNAL, amount: fields('amount') }),
  cdep_refund_payment_cancel: cancel('Refund uang muka Customer', { table: 'payment', amount: fields('amount') }),
  cdep_cancel: cancel('Uang muka Customer', { table: 'payment' }),
  vdep_apply: { label: 'Pemakaian uang muka Supplier', table: 'vendorApplication', amount: fields('appliedAmount') },
  vdep_apply_cancel: cancel('Pemakaian uang muka Supplier', { table: 'vendorApplication' }),
  vdep_refund: { label: 'Penyelesaian uang muka Supplier', ...DEPOSIT_REFUND },
  vdep_refund_cancel: cancel('Refund uang muka Supplier', { ...BY_JOURNAL, amount: fields('amount') }),
  vdep_refund_payment_cancel: cancel('Refund uang muka Supplier', { table: 'payment', amount: fields('amount') }),
  vdep_cancel: cancel('Uang muka Supplier', { table: 'payment' }),
  je_create: { label: 'Jurnal', table: 'journal', amount: debits },
  je_cancel: cancel('Jurnal', { table: 'journal' }),
  rec_execute: { label: 'Jurnal berulang', table: 'journal', at: 'result', amount: debits, posts: (a) => a.success !== false },
  kas_draft_posting: { label: 'Buku kas', id: 'draftId', posts: (a) => Number(a.postedCount) > 0 },
  payreq_pay: { label: 'Pembayaran Pengajuan Pembayaran' },
  payreq_cancel: cancel('Beban Pengajuan Pembayaran', { amount: fields('accrualVoided'), posts: (a) => a.accrualVoided !== undefined }),
  payreq_cancel_payment: cancel('Pembayaran Pengajuan Pembayaran'),
  payreq_settlement_post: { label: 'Pertanggungjawaban Pengajuan Pembayaran', amount: fields('settlementRealized') },
  payreq_settlement_cancel_posting: cancel('Pertanggungjawaban Pengajuan Pembayaran', { amount: () => [] }),
  eambill_pay: { label: 'Tagihan aset umum', at: 'data', amount: eamBillAmount },
  eambill_cancel: cancel('Tagihan aset umum', { at: 'data', amount: () => [] }),
  ga_veh_post_service_journal: { label: 'Jurnal servis kendaraan', table: 'journal', at: 'journalEntry' },
  ga_veh_add_service: { label: 'Jurnal servis kendaraan', table: 'journal', at: 'journalEntry', posts: (a) => isRec(a.journalEntry) },
  ga_veh_cancel_service_journal: cancel('Jurnal servis kendaraan', { arg: 'sid' }),
  pg_create: { label: 'Uang jaminan proyek', table: 'guarantee', amount: fields('amount'), posts: (a) => !!a.journalEntryId },
  pg_cancel: cancel('Uang jaminan proyek', { table: 'guarantee' }),
  pg_settle: { label: 'Pengembalian uang jaminan', at: 'settlement', amount: fields('returnAmount', 'forfeitAmount') },
  pg_settlement_cancel: cancel('Pengembalian uang jaminan'),
  fa_create: { label: 'Aset tetap', amount: fields('acquisitionCost'), posts: (a) => isRec(a.acquisitionJournalEntry) },
  fa_import: { label: 'Impor aset tetap', at: 'created', posts: (a) => Array.isArray(a.created) && a.created.some((c) => isRec(c) && !!c.journalEntryId) },
  fa_cancel_registration: cancel('Aset tetap', { posts: (a) => !!a.voidedJournal }),
  fa_depreciate: { label: 'Penyusutan', ...BY_JOURNAL },
  fa_depreciation_arrears: { label: 'Penyusutan susulan' },
  fa_depreciate_bulk: { label: 'Penyusutan', posts: (a) => a.dryRun !== true && Number(a.posted) > 0 },
  fa_depreciation_cancel: cancel('Penyusutan', { ...BY_JOURNAL, amount: fields('amount') }),
  fa_confirm_legacy: { label: 'Penyusutan susulan aset lama', postsWith: (args) => args.closedMonths === 'ARREARS' },
  fa_dispose: { label: 'Pelepasan aset (harga jual)', id: 'journalEntryId', amount: fields('disposalAmount') },
  fa_dispose_cancel: cancel('Pelepasan aset', { id: 'journalEntryId' }),
  inv_mov_create: { label: 'Mutasi stok', table: 'stockMovement', amount: fields('totalValue') },
  inv_mov_update: { label: 'Perubahan mutasi stok', table: 'stockMovement', amount: fields('totalValue') },
  inv_mov_cancel: cancel('Mutasi stok', { table: 'stockMovement' }),
  opn_create: { label: 'Stok opname', table: 'stockOpname' },
  opn_draft_post: { label: 'Stok opname', table: 'stockOpname' },
  opn_cancel: cancel('Stok opname', { table: 'stockOpname' }),
  stf_create: { label: 'Transfer stok' },
  stf_cancel: cancel('Transfer stok'),
  prod_draft_post: { label: 'Produksi', table: 'productionRun' },
  prod_run_update: { label: 'Perubahan produksi', table: 'productionRun' },
  prod_run_cancel: cancel('Produksi', { table: 'productionRun' }),
  coa_set_balance: { label: 'Saldo awal', at: 'opening', control: true },
  period_lock_set: { label: 'Kunci periode', control: true },
  fy_close: { label: 'Tutup buku', control: true },
  fy_reopen: cancel('Tutup buku', { control: true }),
  sysacct_update: { label: 'Pemindahan akun sistem', control: true, posts: (a) => Array.isArray(a.transfers) && a.transfers.length > 0 },
  sysacct_sweep: { label: 'Pemindahan akun sistem', control: true, posts: (a) => Array.isArray(a.transfers) && a.transfers.length > 0 },
};

/** Document numbers pickRef does not know. */
const NUMBER_FIELDS = [
  'paymentNumber', 'refundPaymentNumber', 'entryNumber', 'journalNumber', 'returnNumber', 'sttNumber', 'movementNumber', 'transferNumber', 'opnameNumber',
  'guaranteeNumber', 'adjustmentNumber', 'assetNumber', 'quotationNumber', 'soNumber', 'proformaNumber', 'docNumber', 'code',
];
const MAX_TEXT = 100;
/** amount is NUMERIC(20,2). */
const MAX_AMOUNT = new Prisma.Decimal(10).pow(18);

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, MAX_TEXT) : undefined);

/** Sum of rupiah values as the answer gives them (number or decimal text); undefined when one is missing. */
function money(values: readonly unknown[]): string | undefined {
  if (!values.length || values.some((v) => (typeof v !== 'number' && typeof v !== 'string') || v === '' || !Number.isFinite(Number(v)))) return undefined;
  const sum = values.reduce<Prisma.Decimal>((s, v) => s.plus(v as string | number), new Prisma.Decimal(0));
  return sum.abs().lt(MAX_AMOUNT) ? sum.toFixed(2) : undefined;
}

function readFacts(name: string, args: Rec | null, answer: Rec): PostedFacts {
  const tool = POSTING_TOOLS[name];
  // An answer without a body, or a call whose arguments are gone, says nothing either way.
  const silent = !Object.keys(answer).length;
  if (tool?.posts && !silent && !tool.posts(answer)) return { amount: '0.00' };
  if (tool?.postsWith && args && !tool.postsWith(args)) return { amount: '0.00' };
  const at = tool?.at ? answer[tool.at] : answer;
  const inner: unknown = Array.isArray(at) ? at[0] : at;
  const doc = isRec(inner) ? inner : {};
  const ref = pickRef(doc);
  // The argument may name the source of what was made: without an answer only a cancel is sure of its document.
  const named = !silent || !tool || tool.cancels ? args?.[tool?.arg ?? 'id'] : undefined;
  const docId = text(tool?.id ? doc[tool.id] : ref.id) ?? text(named);
  const docNumber = text(ref.number) ?? NUMBER_FIELDS.map((k) => text(doc[k])).find(Boolean);
  const amount = money(tool?.amount ? tool.amount(doc, answer) : [doc.grandTotal ?? doc.totalAmount]);
  return { ...(docId ? { docId } : {}), ...(docNumber ? { docNumber } : {}), ...(amount ? { amount } : {}) };
}

/** Facts of a write its route carried out; `args` null = not known any more. Empty for a 202: that only queued a request for approval. Never throws. */
export function postedFacts(name: string, args: Record<string, unknown> | null, status: number, answer: unknown): PostedFacts {
  if (status < 200 || status >= 300 || status === 202) return {};
  try {
    return readFacts(name, args, isRec(answer) ? answer : {});
  } catch (err) {
    logger.error({ err, tool: name }, 'MCP: dokumen hasil panggilan tidak terbaca');
    return {};
  }
}

/** Calls that went through: carried out at once, after an approval, or closed by a person as recorded. */
export const WENT_THROUGH: Prisma.McpCallLogWhereInput = {
  OR: [
    { decision: { in: ['allowed', 'queued'] }, httpStatus: { gte: 200, lt: 300, not: 202 } },
    { decision: 'allowed', error: { endsWith: CLOSED_AS_RECORDED }, OR: [{ httpStatus: null }, { httpStatus: { gte: 300 } }] },
  ],
};

/** A person closed the call as recorded; its row may still hold the status of the failure. */
export const closedAsRecorded = (r: { decision: string; error: string | null }): boolean => r.decision === 'allowed' && !!r.error?.endsWith(CLOSED_AS_RECORDED);

/** The same as WENT_THROUGH, for a row already read. */
export function wentThrough(r: { decision: string; httpStatus: number | null; error: string | null }): boolean {
  const ok = r.httpStatus !== null && r.httpStatus >= 200 && r.httpStatus < 300;
  if (ok) return r.httpStatus !== 202 && (r.decision === 'allowed' || r.decision === 'queued');
  return closedAsRecorded(r);
}

/** Tools that may go through without posting anything. */
const MAY_POST_NOTHING = Object.keys(POSTING_TOOLS).filter((name) => POSTING_TOOLS[name].posts || POSTING_TOOLS[name].postsWith);

/** Whether a call that went through posted anything is not known: its answer was not read (a call from before the history kept documents). */
export const postingUnknown = (tool: string, f: PostedFacts): boolean => MAY_POST_NOTHING.includes(tool) && !f.docId && !f.docNumber && !f.amount;

/** Calls that posted something for certain (filter "hanya posting" of the call history). */
export const POSTED: Prisma.McpCallLogWhereInput = {
  tool: { in: Object.keys(POSTING_TOOLS) },
  AND: [WENT_THROUGH, { OR: [{ amount: null }, { amount: { not: 0 } }, { docId: { not: null } }, { docNumber: { not: null } }] }, { NOT: { tool: { in: MAY_POST_NOTHING }, docId: null, docNumber: null, amount: null } }],
};

export const nothingPosted = (f: PostedFacts): boolean => !f.docId && !f.docNumber && f.amount !== undefined && Number(f.amount) === 0;

export interface NamedFacts extends PostedFacts {
  /** payment_type of a payment. */
  paymentType?: string;
}

/** Number and value the answer left out, read from the document itself. Answers in the order of `rows`. */
export async function completeFacts(rows: readonly { tool: string; facts: PostedFacts }[]): Promise<NamedFacts[]> {
  const ids = new Map<DocumentTable, Set<string>>();
  const tableOf = (tool: string) => POSTING_TOOLS[tool]?.table;
  for (const { tool, facts } of rows) {
    const table = tableOf(tool);
    const complete = facts.docNumber && facts.amount && table !== 'payment';
    if (table && facts.docId && !complete) ids.set(table, (ids.get(table) ?? new Set()).add(facts.docId));
  }
  const found = new Map<string, { number: string | null; amount: Prisma.Decimal | null; kind: string | null }>();
  for (const [name, wanted] of ids) {
    const [table, number, amount = 'NULL::numeric', kind = 'NULL::text']: readonly string[] = DOCUMENTS[name];
    const docs = await prisma.$queryRaw<{ id: string; number: string | null; amount: Prisma.Decimal | null; kind: string | null }[]>`
      SELECT d.id, ${Prisma.raw(number)} AS number, ${Prisma.raw(amount)} AS amount, ${Prisma.raw(kind)} AS kind
        FROM ${Prisma.raw(table)} d WHERE d.id = ANY(${[...wanted]})`;
    for (const { id, ...doc } of docs) found.set(`${name}:${id}`, doc);
  }
  return rows.map(({ tool, facts }) => {
    const doc = found.get(`${tableOf(tool)}:${facts.docId}`);
    const docNumber = facts.docNumber ?? doc?.number;
    const amount = facts.amount ?? doc?.amount?.toFixed(2);
    return { ...facts, ...(docNumber ? { docNumber } : {}), ...(amount ? { amount } : {}), ...(doc?.kind ? { paymentType: doc.kind } : {}) };
  });
}
