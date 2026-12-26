// The toolsets of a token (mcp/tokenLimits.ts) for a tool that answers with data of other tools: a PDF of
// any document or report, the attachments of any document, and the search over everything. mcp/toolPolicy.decideTool judges such a tool by
// its own toolset, so its route asks here for the toolset of the tool that reads the same data.

import { getTool } from '../ai/registry';
import type { SearchScope } from '../routes/searchScope';
import { prisma } from '../lib/prisma';
import { asHeld } from '../services/airaRestoreHold';
import { attachmentModules, type AttachmentRefType } from '../services/attachmentAccess';
import type { PdfKind } from '../services/documentPdf';
import type { TokenPayload } from '../utils/auth';
import { BusinessError } from '../utils/errors';
import { AI_TOOL_DOC_PREFIX } from './constants';

/** The data asked for is in a toolset this token may not use (403). */
export const TOKEN_TOOLSET = 'TOKEN_TOOLSET';

/** The read tool of the document or report behind each PDF. */
export const PDF_READ_TOOLS: Record<PdfKind, string> = {
  quotation: 'quot_get',
  proforma_invoice: 'proforma_get',
  sales_order: 'so_get',
  sales_return: 'sret_get',
  purchase_order: 'po_get',
  delivery_order: 'do_get',
  goods_receipt: 'gr_get',
  stock_transfer: 'stf_get',
  stock_opname: 'opn_get',
  production_run: 'prod_run_get',
  sales_invoice: 'si_get',
  purchase_invoice: 'pi_get',
  payment_request: 'payreq_get',
  payment_request_settlement: 'payreq_get',
  report_profit_loss: 'rpt_profit_loss',
  report_balance_sheet: 'rpt_balance_sheet',
  report_trial_balance: 'get_trial_balance',
  report_cash_flow: 'rpt_cash_flow',
  report_aging: 'rpt_aging',
  report_daily: 'rpt_daily',
};

/** The tools that read the document of an attachment: any one in the toolsets of the token is enough, as any one module is for a person (services/attachmentAccess.ts). */
export const ATTACHMENT_READ_TOOLS: Record<AttachmentRefType, readonly string[]> = {
  payment: ['pay_get'], // a deposit is also read with the tools of DEPOSIT_READ_TOOLS
  journal: ['je_get', 'pay_cash_journals'],
  purchase_invoice: ['pi_get'],
  sales_invoice: ['si_get'],
  sales_order: ['so_get'],
  delivery_order: ['do_get'],
  goods_receipt: ['gr_get'],
  quotation: ['quot_get'],
  proforma_invoice: ['proforma_get'],
  purchase_order: ['po_get'],
  sales_return: ['sret_get'],
  purchase_return: ['pret_get'],
  stock_transfer: ['stf_get'],
  stock_opname: ['opn_get'],
  production_run: ['prod_run_get'],
  fixed_asset: ['fa_get'],
  cash_book_draft_row: ['kas_draft_get'],
  approval_request: ['appr_request_get'], // a request of AIRA is also read by whoever may use its tool
};

/** Per deposit module that attachmentModules names for a payment. */
export const DEPOSIT_READ_TOOLS: Readonly<Record<string, string>> = { customer_deposit: 'cdep_list', vendor_deposit: 'vdep_list' };

/** The list tool of each record type the search covers. */
export const SEARCH_LIST_TOOLS: Record<keyof SearchScope, string> = {
  parties: 'party_search',
  accounts: 'coa_list',
  items: 'inv_items_list',
  paymentRequests: 'payreq_list',
  salesInvoices: 'si_list',
  purchaseInvoices: 'pi_list',
  payments: 'pay_list',
  journals: 'je_list',
  salesOrders: 'so_list',
  deliveryOrders: 'do_list',
  quotations: 'quot_list',
  salesReturns: 'sret_list',
  purchaseOrders: 'po_list',
  goodsReceipts: 'gr_list',
  purchaseReturns: 'pret_list',
};

