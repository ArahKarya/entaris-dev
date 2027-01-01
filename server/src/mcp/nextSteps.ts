// `langkah_berikutnya` in the answer of a tool: how an agent goes on from here (plan step 13, PR-13.N1a).
// A call that waits names the tool that tells what became of it; a call that made a document names the
// next one in the usual chain, with the arguments the server knows. Hints only: they run nothing, the
// texts are the server's own (no text from the data), and a tool this person may not call is never named.

import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, isAiToolDocumentType } from './constants';
import type { ActorContext } from './context';
import { earlierRunOf, type EarlierRun } from './requestFate';
import { resentSince, type Resent } from './resentCalls';
import { waitingDocumentRequest } from './resultFormat';
import { APPROVAL_LIST_TOOL, readToolFor } from './retry';
import { allowedToolsFor, loadActiveTools } from './toolAccess';
import { getTool } from '../ai/registry';
import { APPROVAL_LIST_LIMIT } from '../services/approvalRequestList';
import { businessDayOf } from '../utils/businessDate';

export interface NextStep {
  tool: string;
  /** Arguments already known; the rest comes from the data and the user. */
  args: Record<string, unknown>;
  untuk: string;
}

type Rec = Record<string, unknown>;
/** Steps after `d`, the answer of a route; the last one is the goal, the ones before it read what it needs. */
type Flow = (d: Rec) => NextStep[];

const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function step(tool: string, args: Rec, untuk: string): NextStep {
  return { tool, args: Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null)), untuk };
}

const REQUEST_TOOL = 'appr_request_get';
const DOCUMENT_WAITS = 'Belum tercatat: menunggu persetujuan dokumennya. Cek hasilnya nanti atau saat pengguna bertanya. Jangan mengirim ulang panggilannya.';
const CALL_WAITS = 'Belum dijalankan: menunggu orang menyetujuinya. Cek hasilnya nanti atau saat pengguna bertanya. Jangan mengirim ulang panggilannya.';
const PRESS_WAITS = 'Belum dijalankan: menunggu pengguna menekan Jalankan di Entaris. Cek hasilnya nanti atau saat pengguna bertanya. Jangan mengirim ulang panggilannya.';
const PRESS_FAILED = 'Sudah dijalankan pengguna tetapi gagal (payload.lastError), dan masih menunggu. Sampaikan sebabnya; sesudah sebabnya beres, pengguna bisa menekan Jalankan lagi. Jangan mengirim ulang panggilannya.';
const lookAt = (id: string, untuk: string): NextStep[] => [step(REQUEST_TOOL, { id }, untuk)];

const submit = (tool: string, untuk: string): Flow => (d) => [step(tool, { id: rec(d.draft).id ?? d.id }, untuk)];

const receiveGoods: Flow = (d) => [
  step('po_get', { id: d.id }, 'Baris PO: purchaseOrderItemId = items[].id, dan sisa yang belum diterima.'),
  step('gr_create', { purchaseOrderId: d.id, partyId: d.partyId }, 'Saat barangnya datang: catat STT dengan jumlah yang benar-benar diterima.'),
];
const orderPurchase: Flow = (d) => (d.status === 'Draft' ? submit('po_submit', 'Mengajukan PO ini bila isinya sudah disetujui pengguna.')(d) : receiveGoods(d));

const billReceipt: Flow = (d) => (d.isCustomerOwned === true ? [] : [
  step('gr_get', { id: d.id }, 'Baris STT: goodsReceiptItemId = items[].id, dan sisa yang belum ditagih = quantity - qtyInvoiced - qtyReturnedUnbilled.'),
  step('pi_create', { partyId: d.partyId }, 'Bila Invoice dari Supplier sudah ada: satu baris per goodsReceiptItemId, dengan jumlah dan harga menurut Invoice itu.'),
]);

const pay = (read: string, partyId: unknown, id: unknown, [paymentType, invoiceType, when]: [string, string, string]): NextStep[] => [
  step(read, { id }, 'Sisa tagihannya (outstanding).'),
  step('pay_record', { partyId, paymentType }, `${when} allocations: invoiceType ${invoiceType}, invoiceId = id Invoice ini, amount paling banyak sisa tagihannya.`),
];
const payInvoice: Flow = (d) => pay('pi_get', d.partyId, d.id, ['Pay', 'PurchaseInvoice', 'Hanya bila uangnya sudah dibayarkan ke Supplier.']);
const collectInvoice: Flow = (d) => pay('si_get', d.partyId, d.id, ['Receive', 'SalesInvoice', 'Hanya bila uang dari Customer sudah diterima.']);

