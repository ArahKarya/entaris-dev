// Inventory checks for /api/health-check (step 6). Detection only.
// Inventory Variance account (owner decision #2): manual stock out without an offset, and later the
// stock count and the drift repair, post shrinkage to the INVENTORY_VARIANCE role. Those postings
// are refused while the role is unmapped, mapped to a group, or shares its account with
// ROUNDING_ACCOUNT (services/inventory/varianceAccount.ts); this check shows it before a posting does.
// Inventory vs GL and the stock value invariant (E3-R15, PR-6.13a) read the one finder,
// services/inventory/inventoryGlCheck.ts; corrections go through the accountant (audit script
// scripts/repair/e3-inventory-gl-audit.ts), never through a fix here.
import { prisma } from '../../lib/prisma';
import {
  findInventoryGlDiffs,
  findStockValueInvariantBreaks,
  hasInventoryGlReconciliation,
  isInventoryGlBreak,
  type InventoryGlDiff,
} from '../../services/inventory/inventoryGlCheck';
import {
  OPEN_QUEUE_STATUSES, findCancelledSettleJournals, findLegacyCogsQueues, isInvoiceCancelled, type LegacyCogsScope, type LegacySettleJournal,
} from '../../services/inventory/legacyCogsQueue';
import { NOTE_COST_ROLE } from '../../services/deliveryCost';
import { inspectVarianceAccount } from '../../services/inventory/varianceAccount';
import { journalRows, skippedBefore } from '../../services/repair/cogsQueueLegacy';
import { ACCOUNT_MAPPING_MISSING } from '../../types/systemAccounts';
import { BusinessError } from '../../utils/errors';
import { rowsOrAmbiguous } from './arChecks';
import type { CheckResult } from './checks';

const DETAIL_LIMIT = 20;

const VARIANCE_MESSAGES = {
  missing: 'Akun Selisih Persediaan belum dipetakan; mutasi stok keluar tanpa akun lawan ditolak',
  group: 'Akun Selisih Persediaan dipetakan ke akun grup; mutasi stok keluar tanpa akun lawan ditolak',
  shared: 'Akun Selisih Persediaan sama dengan akun Pembulatan; mutasi stok keluar tanpa akun lawan ditolak',
} as const;

export async function checkInventoryVarianceAccount(): Promise<CheckResult> {
  const state = await inspectVarianceAccount(prisma);
  const name = 'Inventory Variance Account';
  if (state.status === 'ok') {
    // Named by the account found, since installations keep stock differences on different numbers.
    return {
      name, status: 'ok', message: 'Akun Selisih Persediaan adalah akun rinci tersendiri', count: 0,
      details: [{ account: `${state.account.accountNumber} ${state.account.name}` }], fixable: false,
    };
  }
  return {
    name,
    status: 'warning',
    message: VARIANCE_MESSAGES[state.status],
    count: 1,
    details: state.status === 'missing' ? [] : [{ account: `${state.account.accountNumber} ${state.account.name}`, problem: state.status }],
    fixable: false,
  };
}

const NOTE_ROLES = [...new Set(Object.values(NOTE_COST_ROLE))];

/**
 * Every account a Surat Jalan posts its cost to, by role: the note is refused while one is not mapped, or is
 * mapped to a group or an inactive account (services/deliveryCost.ts).
 */
export async function checkNoteAccounts(): Promise<CheckResult> {
  const name = 'Delivery Note Accounts';
  const mapped = await prisma.systemAccountMapping.findMany({
    where: { role: { in: NOTE_ROLES } }, select: { role: true, account: { select: { accountNumber: true, name: true, isGroup: true, isActive: true } } },
  });
  const details = NOTE_ROLES.flatMap((role): { role: string; account: string | null; problem: string }[] => {
    const accounts = mapped.filter((m) => m.role === role).map((m) => m.account);
    if (accounts.length === 0) return [{ role, account: null, problem: 'missing' }];
    return accounts.filter((a) => a.isGroup || !a.isActive)
      .map((a) => ({ role, account: `${a.accountNumber} ${a.name}`, problem: a.isGroup ? 'group' : 'inactive' }));
  });
  return {
    name, status: details.length > 0 ? 'error' : 'ok', count: details.length, details, fixable: false,
    message: details.length > 0
      ? `${details.length} akun untuk HPP Surat Jalan belum dipetakan, masih akun grup, atau nonaktif; Surat Jalan ditolak`
      : 'Akun HPP setiap jenis Surat Jalan adalah akun rinci yang aktif',
  };
}

const INVENTORY_VS_GL = 'Inventory vs GL';

function glDetail(r: InventoryGlDiff) {
  return {
    account: r.accountId ? `${r.accountNumber} ${r.name}` : r.name,
    gl: r.gl.toNumber(),
    book_value: r.bookValue.toNumber(),
    qty_times_avg: r.qtyTimesAvg?.toNumber() ?? null,
    do_uninvoiced: r.doUninvoiced.toNumber(),
    doc_typed_duplicate: r.docTypedDuplicate.toNumber(),
    non_journal_other: r.nonJournalOther.toNumber(),
    phantom_qty_value: r.phantomQtyValue?.toNumber() ?? null,
    difference: r.difference.toNumber(),
  };
}

/**
 * Per inventory account, the journal ledger balance against the value book. Error when any
 * account's difference (GL − book − notes whose cost has no journal yet) is over 0.01 or value sits on stock
 * no warehouse holds; warning when only reconciliation items are left; ok when clean. Details: the
 * accounts with anything to show (breaks first), then the total row. An unmapped INVENTORY role
 * while an item without its own account holds stock is this check's error, not the endpoint's.
 */