type Session = Pick<TokenPayload, 'via' | 'mcpTokenId'>;

/** Toolsets the call is limited to; null when it is not: a session of a person, or a token without toolsets. */
async function toolsetsOf({ via, mcpTokenId }: Session): Promise<readonly string[] | null> {
  if (via !== 'mcp' || !mcpTokenId) return null;
  const token = await prisma.mcpToken.findUnique({ where: { id: mcpTokenId }, select: { id: true, allowedToolsets: true } });
  if (!token) return [];
  const { allowedToolsets } = asHeld(token);
  return allowedToolsets.length ? allowedToolsets : null;
}

const covers = (toolsets: readonly string[], toolName: string): boolean => toolsets.includes(getTool(toolName)?.toolset ?? '');

function documentOutside(toolsets: readonly string[], readTools: readonly string[]): BusinessError {
  const needed = [...new Set(readTools.map((name) => getTool(name)?.toolset ?? 'lain'))].join(' / ');
  return new BusinessError(`Token ini hanya boleh memakai toolset ${toolsets.join(', ')}. Dokumen ini ada di toolset ${needed}. Beri tahu pengguna; Admin bisa mengubah batas token di Pengaturan > AIRA (MCP).`, TOKEN_TOOLSET, 403);
}

/** Throws when the token of this call may not read the document or report itself. */
export async function assertPdfInToolsets(session: Session, kind: PdfKind): Promise<void> {
  const toolsets = await toolsetsOf(session);
  if (!toolsets || covers(toolsets, PDF_READ_TOOLS[kind])) return;
  throw documentOutside(toolsets, [PDF_READ_TOOLS[kind]]);
}

/** Tools that read the document `referenceId` of an attachment; null = many documents of the type at once. */
async function attachmentReadTools(referenceType: AttachmentRefType, referenceId: string | null): Promise<string[]> {
  const tools = [...ATTACHMENT_READ_TOOLS[referenceType]];
  if (referenceType === 'payment') {
    const modules = await attachmentModules(referenceType, referenceId, 'view');
    return [...tools, ...modules.flatMap((m) => DEPOSIT_READ_TOOLS[m] ?? [])];
  }
  if (referenceType === 'approval_request' && referenceId) {
    const request = await prisma.approvalRequest.findUnique({ where: { id: referenceId }, select: { documentType: true } });
    if (request?.documentType.startsWith(AI_TOOL_DOC_PREFIX)) return [...tools, request.documentType.slice(AI_TOOL_DOC_PREFIX.length)];
  }
  return tools;
}

/** Throws when the token of this call may not read the document the attachments belong to. */
export async function assertAttachmentInToolsets(session: Session, referenceType: AttachmentRefType, referenceId: string | null): Promise<void> {
  const toolsets = await toolsetsOf(session);
  if (!toolsets) return;
  const readTools = await attachmentReadTools(referenceType, referenceId);
  if (!readTools.some((name) => covers(toolsets, name))) throw documentOutside(toolsets, readTools);
}

/** `scope` without the record types outside the toolsets of the token. Throws when nothing is left: an empty answer would read as "no such document". */
export async function searchScopeInToolsets(session: Session, scope: SearchScope): Promise<SearchScope> {
  const toolsets = await toolsetsOf(session);
  if (!toolsets) return scope;
  const types = Object.keys(scope) as (keyof SearchScope)[];
  const kept = Object.fromEntries(types.map((type) => [type, scope[type] && covers(toolsets, SEARCH_LIST_TOOLS[type])])) as SearchScope;
  if (types.some((type) => kept[type])) return kept;
  throw new BusinessError(`Token ini hanya boleh memakai toolset ${toolsets.join(', ')}. Tidak ada jenis data di toolset itu yang bisa dicari. Beri tahu pengguna; Admin bisa mengubah batas token di Pengaturan > AIRA (MCP).`, TOKEN_TOOLSET, 403);
}