/** Goods given or handed back are never billed. do_pending and not do_get: only there a line has the price and PPh of its order. An approved so_generate_do does not say whose note it is. */
const billDelivery: Flow = (d) => (d.noteType !== undefined && d.noteType !== 'SALES' ? [] : [
  ...(str(d.partyId) ? [] : [step('do_get', { id: d.id }, 'Customer Surat Jalan ini: partyId.')]),
  step('do_pending', { partyId: d.partyId }, `Cari Surat Jalan dengan id ${d.id}. Barisnya: deliveryOrderItemId = items[].id, paling banyak openQty. Dari pesanan: rate, discount, dan pphPct ada di items[].salesOrderItem; potongan dan biayaLain di billingShare.`),
  step('si_create', { partyId: d.partyId }, 'Menagih seluruh sisanya, atau sebagian bila pengguna menyebut jumlahnya: satu baris per deliveryOrderItemId, dengan rate, discount, dan pphPct dari do_pending. taxPct tidak dikirim: server memakai tarif yang tertulis di baris pesanan, pesanan, atau Surat Jalan (juga untuk Customer WAPU; tanpa tarif tertulis WAPU 0), lalu status PPN barangnya. pphPct yang tidak dikirim dicatat 0. Tanpa pesanan dan tanpa price di do_pending: harga dari pengguna.'),
]);

const postCashBook = submit('kas_draft_posting', 'Memposting draft ini, sesudah baris yang perlu ditinjau beres dan pengguna setuju.');
const postProduction = submit('prod_draft_post', 'Memposting draft produksi ini bila pengguna sudah setuju.');

const postCount: Flow = (d) => [
  step('opn_draft_get', { id: d.id, page: 1 }, 'Semua baris draft ini, dan apakah masih ada yang `berubah` (jumlahBerubah).'),
  step('opn_draft_post', { id: d.id, versi: d.versi }, 'Memposting draft ini bila semua barang sudah dihitung, tidak ada baris yang berubah, dan pengguna sudah setuju.'),
];

/** What usually follows a tool that made or moved a document. */
export const FLOWS: Readonly<Record<string, Flow>> = {
  po_create: orderPurchase,
  po_update: orderPurchase,
  po_submit: receiveGoods,
  gr_create: billReceipt,
  pi_create: payInvoice,
  quot_create: submit('quot_send', 'Menandai Penawaran ini terkirim ke Customer.'),
  quot_send: submit('quot_accept', 'Hanya bila Customer sudah menyetujui Penawaran ini.'),
  quot_accept: (d) => [
    step('quot_convert_payload', { id: d.id }, 'Baris dan harga Penawaran ini.'),
    step('so_create', { quotationId: d.id, partyId: d.partyId }, 'Membuat Pesanan Penjualan dari Penawaran ini.'),
  ],
  so_create: submit('so_submit', 'Mengajukan Pesanan Penjualan ini bila isinya sudah disetujui pengguna.'),
  so_submit: (d) => [
    step('so_get', { id: d.id }, 'Baris pesanan: salesOrderItemId = items[].id, dan sisa yang belum dikirim.'),
    step('so_generate_do', { id: d.id }, 'Saat barangnya dikirim: membuat Surat Jalan dengan jumlah yang benar-benar dikirim.'),
  ],
  so_generate_do: billDelivery,
  do_create: billDelivery,
  si_create: collectInvoice,
  prod_draft_create: postProduction,
  prod_draft_update: postProduction,
  opn_draft_create: postCount,
  opn_draft_update: postCount,
  opn_draft_recheck: postCount,
  kas_buat_draft_dari_baris: postCashBook,
  kas_draft_tambah_baris: postCashBook,
  kas_draft_ubah_baris: postCashBook,
  payreq_create: submit('payreq_submit', 'Mengajukan Pengajuan Pembayaran ini bila isinya sudah disetujui pengguna.'),
  payreq_submit: submit('payreq_get', 'Menunggu persetujuan Pengajuan Pembayaran. Cek hasilnya nanti atau saat pengguna bertanya.'),
  payreq_settlement_save: submit('payreq_settlement_submit', 'Mengajukan pertanggungjawaban ini bila realisasinya sudah lengkap.'),
  gmr_create: submit('gmr_submit', 'Mengajukan permintaan material ini bila isinya sudah disetujui pengguna.'),
};

/** The tool whose flow goes on from a document that its own approval made. */
const DOCUMENT_TOOLS: Readonly<Record<string, string>> = { PurchaseInvoice: 'pi_create', DeliveryOrder: 'do_create', PurchaseOrder: 'po_submit' };
/** What appr_resubmit accepts (services/approvalResubmit.ts). */
const RESUBMITTABLE = new Set(['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun']);