export async function checkInventoryVsGl(): Promise<CheckResult> {
  const result = await rowsOrAmbiguous(INVENTORY_VS_GL, () => findInventoryGlDiffs(prisma), [ACCOUNT_MAPPING_MISSING]);
  if (!('accounts' in result)) return result;
  const breaks = result.accounts.filter(isInventoryGlBreak);
  const reconciling = result.accounts.filter((r) => !isInventoryGlBreak(r) && hasInventoryGlReconciliation(r));
  const listed = [...breaks, ...reconciling].slice(0, DETAIL_LIMIT);
  const details = listed.length > 0 ? [...listed, result.total].map(glDetail) : [];
  if (breaks.length > 0) {
    return {
      name: INVENTORY_VS_GL, status: 'error', count: breaks.length, details, fixable: false,
      message: `${breaks.length} akun persediaan: saldo Buku Besar berbeda dengan nilai buku persediaan, atau ada nilai stok tanpa stok gudang`,
    };
  }
  if (reconciling.length > 0) {
    return {
      name: INVENTORY_VS_GL, status: 'warning', count: reconciling.length, details, fixable: false,
      message: `${reconciling.length} akun persediaan cocok dengan nilai buku setelah pos rekonsiliasi (HPP Surat Jalan yang belum dijurnal, baris Buku Besar di luar jurnal)`,
    };
  }
  return {
    name: INVENTORY_VS_GL, status: 'ok', count: 0, details: [], fixable: false,
    message: 'Saldo Buku Besar setiap akun persediaan sama dengan nilai buku persediaan',
  };
}

/** Items whose stock_value breaks the value-ledger invariant (Σ value_delta, stock x average). */
export async function checkStockValueInvariant(): Promise<CheckResult> {
  const { total, rows } = await findStockValueInvariantBreaks(prisma, { limit: DETAIL_LIMIT });
  return {
    name: 'Stock Value Invariant',
    status: total > 0 ? 'error' : 'ok',
    message: total > 0
      ? `${total} item: nilai buku persediaan tidak sama dengan jumlah nilai mutasinya atau stok x rata-rata`
      : 'Nilai buku persediaan setiap item sama dengan jumlah nilai mutasinya dan stok x rata-rata',
    count: total,
    details: rows.map((r) => ({
      item_code: r.code,
      kind: r.kind,
      stock_value: r.actual.toNumber(),
      expected: r.expected.toNumber(),
      difference: r.difference.toNumber(),
    })),
    fixable: false,
  };
}

/** Keys of the journals the repair can still take back; all of them when an account mapping it needs is missing. */
async function correctableJournals(journals: readonly LegacySettleJournal[]): Promise<ReadonlySet<string>> {
  try {
    return new Set((await journalRows(prisma, journals)).filter((r) => r.cls === 'repair' || r.cls === 'irreversible').map((r) => r.key));
  } catch (error) {
    if (!(error instanceof BusinessError)) throw error;
    return new Set(journals.map((j) => `JV-${j.journal.id}`));
  }
}

/**
 * What the old deferred-COGS queue left (E3-R17), corrected by scripts/repair/e11-cogs-queue-legacy.ts
 * with the accountant's approval. Error: an open row of a cancelled invoice, or an active settlement
 * journal with a value row that the script can still take back. Warning: what stays on purpose, or
 * until someone else decides: open rows of valid invoices, rows and journals the accountant skipped,
 * and journals from before the value book, shared with a valid invoice, in a locked period, or whose
 * goods went out since. A journal corrected by a journal of the current period is in neither.
 */
export async function checkLegacyCogsQueue(scope: LegacyCogsScope = {}): Promise<CheckResult> {
  const name = 'Legacy COGS Queue';
  const open = (await findLegacyCogsQueues(prisma, scope)).filter((q) => OPEN_QUEUE_STATUSES.includes(q.status));
  const journals = await findCancelledSettleJournals(prisma, scope);
  const skipped = open.some(isInvoiceCancelled) ? await skippedBefore(prisma) : new Map<string, string>();
  const correctable = await correctableJournals(journals.filter((j) => j.value && !j.shared));
  const queueFinding = (q: (typeof open)[number]) => ({
    problem: !isInvoiceCancelled(q) ? 'open' : skipped.has(`Q-${q.id}`) ? 'cancelled-skipped' : 'cancelled-open', document: q.salesInvoice.invoiceNumber,
    item: `${q.inventoryItem.code} ${q.inventoryItem.name}`, amount: q.qtyPending.mul(q.costAtSale).toNumber(),
  });
  const findings = [
    ...open.map(queueFinding),
    ...journals.map((j) => ({
      problem: j.shared ? 'journal-shared' : !j.value ? 'journal-without-value' : correctable.has(`JV-${j.journal.id}`) ? 'journal-active' : 'journal-kept', document: j.journal.entryNumber,
      item: null, amount: j.cancelledAmount.toNumber(),
    })),
  ];
  const errors = findings.filter((f) => f.problem === 'cancelled-open' || f.problem === 'journal-active');
  if (findings.length === 0) {
    return { name, status: 'ok', count: 0, details: [], fixable: false, message: 'Tidak ada sisa antrean HPP lama' };
  }
  return {
    name, status: errors.length > 0 ? 'error' : 'warning', count: findings.length, fixable: false,
    details: [...errors, ...findings.filter((f) => !errors.includes(f))].slice(0, DETAIL_LIMIT),
    message: errors.length > 0
      ? `${errors.length} antrean HPP lama atau jurnal penyelesaiannya milik Invoice batal masih aktif`
      : `${findings.length} sisa antrean HPP lama menunggu keputusan akuntan atau sengaja dibiarkan`,
  };
}
