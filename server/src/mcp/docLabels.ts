// Nomor dokumen / nama untuk argumen berupa UUID, supaya kartu konfirmasi dan catatan persetujuan
// menyebut "PO-202610-0001" atau "CV Lumbung", bukan "9f1c…". Hanya tampilan: argumen yang dikirim
// ke handler tidak berubah. Gagal cari (tidak ada, DB bermasalah, model tak dikenal) = UUID apa
// adanya, jadi kartu tidak pernah gagal karena ini.

import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import type { QueuedToolPayload } from './queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Model GA memakai cuid (`cmv5hp0u9002frxvdxzhgvvmq`).
const CUID = /^c[a-z0-9]{20,32}$/;
const MAX_LOOKUPS = 8;
const MAX_LABEL = 60;
const LOOKUP_TIMEOUT_MS = 1500;

export interface Source {
  model: string;
  /** kolom yang digabung (spasi) menjadi label */
  fields: string[];
  /** nama tidak unik: tambah 8 karakter awal UUID agar dua entri bernama sama tetap dapat dibedakan */
  ambiguous?: boolean;
  /**
   * Columns that hold a sentence, not a name or number of Entaris: an agent can write one with a tool
   * that runs at once, so an approver reads it apart from the title (requestSummary.ts).
   */
  freeText?: string[];
}

const WORK_ORDER: Source = { model: 'gaWorkOrder', fields: ['code', 'title'], freeText: ['title'] };
const CONTACT: Source = { model: 'partyContact', fields: ['name'], ambiguous: true, freeText: ['name'] };

const PO: Source = { model: 'purchaseOrder', fields: ['poNumber'] };
const SO: Source = { model: 'salesOrder', fields: ['soNumber'] };
const QUOT: Source = { model: 'quotation', fields: ['quotationNumber'] };
const PROFORMA: Source = { model: 'proformaInvoice', fields: ['proformaNumber'] };
const SALES_INV: Source = { model: 'salesInvoice', fields: ['invoiceNumber'] };
const PURCH_INV: Source = { model: 'purchaseInvoice', fields: ['invoiceNumber'] };
const PAYMENT: Source = { model: 'payment', fields: ['paymentNumber'] };
const DO: Source = { model: 'deliveryOrder', fields: ['doNumber'] };
const PARTY: Source = { model: 'party', fields: ['name'], ambiguous: true };
const WAREHOUSE: Source = { model: 'warehouse', fields: ['name'], ambiguous: true };
const ACCOUNT: Source = { model: 'account', fields: ['accountNumber', 'name'] };

const GA_ASSET: Source = { model: 'gaAsset', fields: ['code', 'name'] };
const GA_LOCATION: Source = { model: 'gaLocation', fields: ['code', 'name'] };
const USER: Source = { model: 'user', fields: ['fullName'], ambiguous: true };