/** Added for a request that ran although it waits. */
const RAN_AND_WAITS = 'Pemutus menutupnya di Entaris tanpa menjalankannya lagi.';

/** Asked to be corrected: such a request is closed as Rejected (services/approvalDecision.ts); one from before that rule stays NeedsRevision. */
const isSentBack = (r: Rec): boolean => r.status === 'NeedsRevision' || (r.status === 'Rejected' && rec(r.payload).dimintaRevisi === true);

/** The own `ai_tool:*` request this answer shows as sent back for revision, with the time of that decision. */
function sentBack({ actor, tool, answer }: AnsweredCall): Parameters<typeof resentSince>[0] | undefined {
  const r = rec(answer.data);
  const [id, documentType, decidedAt] = [str(r.id), str(r.documentType), str(r.decidedAt)];
  if (tool !== REQUEST_TOOL || !isSentBack(r) || r.requestedBy !== actor.id || !id || !documentType || !decidedAt) return undefined;
  return isAiToolDocumentType(documentType) ? { id, requestedBy: actor.id, documentType, since: new Date(decidedAt) } : undefined;
}

/** What the own request this answer shows left when it ran before, asked when its steps could name another call: sent back, or waiting after a run that failed. */
async function earlierRunShown({ actor, tool, answer }: AnsweredCall): Promise<EarlierRun | null> {
  const r = rec(answer.data);
  if (tool !== REQUEST_TOOL || typeof r.id !== 'string' || r.requestedBy !== actor.id) return null;
  if (!isSentBack(r) && !(r.status === 'Pending' && rec(r.payload).lastError)) return null;
  // The stored arguments: those of the answer may be cut.
  const request = await prisma.approvalRequest.findUnique({ where: { id: r.id } });
  return request && earlierRunOf(request);
}

const NOT_THE_CORRECTION = 'Bila ternyata transaksi lain, tanyakan kepada pengguna sebelum mengirim perbaikannya.';

/** The corrected call of a request sent back: to be made once, so after any later call only where to look is named. */
function afterSentBack(tool: string, r: Rec, resent?: Resent): NextStep[] {
  const { requests, ran } = resent ?? { requests: [], ran: false };
  if (!ran && requests.length === 0) {
    return [step(tool, {}, 'Hanya bila perbaikannya belum pernah dikirim: perbaiki argumennya (payload.args) menurut catatan pemutus (notes), lalu panggil dengan idempotencyKey baru. Permintaan lama tidak akan dijalankan.')];
  }
  const def = getTool(tool);
  const inData = ran && def ? [step(readToolFor(def), {}, `Sesudah diminta revisi, ${tool} sudah dipanggil lagi tanpa menunggu persetujuan. Cek apakah perbaikannya sudah tercatat. ${NOT_THE_CORRECTION}`)] : [];
  if (requests.length === 0) return inData;
  if (requests.length === 1) return [...inData, ...lookAt(requests[0], `Sudah ada permintaan yang lebih baru ke ${tool}, mungkin perbaikannya: cek isi dan hasilnya. ${NOT_THE_CORRECTION}`)];
  const decidedAt = str(r.decidedAt);
  return [...inData, step(APPROVAL_LIST_TOOL, { mine: true, sejak: decidedAt && businessDayOf(new Date(decidedAt)) }, `Sudah ada beberapa permintaan yang lebih baru ke ${tool}: cari perbaikannya di sini. ${NOT_THE_CORRECTION}`)];
}

