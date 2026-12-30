// Approval gate for roles without the `approval.bypass` capability. Effects (GL/stock/WAC)
// happen only on approve: the payload is stored in ApprovalRequest and submitted then.

import type { Prisma } from '@prisma/client';
import { hasCap } from './permissionService';
import { snapshotRequiredRoleInTx, type ApprovalRuleOverride } from './approvalAuthority';
import { requestOriginInTx, type RequestSession } from './approvalOrigin';

type Tx = Prisma.TransactionClient;

export const GATED_DOCUMENT_TYPES = [
  'PurchaseInvoice', 'ProductionRun', 'SalesReturn', 'DeliveryOrder', 'PurchaseReturn',
  // Mutasi dokumen yang sudah ada (lihat approvalEditRequests.ts).
  'ProductionRunEdit', 'PurchaseInvoiceRevisePrice', 'SalesInvoiceCloseRemainder',
  'DeliveryOrderCloseRemainder', 'StockOpname',
] as const;
export type GatedDocumentType = (typeof GATED_DOCUMENT_TYPES)[number];

const GATED_LABELS: Record<GatedDocumentType, string> = {
  PurchaseInvoice: 'Invoice Pembelian',
  ProductionRun: 'Data Produksi',
  SalesReturn: 'Retur Penjualan',
  DeliveryOrder: 'Surat Jalan',
  PurchaseReturn: 'Retur Pembelian',
  ProductionRunEdit: 'Ubah Data Produksi',
  PurchaseInvoiceRevisePrice: 'Revisi Harga Invoice Pembelian',
  SalesInvoiceCloseRemainder: 'Tutup Sisa Invoice Penjualan',
  DeliveryOrderCloseRemainder: 'Tutup Sisa Surat Jalan',
  StockOpname: 'Stok Opname',
};

/**
 * Apakah role ini perlu approval? Role dgn capability 'approval.bypass'
 * (default: Admin/super) langsung diproses; selain itu masuk antrian.
 */
export async function needsApproval(roleKey: string): Promise<boolean> {
  return !(await hasCap(roleKey, 'approval.bypass'));
}

const appBaseUrl = (): string => (process.env.APP_BASE_URL ?? '').replace(/\/+$/, '');

/** URL of an Entaris screen, from APP_BASE_URL; only its path when that is unset. */
export const entarisLink = (screen: string): string => `${appBaseUrl()}${screen}`;

/** Approvals page URL for notifications, from APP_BASE_URL; null when unset (notification goes out without a link). */
export function approvalsLink(requestId?: string): string | null {
  const base = appBaseUrl();
  if (!base) return null;
  return requestId ? `${base}/approvals?request=${requestId}` : `${base}/approvals`;
}

/**
 * Buat antrian approval (payload disimpan, dokumen belum dibuat).
 * Dipanggil dari route POST PI/Produksi saat requester bukan Admin.
 */
export async function queueApproval(
  tx: Tx,
  params: {
    documentType: GatedDocumentType;
    payload: unknown;     // body submit asli (akan dieksekusi saat approve)
    amount: number;       // nilai dokumen utk ditampilkan di antrian
    requestedBy: string;
    session?: RequestSession; // req.user: asal pengajuan (layar atau AIRA)
    label?: string;       // ringkasan utk document_number sementara
    documentId?: string;  // the existing document the request changes
    rule?: ApprovalRuleOverride; // decides the role instead of the rules of `documentType`
  },
) {
  return tx.approvalRequest.create({
    data: {
      documentType: params.documentType,
      documentId: params.documentId ?? null,
      documentNumber: params.label ?? `(menunggu approval) ${GATED_LABELS[params.documentType]}`,
      amount: params.amount,
      payload: params.payload as Prisma.InputJsonValue,
      requestedBy: params.requestedBy,
      requiredRole: await snapshotRequiredRoleInTx(tx, params.documentType, params.amount, undefined, params.rule),
      status: 'Pending',
      ...(await requestOriginInTx(tx, params.session, params.requestedBy)),
    },
  });
}

export { GATED_LABELS };