/** Argumen `id` ditentukan oleh path handler sebelum `/:id` (`/api/<path>/:id/...`). */
const ID_BY_RESOURCE: Record<string, Source> = {
  'purchase-orders': PO,
  'sales-orders': SO,
  quotations: QUOT,
  'proforma-invoices': PROFORMA,
  'sales/invoices': SALES_INV,
  'purchase/invoices': PURCH_INV,
  payments: PAYMENT,
  'customer-deposits': PAYMENT,
  'vendor-deposits': PAYMENT,
  // The refund Payment of a deposit (PR-8.D3a: POST /<side>-deposits/refunds/:id/cancel).
  'customer-deposits/refunds': PAYMENT,
  'vendor-deposits/refunds': PAYMENT,
  'delivery-orders': DO,
  'payment-requests': { model: 'paymentRequest', fields: ['number'] },
  'goods-receipts': { model: 'goodsReceipt', fields: ['sttNumber'] },
  'sales-returns': { model: 'salesReturn', fields: ['returnNumber'] },
  'purchase/returns': { model: 'purchaseReturn', fields: ['returnNumber'] },
  journals: { model: 'journalEntry', fields: ['entryNumber'] },
  'fiscal-years': { model: 'fiscalYear', fields: ['name'], ambiguous: true },
  parties: PARTY,
  'stock-transfers': { model: 'stockTransfer', fields: ['transferNumber'] },
  inquiries: { model: 'inquiry', fields: ['inquiryNumber'] },
  'crm/parties': PARTY,
  'crm/contacts': CONTACT,
  'crm/activities': { model: 'crmActivity', fields: ['summary'], ambiguous: true, freeText: ['summary'] },
  'project-guarantees': { model: 'projectGuarantee', fields: ['guaranteeNumber'] },
  'cash-book-drafts': { model: 'cashBookDraft', fields: ['draftNumber'] },
  'cash-book-drafts/rows': { model: 'cashBookDraftRow', fields: ['description'], ambiguous: true, freeText: ['description'] },
  'stock-opname': { model: 'stockOpname', fields: ['opnameNumber'] },
  'stock-opname/drafts': { model: 'stockOpnameDraft', fields: ['draftNumber'] },
  'fixed-assets': { model: 'fixedAsset', fields: ['assetNumber', 'name'] },
  warehouses: WAREHOUSE,
  coa: ACCOUNT,
  // The requester may type the number of a document Entaris does not know.
  'approvals/requests': { model: 'approvalRequest', fields: ['documentNumber'], freeText: ['documentNumber'] },
  recurring: { model: 'recurringTemplate', fields: ['name'], ambiguous: true, freeText: ['name'] },
  'service-items': { model: 'serviceItem', fields: ['code', 'name'] },
  'payment-request-types': { model: 'paymentRequestType', fields: ['code', 'name'] },
  'tax/config': { model: 'taxConfig', fields: ['name'], ambiguous: true },
  'inventory/items': { model: 'inventoryItem', fields: ['code', 'name'] },
  'inventory/machines': { model: 'machine', fields: ['code', 'name'] },
  'inventory/movements': { model: 'stockMovement', fields: ['movementNumber'] },
  'inventory/production-runs': { model: 'productionRun', fields: ['runNumber'] },
  'inventory/production-runs/drafts': { model: 'productionRunDraft', fields: ['draftNumber'] },
  'inventory/production-processes': { model: 'productionProcess', fields: ['name'], ambiguous: true },
  'inventory/production-cost-standards': { model: 'productionCostStandard', fields: ['name'], ambiguous: true },
  // GA: kendaraan, gedung dan peralatan memakai id aset GA di path-nya.
  'ga/assets': GA_ASSET,
  'ga/vehicle/assets': GA_ASSET,
  'ga/building/assets': GA_ASSET,
  'ga/equipment/assets': GA_ASSET,
  'ga/material-requests': { model: 'gaMaterialRequest', fields: ['code'] },
  'ga/maintenance/work-orders': WORK_ORDER,
  'ga/documents': { model: 'gaDocument', fields: ['code', 'title'], freeText: ['title'] },
  'ga/inventory/items': { model: 'gaInventoryItem', fields: ['sku', 'name'] },
  'ga/master/branches': { model: 'gaBranch', fields: ['code', 'name'] },
  'ga/master/cost-centers': { model: 'gaCostCenter', fields: ['code', 'name'] },
  'ga/master/locations': GA_LOCATION,
  'ga/master/asset-categories': { model: 'gaAssetCategory', fields: ['code', 'name'] },
  'ga/master/document-types': { model: 'gaDocumentType', fields: ['code', 'name'] },
  'ga/master/inventory-categories': { model: 'gaInventoryCategory', fields: ['code', 'name'] },
};

/** Argumen bernama khusus berarti sama di semua tool. Nama yang dipakai untuk tabel berbeda di tool
 *  berbeda (itemId, categoryId, typeId, documentId) sengaja tidak dipetakan. */
const BY_NAME: Record<string, Source> = {
  partyId: PARTY,
  inquiryId: { model: 'inquiry', fields: ['inquiryNumber'] },
  contactId: CONTACT,
  warehouseId: WAREHOUSE,
  fromWarehouseId: WAREHOUSE,
  toWarehouseId: WAREHOUSE,
  accountId: ACCOUNT,
  cashAccountId: ACCOUNT,
  creditAccountId: ACCOUNT,
  offsetAccountId: ACCOUNT,
  costAccountId: ACCOUNT,
  parentId: ACCOUNT,
  purchaseOrderId: PO,
  salesOrderId: SO,
  quotationId: QUOT,
  salesInvoiceId: SALES_INV,
  purchaseInvoiceId: PURCH_INV,
  deliveryOrderId: DO,
  depositPaymentId: PAYMENT,
  refundSourcePaymentId: PAYMENT,
  assetAccountId: ACCOUNT,
  depreciationAccountId: ACCOUNT,
  accumulatedDepAccountId: ACCOUNT,
  proceedsAccountId: ACCOUNT,
  buyerPartyId: PARTY,
  counterAccountId: ACCOUNT,
  acquisitionJournalEntryId: { model: 'journalEntry', fields: ['entryNumber'] },
  acquisitionPurchaseInvoiceId: PURCH_INV,
  defaultExpenseAccountId: ACCOUNT,
  returnAccountId: ACCOUNT,
  expenseAccountId: ACCOUNT,
  machineId: { model: 'machine', fields: ['code', 'name'] },
  assetId: GA_ASSET,
  gaAssetId: GA_ASSET,
  workOrderId: WORK_ORDER,
  branchId: { model: 'gaBranch', fields: ['code', 'name'] },
  costCenterId: { model: 'gaCostCenter', fields: ['code', 'name'] },
  locationId: GA_LOCATION,
  fromLocationId: GA_LOCATION,
  toLocationId: GA_LOCATION,
  picUserId: USER,
  assignedToId: USER,
  employeeId: USER,
  inspectorUserId: USER,
};

/** Dipakai tes untuk memastikan semua model/kolom di atas masih ada di skema Prisma. */
export const LABEL_SOURCES: Source[] = [...Object.values(ID_BY_RESOURCE), ...Object.values(BY_NAME)];

/** Path sebelum `/:id` pertama (`sales/invoices`, `ga/vehicle/assets`). Path yang tidak dipetakan
 *  (`project-guarantees/settlements`, `customer-deposits/apply`) tidak diberi label. */