/** After reading one's own request: what its status asks for. Nothing for someone else's: that person's agent goes on. */
function afterRequest(r: Rec, { actor, resent, ran }: Pick<AnsweredCall, 'actor' | 'resent' | 'ran'>, now: Date): NextStep[] {
  const [id, documentType] = [str(r.id), str(r.documentType)];
  if (!id || !documentType || r.requestedBy !== actor.id) return [];
  const payload = rec(r.payload);
  const fromAgent = isAiToolDocumentType(documentType);
  const tool = fromAgent ? documentType.slice(AI_TOOL_DOC_PREFIX.length) : DOCUMENT_TOOLS[documentType];
  switch (r.status) {
    case 'Pending':
      if (r.confirmMode) {
        // After it expires only a new call helps, and whether to make one is for the user to say.
        if (new Date(String(r.expiresAt)) <= now) return [];
        return lookAt(id, payload.lastError ? PRESS_FAILED : PRESS_WAITS);
      }
      if (ran) return lookAt(id, `${ran.closed.message} ${RAN_AND_WAITS}`);
      return lookAt(id, fromAgent && payload.lastError
        ? 'Sudah disetujui tetapi gagal dijalankan (payload.lastError), dan masih menunggu. Sampaikan sebabnya; sesudah sebabnya beres, pemutus bisa menyetujuinya lagi. Jangan mengirim ulang panggilannya. Bila isinya yang harus berubah, kirim panggilan yang benar dengan menggantikan: id ini.'
        : fromAgent ? CALL_WAITS : DOCUMENT_WAITS);
    case AI_TOOL_EXECUTING:
      return lookAt(id, 'Sedang dijalankan. Cek lagi sebentar.');
    case AI_TOOL_NEEDS_CHECK:
      return lookAt(id, 'Hasilnya belum pasti: orang di Entaris sedang memeriksa apakah sudah tercatat. Cek lagi nanti, dan jangan mengirim ulang panggilannya.');
    case 'NeedsRevision':
    case 'Rejected':
      if (!isSentBack(r) || ran) return [];
      if (RESUBMITTABLE.has(documentType)) return [step('appr_resubmit', { id }, 'Perbaiki isinya menurut catatan pemutus (notes), lalu ajukan lagi.')];
      return fromAgent && tool ? afterSentBack(tool, r, resent) : [];
    case 'Approved': {
      const result = rec(payload.result);
      const passedOn = fromAgent ? str(result.approvalId) : undefined;
      if (passedOn) return lookAt(passedOn, DOCUMENT_WAITS);
      const documentId = str(r.documentId);
      const flow = documentId && tool && Object.hasOwn(FLOWS, tool) ? FLOWS[tool] : undefined;
      return flow?.({ partyId: fromAgent ? rec(payload.args).partyId : payload.partyId, ...(fromAgent ? rec(result.summary) : {}), id: documentId }) ?? [];
    }
    default:
      return [];
  }
}

/** The requests after a full or cut first page. A call with page or limit gets `pagination` instead. */
function restOfRequests(args: Rec, answer: Rec): NextStep[] {
  const { data } = answer;
  if (!Array.isArray(data) || (!answer.truncated && data.length < APPROVAL_LIST_LIMIT)) return [];
  const { status, mine, sejak } = args;
  return [step(APPROVAL_LIST_TOOL, { status, mine, sejak, page: 2, limit: data.length }, 'Mungkin masih ada pengajuan lain sesudah yang ditampilkan ini.')];
}

export interface AnsweredCall {
  actor: Pick<ActorContext, 'id' | 'role' | 'airaTier' | 'groupFloor' | 'maxTier' | 'toolsets'>;
  tool: string;
  args: Rec;
  /** structuredContent of the answer. */
  answer: Rec;
  /** What followed the request this answer shows as sent back for revision. */
  resent?: Resent;
  /** What that request, or one that waits after a failed run, left when it ran before. */
  ran?: EarlierRun | null;
  now?: Date;
}

/** Every step this answer suggests, whoever asks. */
export function suggestedSteps({ actor, tool, args, answer, resent, ran, now = new Date() }: AnsweredCall): NextStep[] {
  if (answer.ok !== true) return [];
  if (answer.status === 'pending_approval') return lookAt(String(answer.approvalId), answer.konfirmasi_sendiri === true ? PRESS_WAITS : CALL_WAITS);
  const data = rec(answer.data);
  const requestId = waitingDocumentRequest(answer);
  if (requestId) return lookAt(requestId, DOCUMENT_WAITS);
  if (tool === REQUEST_TOOL) return afterRequest(data, { actor, resent, ran }, now);
  if (tool === APPROVAL_LIST_TOOL) return restOfRequests(args, answer);
  if (!Object.hasOwn(FLOWS, tool) || !(str(data.id) ?? str(rec(data.draft).id))) return [];
  return FLOWS[tool](data);
}

/** The steps this person may take. None when the goal itself is not allowed. Never throws: the call it follows is done. */
export async function nextStepsFor(call: AnsweredCall): Promise<NextStep[]> {
  try {
    const revised = sentBack(call);
    const ran = await earlierRunShown(call);
    const steps = suggestedSteps({ ...call, ran, ...(revised && !ran ? { resent: await resentSince(revised) } : {}) });
    if (steps.length === 0) return [];
    const named = new Set(steps.map((s) => s.tool));
    const entries = (await loadActiveTools()).filter((e) => named.has(e.tool.name));
    const allowed = new Set((await allowedToolsFor(call.actor, entries)).map((a) => a.tool.name));
    return allowed.has(steps[steps.length - 1].tool) ? steps.filter((s) => allowed.has(s.tool)) : [];
  } catch (err) {
    logger.error({ err, tool: call.tool }, 'MCP: langkah berikutnya tidak bisa disusun');
    return [];
  }
}
