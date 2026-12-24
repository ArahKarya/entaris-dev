/** Screen of the document an agent call recorded (AIRA call history). */

const BY_ID: readonly [prefix: string, path: (id: string) => string][] = [
  ['kas_draft_', (id) => `/cash-book-drafts/${encodeURIComponent(id)}`],
  ['payreq_', (id) => `/payment-requests/${encodeURIComponent(id)}`],
];

/** List screens, opened with the document number as their search. The first matching prefix wins. */
const BY_NUMBER: readonly [prefix: string, path: string][] = [
  // Their number is a journal's.
  ['cdep_refund_cancel', '/gl'], ['vdep_refund_cancel', '/gl'], ['fa_depreciat', '/gl'], ['fa_dispose', '/gl'], ['coa_set_balance', '/gl'], ['rec_execute', '/gl'],
  ['cdep_', '/payments'], ['vdep_', '/payments'], ['pay_', '/payments'], ['je_', '/gl'],
  ['so_generate_do', '/delivery-orders'], ['do_', '/delivery-orders'], ['si_close_remainder', ''], ['si_', '/sales'], ['sret_', '/sales-returns'],
  ['pi_', '/purchase'], ['pret_', '/purchase-returns'], ['gr_', '/goods-receipts'],
  ['quot_', '/quotations'], ['proforma_', '/proforma-invoices'], ['so_', '/sales-orders'], ['po_', '/purchase-orders'],
  ['stf_', '/stock-transfers'], ['opn_', '/stock-opname'], ['pg_create', '/project-guarantees'], ['pg_cancel', '/project-guarantees'], ['fa_', '/fixed-assets'],
];

export function airaDocumentLink(call: { tool: string; docId: string | null; docNumber: string | null }): string | null {
  const byId = BY_ID.find(([prefix]) => call.tool.startsWith(prefix));
  if (byId) return call.docId ? byId[1](call.docId) : null;
  const path = BY_NUMBER.find(([prefix]) => call.tool.startsWith(prefix))?.[1];
  return path && call.docNumber ? `${path}?q=${encodeURIComponent(call.docNumber)}` : null;
}