function resourceOf(handler: string | undefined): string | undefined {
  return /\/api\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\/:id(?:\/|$)/.exec(handler ?? '')?.[1];
}

/** Label berasal dari data yang bisa ditulis pihak lain (nama Supplier/Customer, hasil impor):
 *  satu baris, tanpa karakter kontrol, pendek. */
function tidy(text: string): string {
  const flat = text.replace(/[\p{C}\s]+/gu, ' ').trim();
  return flat.length > MAX_LABEL ? `${flat.slice(0, MAX_LABEL - 1)}…` : flat;
}

export interface DocLabel {
  /** Number and/or name, as shown to the user who makes the call. */
  label: string;
  /** The same without the free text of the record: its code, or `#` and 8 characters. */
  plain: string;
  /** That free text. */
  written?: string;
}

async function labelOf(source: Source, id: string): Promise<DocLabel | undefined> {
  try {
    const delegate = (prisma as unknown as Record<string, { findUnique(a: unknown): Promise<Record<string, unknown> | null> }>)[source.model];
    const select = Object.fromEntries(source.fields.map((f) => [f, true]));
    const row = await delegate.findUnique({ where: { id }, select });
    if (!row) return undefined;
    const { fields, freeText = [], ambiguous } = source;
    const join = (names: string[]) => tidy(names.map((f) => row[f]).filter((v) => typeof v === 'string' && v.trim()).join(' '));
    const text = join(fields);
    if (!text) return undefined;
    const short = `#${id.slice(0, 8)}`;
    const label = ambiguous ? `${text} (${short})` : text;
    return freeText.length === 0 ? { label, plain: label } : { label, plain: join(fields.filter((f) => !freeText.includes(f))) || short, written: join(freeText) || undefined };
  } catch (error) {
    logger.debug({ error, model: source.model }, 'docLabels: lookup gagal, UUID dipertahankan');
    return undefined;
  }
}

/** `/:id/.../:sid`: yang diubah adalah sub-rekaman `:sid`, dan route tidak selalu memeriksa bahwa ia
 *  milik `:id`; label `id` bisa menunjuk induk yang salah, jadi dilewati. */
export function idIsSubRecord(handler: string | undefined): boolean {
  const after = (handler ?? '').split('/:id')[1] ?? '';
  return /\/:[a-zA-Z]/.test(after);
}

/** Sumber label untuk argumen `name` pada tool dengan path `resource`; undefined = tidak diberi label. */
export function sourceFor(resource: string | undefined, name: string): Source | undefined {
  return name === 'id' ? (resource ? ID_BY_RESOURCE[resource] : undefined) : BY_NAME[name];
}

export { resourceOf };

/** Number the server gave the document a call's path names with `:id`. Not a name, and not the number on a request: those can be typed by the caller. */
export async function documentNumberOf(handler: string | undefined, args: Record<string, unknown>): Promise<string | undefined> {
  const source = idIsSubRecord(handler) ? undefined : sourceFor(resourceOf(handler), 'id');
  if (typeof args.id !== 'string' || !source || source.model === 'approvalRequest' || !source.fields.every((f) => /number$/i.test(f))) return undefined;
  return (await labelOf(source, args.id))?.plain;
}

/** Label per argumen yang berisi UUID yang dikenal; yang tidak ketemu tidak ada di hasilnya. */
export async function labelArgs(handler: string | undefined, args: Record<string, unknown>): Promise<Record<string, DocLabel>> {
  const resource = idIsSubRecord(handler) ? undefined : resourceOf(handler);
  const jobs: Array<[string, Source, string]> = [];
  for (const [name, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !(UUID.test(value) || CUID.test(value))) continue;
    const source = sourceFor(resource, name);
    if (source && jobs.length < MAX_LOOKUPS) jobs.push([name, source, value]);
  }
  // Lambat = pakai UUID; kartu tidak boleh menunggu DB hanya demi label.
  const timeout = new Promise<undefined[]>((resolve) => setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS).unref());
  const labels = await Promise.race([Promise.all(jobs.map(([, source, id]) => labelOf(source, id))), timeout]);
  return Object.fromEntries(jobs.flatMap(([name], i) => (labels[i] ? [[name, labels[i]]] : [])));
}

/**
 * Salinan args untuk ditampilkan: UUID yang dikenal diganti nomor/nama. Selalu menghasilkan objek
 * baru; yang tidak ketemu dibiarkan.
 */
export async function displayArgs(handler: string | undefined, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const labels = await labelArgs(handler, args);
  return { ...args, ...Object.fromEntries(Object.entries(labels).map(([name, { label }]) => [name, label])) };
}

/** The request in the server's own words: `confirm` also holds what the agent wrote in the arguments. */
export async function requestSubject(payload: QueuedToolPayload | null): Promise<string> {
  if (!payload?.tool) return 'Permintaan AIRA';
  const number = await documentNumberOf(payload.handler, payload.args ?? {});
  return `Permintaan AIRA (${payload.tool}${number ? ` ${number}` : ''})`;
}
